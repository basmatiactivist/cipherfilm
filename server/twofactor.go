package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/subtle"
	"database/sql"
	"encoding/base32"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Two-step sign-in: after the password, a 6-digit code from an authenticator app (TOTP, RFC 6238: HMAC-SHA-1,
// 30-second steps, the step before and after accepted too), or one of ten one-time recovery codes.
//
// The password step of a sign-in to such an account returns no session, no cookie and none of the account's key
// material, only a pending token: random, stored hashed in memory, valid for 5 minutes, good for 5 wrong codes and
// one right one, bound to the account and to the password hash it was issued for (a password change or recovery
// meanwhile ends it). Codes are counted per source and per account (also across sources: the code space is small, so
// someone who has the password must not be able to spread guesses over many addresses), and a code is never accepted
// twice (totp_last). Unlocking an already signed-in device needs no code: it never asks the server.
//
// The server has to know the secret to check a code. It keeps it encrypted under a key derived from its own secret
// file (data/secret), so a copy of the database alone doesn't reveal it; whoever has both, or runs the server, can
// make codes. Recovery codes are stored only as keyed hashes (HMAC under the same secret).

const (
	totpPeriod   = 30
	totpDigits   = 6
	totpSkew     = 1 // steps before and after the current one
	totpAcctWin  = 15 * time.Minute
	totpAcctMax  = 5  // codes per account in totpAcctWin
	totpDayMax   = 20 // codes per account per day
	stepDayMax   = 50 // step-up codes per account per day, across its sessions (stepSlots)
	pendingTTL   = 5 * time.Minute
	pendingTries = 5 // wrong codes per pending sign-in; then the password is needed again
	pendingMax   = 10000
	pendingPer   = 3 // open pending sign-ins per account; a newer one replaces the oldest
	recoveryN    = 10

	twoFactorRequired = "two_factor_required"
	// shown by app versions that don't know the second step: they read the error and stop
	twoFactorMsg = "this account uses two-step sign-in: enter the code from your authenticator app (update the app if it doesn't ask for one)"
)

var (
	b32Secret = base32.StdEncoding.WithPadding(base32.NoPadding)
	// recovery codes: Crockford's alphabet (no i, l, o, u), so a code read aloud or written down survives
	rcAlphabet = "0123456789abcdefghjkmnpqrstvwxyz"
	b32Code    = base32.NewEncoding(rcAlphabet).WithPadding(base32.NoPadding)
)

// ---- TOTP ----

func hotp(secret []byte, counter uint64) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], counter)
	m := hmac.New(sha1.New, secret)
	m.Write(msg[:])
	h := m.Sum(nil)
	off := h[len(h)-1] & 0x0f
	v := binary.BigEndian.Uint32(h[off:off+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", v%1000000)
}

func digitsOnly(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// totpMatch says which time step in the window the code belongs to. Every step is computed and compared in constant
// time, whichever matches.
func totpMatch(secret []byte, code string, now time.Time) (int64, bool) {
	if !digitsOnly(code, totpDigits) {
		return 0, false
	}
	cur := now.Unix() / totpPeriod
	found, ok := int64(0), 0
	for d := int64(-totpSkew); d <= totpSkew; d++ {
		m := subtle.ConstantTimeCompare([]byte(hotp(secret, uint64(cur+d))), []byte(code))
		found = int64(subtle.ConstantTimeSelect(m, int(cur+d), int(found)))
		ok |= m
	}
	return found, ok == 1
}

func otpauthURI(email, secret string) string {
	q := url.Values{"secret": {secret}, "issuer": {"Cipherfilm"}, "algorithm": {"SHA1"}, "digits": {"6"}, "period": {"30"}}
	return "otpauth://totp/" + url.PathEscape("Cipherfilm:"+email) + "?" + q.Encode()
}

// ---- secrets at rest ----

func (a *App) totpAEAD() cipher.AEAD {
	block, err := aes.NewCipher(hmacSum(a.secret, "cipherfilm totp secret at rest v1"))
	if err != nil {
		panic(err)
	}
	g, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return g
}

// sealTOTP encrypts an authenticator secret for the users row; slot ("on" or "pending") and the user id are bound in,
// so a value cannot be moved to another account or from pending to on without the code check.
func (a *App) sealTOTP(userID, slot string, secret []byte) string {
	g := a.totpAEAD()
	nonce := randBytes(g.NonceSize())
	ct := g.Seal(nil, nonce, secret, []byte("totp|"+slot+"|"+userID))
	return "1." + b64.EncodeToString(append(nonce, ct...))
}

func (a *App) openTOTP(userID, slot, stored string) ([]byte, error) {
	v, ok := strings.CutPrefix(stored, "1.")
	if !ok {
		return nil, errors.New("unknown format")
	}
	b, err := b64.DecodeString(v)
	g := a.totpAEAD()
	if err != nil || len(b) < g.NonceSize()+g.Overhead() {
		return nil, errors.New("bad secret")
	}
	return g.Open(nil, b[:g.NonceSize()], b[g.NonceSize():], []byte("totp|"+slot+"|"+userID))
}

// totpSetupTTL is how long an authenticator setup can be finished with a code.
const totpSetupTTL = 15 * time.Minute

var errSetupGone = errors.New("setup expired")

// sealPending encrypts an authenticator setup for users.totp_pending: the secret, when it was made, and whether a
// second step was checked for it (made while two-step sign-in was on). The slot is "pending.2", so a setup stored in
// the older form (the secret alone) doesn't open and has to be started again.
func (a *App) sealPending(userID string, secret []byte, checked bool, at time.Time) string {
	b := make([]byte, 9+len(secret))
	defer clear(b)
	if checked {
		b[0] = 1
	}
	binary.BigEndian.PutUint64(b[1:9], uint64(at.Unix()))
	copy(b[9:], secret)
	return a.sealTOTP(userID, "pending.2", b)
}

// openPending opens a setup sealed by sealPending; errSetupGone once it is older than totpSetupTTL.
func (a *App) openPending(userID, stored string, now time.Time) (secret []byte, checked bool, err error) {
	b, err := a.openTOTP(userID, "pending.2", stored)
	if err != nil {
		return nil, false, err
	}
	defer clear(b)
	if len(b) < 9+16 || b[0] > 1 {
		return nil, false, errors.New("bad setup")
	}
	at := time.Unix(int64(binary.BigEndian.Uint64(b[1:9])), 0)
	if now.Sub(at) > totpSetupTTL || at.After(now.Add(time.Minute)) {
		return nil, false, errSetupGone
	}
	return append([]byte(nil), b[9:]...), b[0] == 1, nil
}

// ---- recovery codes ----

func newRecoveryCodes() []string {
	out := make([]string, recoveryN)
	for i := range out {
		c := b32Code.EncodeToString(randBytes(10)) // 80 bits, 16 characters
		out[i] = c[0:4] + "-" + c[4:8] + "-" + c[8:12] + "-" + c[12:16]
	}
	return out
}

// normRecoveryCode accepts a code as typed: any case, with or without dashes and spaces, and the letters people
// mistake for digits.
func normRecoveryCode(s string) (string, bool) {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 { // only what the codes are written in: no letter that merely lowercases to one of them
			return "", false
		}
	}
	s = strings.NewReplacer("-", "", " ", "", "o", "0", "i", "1", "l", "1").Replace(strings.ToLower(s))
	if len(s) != 16 {
		return "", false
	}
	for _, c := range s {
		if !strings.ContainsRune(rcAlphabet, c) {
			return "", false
		}
	}
	return s, true
}

func (a *App) recoveryHash(userID, code string) string {
	return hex.EncodeToString(hmacSum(hmacSum(a.secret, "cipherfilm recovery codes v1"), userID+"|"+code))
}

// replaceCodes stores new recovery codes in place of the account's old ones, inside the caller's transaction.
func (a *App) replaceCodes(tx *sql.Tx, userID string, codes []string) error {
	if _, err := tx.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, userID); err != nil {
		return err
	}
	for _, c := range codes {
		n, _ := normRecoveryCode(c)
		if _, err := tx.Exec(`INSERT INTO recovery_codes(user_id,code_hash) VALUES (?,?)`, userID, a.recoveryHash(userID, n)); err != nil {
			return err
		}
	}
	return nil
}

// ---- checking a code ----

// useCode checks a second-step code and uses it up: a TOTP code moves totp_last forward (so it, and every older one,
// is refused from then on), a recovery code is deleted. Both happen atomically in the database, so two requests with
// the same code cannot both pass.
// asTyped strips what people type around a code: spaces and dashes ("123 456", "abcd-efgh-...").
func asTyped(code string) string {
	return strings.NewReplacer(" ", "", "-", "").Replace(strings.TrimSpace(code))
}

func (a *App) useCode(u *user, code string) bool {
	c := asTyped(code)
	if digitsOnly(c, totpDigits) {
		secret, err := a.openTOTP(u.ID, "on", u.TOTPSecret)
		if err != nil {
			return false
		}
		step, ok := totpMatch(secret, c, a.now())
		clear(secret)
		if !ok || step <= u.TOTPLast {
			return false
		}
		res, err := a.db.Exec(`UPDATE users SET totp_last=? WHERE id=? AND totp_last<? AND totp_secret=?`, step, u.ID, step, u.TOTPSecret)
		return rowsAffected(res, err) == 1
	}
	n, ok := normRecoveryCode(c)
	if !ok {
		return false
	}
	// only a code of the current enrolment: turning two-step sign-in off deletes them, but a request already on its
	// way must not use one after it was turned on again
	res, err := a.db.Exec(`DELETE FROM recovery_codes WHERE user_id=? AND code_hash=? AND EXISTS (SELECT 1 FROM users WHERE id=? AND totp_secret=?
		AND (totp_secret<>'' OR EXISTS (SELECT 1 FROM passkeys WHERE user_id=users.id)))`,
		u.ID, a.recoveryHash(u.ID, n), u.ID, u.TOTPSecret)
	return rowsAffected(res, err) == 1
}

// codeSlots are the buckets a second-step code at sign-in is counted in, from whichever source.
func (a *App) codeSlots(userID string) []slot {
	return []slot{{a.totpAcct, "2fa|" + userID, true}, {a.totpDay, "2fa|" + userID, true}}
}

// stepSlots are the buckets of the second step a signed-in session is asked for (to change the password or two-step
// sign-in, rotate the recovery key, delete the account, finish an authenticator setup), as large as the sign-in's but
// apart: someone who has only the password and fills the sign-in buckets with wrong codes must not keep the real
// person, on a device that is signed in, from changing the password. They are kept per session, like the password
// proofs: another session of the account (a stolen one, with or without the password) filling its own must not keep
// the person's session from these changes either. With two-step sign-in on, a new session needs a right second step
// first; sessions from before it was turned on stay, though, so the account has a daily ceiling across its sessions
// as well (stepDayMax, above one session's totpDayMax), which bounds what many sessions can guess. A password change
// never resets them (only a right code does).
func (a *App) stepSlots(userID, sessionHash string) []slot {
	k := "stepup|" + userID + "|" + sessionHash
	return []slot{{a.totpAcct, k, true}, {a.totpDay, k, true}, {a.stepDay, "stepup|" + userID, true}}
}

// ---- pending sign-ins ----

type pendingSignIn struct {
	userID, authHash string
	created, expires time.Time
	tries            int
	busy             bool         // a code for it is being checked
	notice           int64        // its password_used notice (notices.go), deleted if it finishes
	wa               *waChallenge // its passkey challenge (passkeys.go), used up by the next check
	up               *kdfRaise    // a raise of the password hash's settings sent with the password step (kdfupgrade.go)
	sso              *ssoResult   // the single sign-on round trip the password step followed (sso.go), or nil
}

type pendingStore struct {
	mu sync.Mutex
	m  map[string]*pendingSignIn // token hash ->
	// password_used notices of pending sign-ins that ended without a right code (expired, worn out, pushed out,
	// ended by a password change): they stay, also when another sign-in that shares the notice finishes
	kept map[int64]time.Time
	// password_used notices this process made for a pending sign-in. Only one of these can be known to be needed by no
	// unfinished sign-in: one made before a restart may belong to a sign-in the restart forgot
	made map[int64]time.Time
}

func newPendingStore() *pendingStore {
	return &pendingStore{m: map[string]*pendingSignIn{}, kept: map[int64]time.Time{}, made: map[int64]time.Time{}}
}

// lost removes a pending sign-in that didn't finish; its notice stays.
func (p *pendingStore) lost(k string, now time.Time) {
	if x := p.m[k]; x != nil && x.notice != 0 {
		p.kept[x.notice] = now
	}
	delete(p.m, k)
}

func (p *pendingStore) sweep(now time.Time) {
	for k, x := range p.m {
		if now.After(x.expires) {
			p.lost(k, now)
		}
	}
	for n, at := range p.kept {
		if now.Sub(at) > passwordUsedEvery+pendingTTL {
			delete(p.kept, n)
		}
	}
	for n, at := range p.made {
		if now.Sub(at) > passwordUsedEvery+pendingTTL {
			delete(p.made, n)
		}
	}
}

// add stores a pending sign-in; false when the server holds too many already.
func (p *pendingStore) add(tokHash string, x *pendingSignIn, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sweep(now)
	if len(p.m) >= pendingMax {
		return false
	}
	var mine []string
	for k, o := range p.m {
		if o.userID == x.userID {
			mine = append(mine, k)
		}
	}
	for len(mine) >= pendingPer {
		old := 0
		for i, k := range mine {
			if p.m[k].created.Before(p.m[mine[old]].created) {
				old = i
			}
		}
		p.lost(mine[old], now)
		mine = append(mine[:old], mine[old+1:]...)
	}
	p.m[tokHash] = x
	return true
}

var errPendingBusy = errors.New("being checked")

// claim takes a pending sign-in for one code check. Until done() is called no other request can use it.
func (p *pendingStore) claim(tokHash string, now time.Time) (pendingSignIn, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	x := p.m[tokHash]
	if x == nil || now.After(x.expires) {
		p.lost(tokHash, now)
		return pendingSignIn{}, errors.New("no such sign-in")
	}
	if x.busy {
		return pendingSignIn{}, errPendingBusy
	}
	x.busy = true
	out := *x
	x.wa = nil // a passkey challenge is answered once, rightly or not
	return out, nil
}

// peek says whether a pending sign-in is open, without claiming it.
func (p *pendingStore) peek(tokHash string, now time.Time) (pendingSignIn, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	x := p.m[tokHash]
	if x == nil || now.After(x.expires) {
		p.lost(tokHash, now)
		return pendingSignIn{}, false
	}
	return *x, true
}

// setChallenge gives a pending sign-in a new passkey challenge in place of its previous one.
func (p *pendingStore) setChallenge(tokHash string, ch *waChallenge, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	x := p.m[tokHash]
	if x == nil || now.After(x.expires) {
		return false
	}
	x.wa = ch
	return true
}

// done ends a check: used is true when the code was right (the pending sign-in is gone, single use), counted when
// a wrong code counts against it, false when it was turned away unchecked (rate limit). After a right code it calls
// drop with the sign-in's password_used notice if it is certain nothing else needs it: this process made it, no
// unfinished sign-in shares it or ended with it, and none of the account's is still being given its notice (a
// password step at the same moment may be about to share it). drop runs under the store's lock, so no sign-in can
// take the notice up while it is deleted. When unsure, the notice stays.
func (p *pendingStore) done(tokHash string, used, counted bool, now time.Time, drop func(notice int64)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	x := p.m[tokHash]
	if x == nil {
		return
	}
	x.busy = false
	if counted {
		x.tries++
	}
	if used {
		delete(p.m, tokHash)
		if x.notice == 0 || drop == nil {
			return
		}
		if _, ok := p.kept[x.notice]; ok {
			return
		}
		if _, ok := p.made[x.notice]; !ok {
			return
		}
		for _, o := range p.m {
			if o.notice == x.notice || (o.notice == 0 && o.userID == x.userID) {
				return
			}
		}
		drop(x.notice)
		delete(p.made, x.notice)
		return
	}
	if x.tries >= pendingTries {
		p.lost(tokHash, now)
	}
}

func (p *pendingStore) drop(tokHash string, now time.Time) {
	p.mu.Lock()
	p.lost(tokHash, now)
	p.mu.Unlock()
}

func (p *pendingStore) dropUser(userID string, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, x := range p.m {
		if x.userID == userID {
			p.lost(k, now)
		}
	}
}

// setNotice gives a pending sign-in its password_used notice; made says this process just made it (not reused). A
// sign-in that ended meanwhile (pushed out, ended by a password change) didn't finish: its notice stays.
func (p *pendingStore) setNotice(tokHash string, id int64, made bool, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if id == 0 {
		return
	}
	if made {
		p.made[id] = now
	}
	if x := p.m[tokHash]; x != nil {
		x.notice = id
	} else {
		p.kept[id] = now
	}
}

func (p *pendingStore) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.m)
}

// startPending answers the password step of a sign-in to an account with two-step sign-in: a pending token, nothing
// else. If no right code follows, the account's devices are told (passwordUsedNotice).
func (a *App) startPending(w http.ResponseWriter, r *http.Request, u *user, up *kdfRaise, sso *ssoResult) {
	tok := randToken()
	now := a.now()
	if !a.pending.add(sha256hex(tok), &pendingSignIn{userID: u.ID, authHash: u.AuthHash, created: now, expires: now.Add(pendingTTL), up: up, sso: sso}, now) {
		failBusy(w)
		return
	}
	id, made := a.passwordUsedNotice(u)
	a.pending.setNotice(sha256hex(tok), id, made, now)
	// which second steps the account has (only told after the right password): an authenticator app, a passkey here
	writeJSON(w, http.StatusUnauthorized, map[string]any{"error": twoFactorMsg, "code": twoFactorRequired, "pending": tok,
		"expires_in": int(pendingTTL.Seconds()), "totp": u.TOTPSecret != "", "passkey": a.hasPasskeysHere(r, u)})
}

// ---- routes ----

func (a *App) twoFactorRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/auth/login/2fa", a.login2fa)
	m.HandleFunc("GET /api/me/2fa", a.auth(false, a.twoFactorStatus))
	m.HandleFunc("POST /api/me/2fa/setup", a.auth(false, a.twoFactorSetup))
	m.HandleFunc("POST /api/me/2fa/enable", a.auth(false, a.twoFactorEnable))
	m.HandleFunc("POST /api/me/2fa/disable", a.auth(false, a.twoFactorDisable))
	m.HandleFunc("POST /api/me/2fa/totp/remove", a.auth(false, a.twoFactorRemoveTOTP))
	m.HandleFunc("POST /api/me/2fa/recovery-codes", a.auth(false, a.twoFactorNewCodes))
	m.HandleFunc("DELETE /api/admin/users/{id}/2fa", a.auth(true, a.adminResetTwoFactor))
}

type login2faReq struct {
	Pending string          `json:"pending"`
	Code    string          `json:"code"`
	Passkey json.RawMessage `json:"passkey"` // a passkey's answer to POST /api/auth/login/2fa/passkey's challenge
}

const pendingGone = "this sign-in expired; sign in again with your password"

// login2fa is the second step of a sign-in: the pending token from the password step and a code or a passkey's answer.
func (a *App) login2fa(w http.ResponseWriter, r *http.Request) {
	var req login2faReq
	if !readJSON(w, r, &req) {
		return
	}
	h := sha256hex(req.Pending)
	p, err := a.pending.claim(h, a.now())
	if errors.Is(err, errPendingBusy) {
		fail(w, http.StatusConflict, "this code is being checked; wait a moment")
		return
	}
	if err != nil {
		writeJSON(w, 401, map[string]string{"error": pendingGone, "code": "two_factor_expired"})
		return
	}
	// per (source, account), like the password's account bucket: a source shared by many people (every client of a
	// tailnet server is 127.0.0.1) is not one bucket that one account's own sign-ins could fill for everyone else.
	// A pending token needs the account's right password, and the account's buckets bound the codes across sources.
	ip := limiterIP(a.clientIP(r))
	at, ok := reserve(append([]slot{{a.loginIP, "2fa|" + ip + "|" + p.userID, true}}, a.codeSlots(p.userID)...)...)
	if !ok {
		a.pending.done(h, false, false, a.now(), nil)
		fail(w, 429, "too many attempts, try later")
		return
	}
	u, err := a.userByID(p.userID)
	// the password it was issued for must still be the account's, and the account active with two-step sign-in on
	if err != nil || u.Status != "active" || !ctEqual(u.AuthHash, p.authHash) || !u.twoFactor() {
		a.pending.drop(h, a.now())
		at.refund()
		writeJSON(w, 401, map[string]string{"error": pendingGone, "code": "two_factor_expired"})
		return
	}
	if hasPasskey(req.Passkey) {
		if !a.usePasskey(r, u, p.wa, req.Passkey) {
			a.pending.done(h, false, true, a.now(), nil)
			writeJSON(w, 401, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
			return
		}
	} else if !a.useCode(u, req.Code) {
		a.pending.done(h, false, true, a.now(), nil)
		writeJSON(w, 401, map[string]string{"error": "that code isn't right", "code": "wrong_code"})
		return
	}
	a.pending.done(h, true, false, a.now(), a.dropPasswordUsed) // single use; it finished: nothing to tell

	at.success()
	if p.sso != nil && !a.ssoBeforeSession(w, u, p.sso) {
		return
	}
	ss, err := a.startSession(w, r, u.ID, u.AuthHash)
	if errors.Is(err, errCredentialsChanged) {
		writeJSON(w, 401, map[string]string{"error": pendingGone, "code": "two_factor_expired"})
		return
	}
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.noticeSignIn(u, ss, r)
	if p.sso != nil {
		a.ssoSignedIn(u, p.sso)
		if x, err := a.userByID(u.ID); err == nil {
			u = x // the role may have changed with the admin groups
		}
	}
	// a raise sent with the password step goes on now that the second step was right too (kdfupgrade.go)
	writeJSON(w, 200, a.openRaise(a.sessionBundle(u, ss), p.up, ss))
}

func (a *App) recoveryCodesLeft(userID string) int {
	var n int
	a.db.QueryRow(`SELECT COUNT(*) FROM recovery_codes WHERE user_id=?`, userID).Scan(&n)
	return n
}

func (a *App) twoFactorStatus(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	out := map[string]any{"enabled": u.twoFactor(), "recovery_codes_left": 0, "available": true,
		"totp": u.TOTPSecret != "", "passkeys": u.Passkeys}
	if u.twoFactor() {
		out["recovery_codes_left"] = a.recoveryCodesLeft(u.ID)
	}
	writeJSON(w, 200, out)
}

// proofReq is what a change to two-step sign-in sends: the password proof and, where a second step is asked for too,
// a code (authenticator or recovery) or a passkey's answer to POST /api/me/2fa/passkey's challenge.
type proofReq struct {
	CurrentAuth string          `json:"current_auth"`
	Code        string          `json:"code"`
	Passkey     json.RawMessage `json:"passkey"`
}

func hasPasskey(raw json.RawMessage) bool { return len(raw) > 0 && string(raw) != "null" }

// secondFactor checks the second step sent with a change to two-step sign-in: a code (used up) or a passkey's answer
// to this session's challenge. Counted like a code at sign-in.
func (a *App) secondFactor(w http.ResponseWriter, r *http.Request, u *user, s *session, req proofReq) bool {
	at, ok := reserve(a.stepSlots(u.ID, s.IDHash)...)
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return false
	}
	if hasPasskey(req.Passkey) {
		if !a.usePasskey(r, u, a.waProof.take(s.IDHash, a.now()), req.Passkey) {
			writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
			return false
		}
	} else if !a.useCode(u, req.Code) {
		writeJSON(w, 403, map[string]string{"error": "that code isn't right", "code": "wrong_code"})
		return false
	}
	at.success()
	// a right code: whoever filled the sign-in buckets with wrong ones gets no further than the code step, and the
	// real person, who just proved the second step, may sign in on a new device again
	for _, sl := range a.codeSlots(u.ID) {
		sl.l.clear(sl.key)
	}
	return true
}

// stepUpRequired answers an app that sent no second step for a change that needs one: older versions don't ask for
// it, and show this message.
const stepUpRequired = "second_step_required"

// noSecondStep is the condition (on users) that the account has no second step. stepUp decides from the account as it
// was when the request was let in, and its body may take a while to arrive: a change it let through without a second
// step is stored only if this still holds, so two-step sign-in turned on meanwhile isn't skipped.
const noSecondStep = `(totp_secret='' AND NOT EXISTS (SELECT 1 FROM passkeys WHERE user_id=users.id))`

type queryRower interface {
	QueryRow(query string, args ...any) *sql.Row
}

// stepUpLate answers a change that stepUp let through without a second step when, by the time it was to be stored,
// two-step sign-in had been turned on: the client asks for the second step and sends the change again. False when
// that isn't why it wasn't stored.
func stepUpLate(w http.ResponseWriter, q queryRower, userID string, checked bool) bool {
	var on bool
	if checked || q.QueryRow(`SELECT NOT `+noSecondStep+` FROM users WHERE id=?`, userID).Scan(&on) != nil || !on {
		return false
	}
	writeJSON(w, 403, map[string]string{"code": stepUpRequired,
		"error": "two-step sign-in was just turned on for this account: confirm with a code from your authenticator app, a recovery code or a passkey"})
	return true
}

// stepUp checks the second step for changing the password, rotating the recovery key or deleting the account, when
// two-step sign-in is on: the same as turning it off needs, so a session and the password alone can't do it.
func (a *App) stepUp(w http.ResponseWriter, r *http.Request, u *user, s *session, code string, passkey json.RawMessage) bool {
	if !u.twoFactor() {
		return true
	}
	if strings.TrimSpace(code) == "" && !hasPasskey(passkey) {
		writeJSON(w, 403, map[string]string{"code": stepUpRequired,
			"error": "this account uses two-step sign-in: confirm with a code from your authenticator app, a recovery code or a passkey (update the app if it doesn't ask for one)"})
		return false
	}
	return a.secondFactor(w, r, u, s, proofReq{Code: code, Passkey: passkey})
}

// checkPassword verifies the password proof sent with a change to two-step sign-in, counted like a password change.
func (a *App) checkPassword(w http.ResponseWriter, r *http.Request, u *user, s *session, what, proof string) bool {
	at, ok := reserve(slot{a.loginAcct, what + "|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return false
	}
	if !a.proofOK(w, r, u, s, at, proof) {
		return false
	}
	at.success()
	return true
}

// proofOK checks the password proof of a signed-in session (to change the password or two-step sign-in, rotate the
// recovery key, delete the account) and answers the request when it fails. Everything that admits a proof is counted
// per session, not per account: another session of the account (one that was stolen, say) sending wrong or many
// proofs must not keep the person's own session from changing the password, also not once it is signed out. The
// endpoints' own buckets (keyed by the session too) reset on a right proof, so these checks are bounded besides:
// proofsPerSession per proofWindow, right or wrong, and proofInFlight at once. They wait for an Argon2 slot in the
// known lane, never in the queue that turns unknown browsers away, and leave it when the client has gone; their place
// is their own, apart from the known browsers' sign-ins (knownTurn). On busy, at (the endpoint's bucket) and the proof
// are given back.
func (a *App) proofOK(w http.ResponseWriter, r *http.Request, u *user, s *session, at *attempt, proof string) bool {
	if !a.proofs.take(s.IDHash) {
		at.refund()
		fail(w, 429, "too many attempts, try later")
		return false
	}
	release, ok := a.proofBusy.take(s.IDHash, proofInFlight)
	if !ok {
		a.proofs.give(s.IDHash)
		at.refund()
		failBusy(w)
		return false
	}
	defer release()
	good, busy := verifySecretCtx(r.Context(), false, u.AuthHash, proof)
	if busy != nil {
		a.proofs.give(s.IDHash)
		at.refund()
		failBusy(w)
		return false
	}
	if !good {
		fail(w, 403, "that password isn't right")
		return false
	}
	return true
}

// twoFactorSetup makes a new authenticator secret and shows it once; it is on only after a code from it was confirmed.
func (a *App) twoFactorSetup(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req proofReq
	if !readJSON(w, r, &req) || !a.checkPassword(w, r, u, s, "2fa-setup", req.CurrentAuth) {
		return
	}
	if u.TOTPSecret != "" {
		fail(w, http.StatusConflict, "two-step sign-in is already on")
		return
	}
	// two-step sign-in already on with a passkey: adding an authenticator app needs a second step too. The setup
	// records whether it was checked: one made without (while two-step sign-in was off) can't be finished once it is on.
	checked := u.twoFactor()
	if checked && !a.secondFactor(w, r, u, s, req) {
		return
	}
	secret := randBytes(20) // 160 bits, as RFC 4226 recommends
	defer clear(secret)
	res, err := a.db.Exec(`UPDATE users SET totp_pending=? WHERE id=? AND totp_secret='' AND auth_hash=? AND status='active'`,
		a.sealPending(u.ID, secret, checked, a.now()), u.ID, u.AuthHash)
	if rowsAffected(res, err) != 1 {
		fail(w, http.StatusConflict, "your account changed meanwhile; try again")
		return
	}
	key := b32Secret.EncodeToString(secret)
	writeJSON(w, 200, map[string]any{"secret": key, "uri": otpauthURI(u.Email, key), "algorithm": "SHA1", "digits": totpDigits, "period": totpPeriod})
}

type codeReq struct {
	Code string `json:"code"`
}

// twoFactorEnable turns the authenticator app on once a code from the new secret is right. If it is the account's first
// second step, it returns the recovery codes: the only time they are shown (with a passkey already there, the account
// keeps the codes it has). A setup is good for totpSetupTTL; one begun while two-step sign-in was off can't be
// finished once a passkey turned it on (that would add a second step without one), and adding a passkey or changing
// the password drops it anyway.
func (a *App) twoFactorEnable(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req codeReq
	if !readJSON(w, r, &req) {
		return
	}
	if u.TOTPSecret != "" {
		fail(w, http.StatusConflict, "two-step sign-in is already on")
		return
	}
	if u.TOTPPending == "" {
		fail(w, http.StatusConflict, "start the setup again")
		return
	}
	secret, checked, err := a.openPending(u.ID, u.TOTPPending, a.now())
	if err != nil {
		fail(w, http.StatusConflict, "start the setup again")
		return
	}
	defer clear(secret)
	// a setup is finished only under the two-step sign-in state it was begun in: one begun while it was off can't add a
	// second step once it is on, and one checked against a second step that is gone since (turned off) can't turn it on
	if u.twoFactor() != checked {
		fail(w, http.StatusConflict, "start the setup again")
		return
	}
	at, ok := reserve(a.stepSlots(u.ID, s.IDHash)...)
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	step, good := totpMatch(secret, asTyped(req.Code), a.now())
	if !good {
		writeJSON(w, 403, map[string]string{"error": "that code isn't right", "code": "wrong_code"})
		return
	}
	codes := newRecoveryCodes()
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	// and only if no passkey came meanwhile, unless the setup was checked with a second step
	res, err := tx.Exec(`UPDATE users SET totp_secret=?, totp_pending='', totp_last=? WHERE id=? AND totp_pending=? AND totp_secret='' AND status='active'
		AND (? OR NOT EXISTS (SELECT 1 FROM passkeys WHERE user_id=users.id))`,
		a.sealTOTP(u.ID, "on", secret), step, u.ID, u.TOTPPending, checked)
	if rowsAffected(res, err) != 1 {
		fail(w, http.StatusConflict, "start the setup again")
		return
	}
	var keys int
	if tx.QueryRow(`SELECT COUNT(*) FROM passkeys WHERE user_id=?`, u.ID).Scan(&keys) != nil {
		fail(w, 500, "server error")
		return
	}
	if keys > 0 {
		codes = nil
	} else if a.replaceCodes(tx, u.ID, codes) != nil {
		fail(w, 500, "server error")
		return
	}
	if tx.Commit() != nil {
		fail(w, 500, "server error")
		return
	}
	at.success()
	a.factorNotice(u, s, r, noticeTOTPAdded)
	if codes == nil {
		a.audit(u.Email, "added an authenticator app", u.Email, "")
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	a.audit(u.Email, "turned on two-step sign-in", u.Email, "")
	writeJSON(w, 200, map[string]any{"recovery_codes": codes})
}

// proofAndCode checks what turning two-step sign-in off or making new recovery codes needs: the password proof and a
// current code (or a recovery code, which is used up, or a passkey).
func (a *App) proofAndCode(w http.ResponseWriter, r *http.Request, u *user, s *session, what string) bool {
	var req proofReq
	if !readJSON(w, r, &req) || !a.checkPassword(w, r, u, s, what, req.CurrentAuth) {
		return false
	}
	if !u.twoFactor() {
		fail(w, http.StatusConflict, "two-step sign-in is off")
		return false
	}
	return a.secondFactor(w, r, u, s, req)
}

// twoFactorDisable turns two-step sign-in off: the authenticator app, the passkeys and the recovery codes go.
func (a *App) twoFactorDisable(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if !a.proofAndCode(w, r, u, s, "2fa-off") {
		return
	}
	if !a.turnOff(r.Context(), u.ID, u.TOTPSecret) {
		fail(w, http.StatusConflict, "two-step sign-in changed meanwhile; try again")
		return
	}
	a.audit(u.Email, "turned off two-step sign-in", u.Email, "")
	a.factorNotice(u, s, r, noticeTwoFactorOff)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// turnOff removes the account's authenticator secret, passkeys and recovery codes; with secret, only if it is still
// that one. False when two-step sign-in was off.
func (a *App) turnOff(ctx context.Context, userID, secret string) bool {
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return false
	}
	defer tx.Rollback()
	var on int
	if tx.QueryRow(`SELECT (totp_secret<>'') + (SELECT COUNT(*) FROM passkeys WHERE user_id=users.id) FROM users WHERE id=? AND (?='' OR totp_secret=?)`,
		userID, secret, secret).Scan(&on) != nil || on == 0 {
		return false
	}
	for _, q := range []string{
		`UPDATE users SET totp_secret='', totp_pending='', totp_last=0 WHERE id=?`,
		`DELETE FROM recovery_codes WHERE user_id=?`,
		`DELETE FROM passkeys WHERE user_id=?`,
	} {
		if _, err := tx.Exec(q, userID); err != nil {
			return false
		}
	}
	if tx.Commit() != nil {
		return false
	}
	a.pending.dropUser(userID, a.now())
	a.waProof.dropUser(userID)
	a.waReg.dropUser(userID)
	a.waSignin.dropUser(userID) // a sign-in passkey being added may have been checked with a second step now gone
	return true
}

// twoFactorRemoveTOTP removes the authenticator app and keeps the passkeys; without a passkey it is the same as
// turning two-step sign-in off.
func (a *App) twoFactorRemoveTOTP(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	// before the second step is checked, so a recovery code isn't used up for nothing
	if u.TOTPSecret == "" {
		fail(w, http.StatusConflict, "no authenticator app is set up")
		return
	}
	if !a.proofAndCode(w, r, u, s, "2fa-off") {
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	res, err := tx.Exec(`UPDATE users SET totp_secret='', totp_pending='', totp_last=0 WHERE id=? AND totp_secret=?`, u.ID, u.TOTPSecret)
	if rowsAffected(res, err) != 1 {
		fail(w, http.StatusConflict, "two-step sign-in changed meanwhile; try again")
		return
	}
	var keys int
	if tx.QueryRow(`SELECT COUNT(*) FROM passkeys WHERE user_id=?`, u.ID).Scan(&keys) != nil {
		fail(w, 500, "server error")
		return
	}
	if keys == 0 {
		if _, err := tx.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, u.ID); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	if tx.Commit() != nil {
		fail(w, 500, "server error")
		return
	}
	// the passkey registrations begun meanwhile go, also when passkeys stay: one checked with a code of this app would
	// otherwise still add a second step (the UPDATE above ended its setups)
	a.waReg.dropUser(u.ID)
	a.waSignin.dropUser(u.ID)
	if keys == 0 {
		// two-step sign-in is off now: as in turnOff and removePasskey, the sign-ins and passkey ceremonies begun
		// under it go
		a.pending.dropUser(u.ID, a.now())
		a.waProof.dropUser(u.ID)
		a.audit(u.Email, "turned off two-step sign-in", u.Email, "")
		a.factorNotice(u, s, r, noticeTwoFactorOff)
	} else {
		a.audit(u.Email, "removed the authenticator app", u.Email, "")
		a.factorNotice(u, s, r, noticeTOTPRemoved)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "two_factor": keys > 0})
}

// twoFactorNewCodes replaces the recovery codes (the old ones stop working) and shows the new ones once.
func (a *App) twoFactorNewCodes(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if !a.proofAndCode(w, r, u, s, "2fa-codes") {
		return
	}
	codes := newRecoveryCodes()
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	var n int
	// only while two-step sign-in is still on with the same authenticator secret (or none, with a passkey: an account
	// whose second steps are passkeys alone has recovery codes too)
	if tx.QueryRow(`SELECT COUNT(*) FROM users WHERE id=? AND totp_secret=? AND (totp_secret<>'' OR EXISTS (SELECT 1 FROM passkeys WHERE user_id=users.id))`,
		u.ID, u.TOTPSecret).Scan(&n) != nil || n != 1 {
		fail(w, http.StatusConflict, "two-step sign-in changed meanwhile; try again")
		return
	}
	if a.replaceCodes(tx, u.ID, codes) != nil || tx.Commit() != nil {
		fail(w, 500, "server error")
		return
	}
	a.audit(u.Email, "made new recovery codes", u.Email, "")
	a.factorNotice(u, s, r, noticeRecoveryCodes)
	writeJSON(w, 200, map[string]any{"recovery_codes": codes})
}

// adminResetTwoFactor turns two-step sign-in off for someone who lost their authenticator and recovery codes. They
// sign in with the password alone and can turn it on again; their devices show a notice that it happened.
func (a *App) adminResetTwoFactor(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	id := r.PathValue("id")
	if id == u.ID {
		fail(w, 400, "turn off your own two-step sign-in under Account")
		return
	}
	a.adminMu.Lock()
	defer a.adminMu.Unlock()
	target, err := a.userByID(id)
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	if !a.adminGuard(w, u, target, false) {
		return
	}
	if !a.turnOff(r.Context(), id, "") {
		fail(w, http.StatusConflict, "two-step sign-in is already off")
		return
	}
	a.notify(id, noticeTwoFactorReset, "", "")
	a.audit(u.Email, "two-step sign-in turned off", target.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}
