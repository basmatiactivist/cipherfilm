package main

import (
	"crypto/hmac"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

type userView struct {
	ID    string `json:"id"`
	Email string `json:"email"`
	Role  string `json:"role"`
	// the admin allows this person search of explicit content: the apps then offer to turn off its filter in settings
	NSFW bool `json:"nsfw"`
}

// sessionOut is what a signed-in client needs to unlock its keys (sessionBundle). Its fields are in the order of
// their JSON names, as the map it replaces wrote them; the keys marked omitempty are absent unless set.
type sessionOut struct {
	CredID      *string         `json:"cred_id,omitempty"` // passwordless sign-in: the passkey used (signinpasskeys.go)
	CSRF        string          `json:"csrf"`
	IdentitySig string          `json:"identity_sig"`
	IdleDays    int             `json:"idle_days"` // devices unused this many days are signed out
	Indexer     string          `json:"indexer"`   // the device that computes the search index ("" = none yet)
	KDF         json.RawMessage `json:"kdf"`
	KDFUpgrade  bool            `json:"kdf_upgrade,omitempty"` // the password hash is to be strengthened (openRaise)
	KEMPubkey   string          `json:"kem_pubkey"`            // X-Wing public key for sealed blobs version 3, "" until a client set it
	Map         *mapConfig      `json:"map,omitempty"`         // the base map's styles; absent when the operator turned the map off
	// a signed-in Android app of the account is older than 2.15.0 or doesn't say its version: the clients then
	// don't seal leftover item keys again with version 3, which such an app can't open (appversion.go)
	OldAndroidApps bool   `json:"old_android_apps"`
	PRFSaltV       *int   `json:"prf_salt_v,omitempty"` // passwordless sign-in: the passkey's PRF salt version
	Pubkey         string `json:"pubkey"`
	ServerVersion  string `json:"server_version"` // shown in the apps' settings
	SessionID      string `json:"session_id"`     // this device in the device list
	// sharing (docs/SHARING.md): whether sharing is on for the account, its published signing key and identity
	// statement ("" until a client set them); their presence says the server can share
	Sharing          bool     `json:"sharing"`
	SigPubkey        string   `json:"sig_pubkey"`
	TwoFactor        bool     `json:"two_factor"`
	User             userView `json:"user"`
	WrappedMasterPRF *string  `json:"wrapped_master_prf,omitempty"` // passwordless sign-in: the master key under the PRF
	WrappedMasterPW  string   `json:"wrapped_master_pw"`
	WrappedPrivkey   string   `json:"wrapped_privkey"`
}

// sessionBundle is what a signed-in client needs to unlock its keys.
func (a *App) sessionBundle(u *user, s *session) *sessionOut {
	return &sessionOut{
		User:            userView{u.ID, u.Email, u.Role, u.NSFW},
		CSRF:            s.CSRF,
		SessionID:       s.Pub,
		Indexer:         a.liveIndexer(u),
		KDF:             json.RawMessage(u.KDF),
		WrappedMasterPW: u.WrappedMasterPW,
		WrappedPrivkey:  u.WrappedPrivkey,
		Pubkey:          u.Pubkey,
		KEMPubkey:       u.KEMPubkey,
		ServerVersion:   version,
		TwoFactor:       u.twoFactor(),
		IdleDays:        idleDays(u.IdleDays),
		OldAndroidApps:  a.oldAndroidApps(u.ID),
		SigPubkey:       u.SigPubkey,
		IdentitySig:     u.IdentitySig,
		Sharing:         a.sharingFor(u.ID),
		Map:             a.mapConf,
	}
}

// ---- setup ----

func (a *App) setupStatus(w http.ResponseWriter, r *http.Request) {
	var n int
	scanned(a.db.QueryRow(`SELECT COUNT(*) FROM setup_state`).Scan(&n))
	// no version here: before sign-in nobody learns which release runs, so a scan can't pick its targets by
	// version. Signed-in clients get it with their session (sessionBundle, /api/me).
	out := map[string]any{"needs_setup": n > 0}
	writeJSON(w, 200, out)
}

type setupReq struct {
	SetupToken string `json:"setup_token"`
	Email      string `json:"email"`
	keyBundle
}

func (a *App) setup(w http.ResponseWriter, r *http.Request) {
	ip := "setup|" + limiterIP(a.clientIP(r))
	if !a.loginIP.allowed(ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var req setupReq
	if !readJSON(w, r, &req) {
		return
	}
	email, ok := normEmail(req.Email)
	if !ok || req.validate() != nil {
		fail(w, 400, "invalid request")
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	var want string
	// only while there is no account yet: one made on the console first ends the setup, even before a restart
	if err := tx.QueryRow(`SELECT token_hash FROM setup_state WHERE id=1 AND NOT EXISTS (SELECT 1 FROM users)`).Scan(&want); err != nil {
		fail(w, 404, "setup is already complete")
		return
	}
	if !ctEqual(sha256hex(req.SetupToken), want) {
		a.loginIP.fail(ip)
		fail(w, 403, "wrong setup token")
		return
	}
	id, err := insertUser(r.Context(), tx, email, "admin", 0, req.keyBundle, a.now())
	if err != nil {
		serverError(w, err)
		return
	}
	if _, err := tx.Exec(`DELETE FROM setup_state`); err != nil {
		serverError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	ss, err := a.startSession(w, r, id, "")
	if err != nil {
		serverError(w, err)
		return
	}
	u, _ := a.userByID(id)
	writeJSON(w, 201, a.sessionBundle(u, ss))
}

// ---- login ----

// fakeParams are deterministic per e-mail so unknown accounts look like real ones.
func (a *App) fakeParams(email string) kdfParams {
	return kdfParams{Alg: "argon2id13", V: 1, Ops: defaultOps, Mem: defaultMem, Salt: b64.EncodeToString(hmacSum(a.secret, "fakesalt|"+email)[:16])}
}

// paramsPerSource: answers of /api/auth/params per source per 15 minutes (a browser it knows for the account isn't
// counted: knownDevice; IPv6 sources grouped by /64, limiterIP). Every sign-in from a new browser asks once, and many
// people can come from one address (an office, a carrier's NAT, a proxy without TRUST_PROXY): 300 lets one address
// sign in a new browser every 3 seconds and still keeps someone trying addresses at 1200 an hour.
// AUTH_PARAMS_PER_SOURCE sets another number (paramsSetting).
const paramsPerSource = 300

// paramsSetting reads AUTH_PARAMS_PER_SOURCE: empty for paramsPerSource, else a whole number from 10 to 100000.
func paramsSetting(v string) (int, error) {
	if v = strings.TrimSpace(v); v == "" {
		return paramsPerSource, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 10 || n > 100000 {
		return 0, fmt.Errorf("AUTH_PARAMS_PER_SOURCE: a whole number from 10 to 100000, not %q", v)
	}
	return n, nil
}

// authParams tells a client the settings to derive the password's proof with, before it signs in. An unknown address
// gets settings made up from it (fakeParams), always the same, and real ones go out in exactly the same form (decoded
// and encoded again, whatever the stored text looks like), so the answer alone doesn't tell whether an account
// exists. Settings an account has that differ from the default, or a salt that changes with a new password, still
// would, to someone who asks often: so each source gets paramsPerSource answers per 15 minutes, the same for known and
// unknown addresses (a refusal says nothing either).
func (a *App) authParams(w http.ResponseWriter, r *http.Request) {
	email, ok := normEmail(r.URL.Query().Get("email"))
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	u, err := a.userByEmail(email)
	if err != nil || !a.knownDevice(r, u) {
		if !a.paramsIP.take(limiterIP(a.clientIP(r))) {
			fail(w, 429, "too many attempts, try later")
			return
		}
	}
	if err == nil {
		var k kdfParams
		if json.Unmarshal([]byte(u.KDF), &k) == nil {
			writeJSON(w, 200, k)
			return
		}
		writeJSON(w, 200, json.RawMessage(u.KDF))
		return
	}
	writeJSON(w, 200, a.fakeParams(email))
}

type loginReq struct {
	Email string `json:"email"`
	Auth  string `json:"auth"`
	// optional: stronger settings for the password hash, and the proof derived with them from the same password, sent
	// by the client when the account's are below the default (kdfupgrade.go)
	NewKDF  *kdfParams `json:"new_kdf"`
	NewAuth string     `json:"new_auth"`
	// the token of a single sign-on round trip for this account (sso_flow.go ssoClaim): the password step that follows it
	SSO string `json:"sso"`
}

func (a *App) login(w http.ResponseWriter, r *http.Request) {
	var req loginReq
	if !readJSON(w, r, &req) {
		return
	}
	email, ok := normEmail(req.Email)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	// The attempt is counted before the Argon2 check, so concurrent guesses cannot exceed the caps. The account
	// bucket is keyed by (account, source): failures from one source never lock the real user out from another.
	ip := limiterIP(a.clientIP(r))
	u, err := a.userByEmail(email)
	slots := []slot{{a.loginIP, "login|" + ip, false}, {a.loginAcct, "login|" + email + "|" + ip, true}}
	known := false
	if err == nil {
		u, known = a.knownDeviceNow(r, u)
	}
	if known {
		// a browser that signed in before is limited per account, not per source (see device.go)
		slots = []slot{{a.loginDev, "login|" + u.ID, true}}
		release, ok := a.knownTurn(u.ID)
		if !ok {
			failBusy(w)
			return
		}
		defer release()
	} else {
		// at most sourceInFlight at once from one source, right or wrong (sign-ins and recoveries together)
		release, ok := a.sourceTurn(ip)
		if !ok {
			failBusy(w)
			return
		}
		defer release()
	}
	at, ok := reserve(slots...)
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	hash := a.dummyHash
	if err == nil {
		hash = u.AuthHash
	}
	good, busy := verifySecretCtx(r.Context(), !known, hash, req.Auth)
	if busy != nil {
		at.refund()
		failBusy(w)
		return
	}
	if !(good && err == nil && u.Status == "active") {
		fail(w, 401, "wrong e-mail or password")
		return
	}
	at.success()
	// single sign-on (sso.go): with a round trip's token, the password step that follows it; without one, an account
	// that must sign in through the identity provider is told so, only now that the password was right (so the answer
	// doesn't tell anyone else which accounts are linked)
	var sso *ssoResult
	if req.SSO != "" {
		if sso = a.ssoTake(req.SSO, u); sso == nil {
			writeJSON(w, 401, map[string]string{"error": "this single sign-on expired; start again", "code": "sso_expired"})
			return
		}
	} else if a.ssoRequired(u) {
		failSSORequired(w, a)
		return
	}
	// a raise of the password hash's settings sent with it goes on with the sign-in: left open for the session it
	// starts, at once or, with two-step sign-in, once the second step is right (kdfupgrade.go)
	up := raiseFor(u, req.NewKDF, req.NewAuth)
	// two-step sign-in: no session and none of the account's keys yet, only a token for the code step (twofactor.go).
	// After single sign-on too, unless the administrator let the identity provider's sign-in count as that step; never
	// for linking an account by its e-mail, which the account's own second step must allow
	if u.twoFactor() && !(sso != nil && sso.kind == "signin" && a.ssoSecondStep()) {
		a.startPending(w, r, u, up, sso)
		return
	}
	// signed in without the account's own second step (the IdP's counted as it): no raise then, since the new proof it
	// stores is a password change, which needs that step; the next sign-in that gives it raises the settings
	if u.twoFactor() {
		up = nil
	}
	if sso != nil && !a.ssoBeforeSession(w, u, sso) {
		return
	}
	ss, err := a.startSession(w, r, u.ID, u.AuthHash)
	if errors.Is(err, errCredentialsChanged) {
		fail(w, 401, "wrong e-mail or password")
		return
	}
	if err != nil {
		serverError(w, err)
		return
	}
	a.noticeSignIn(u, ss, r)
	if sso != nil {
		a.ssoSignedIn(u, sso)
		if x, err := a.userByID(u.ID); err == nil {
			u = x // the role may have changed with the admin groups
		}
	}
	writeJSON(w, 200, a.openRaise(a.sessionBundle(u, ss), up, ss))
}

// failBusy answers a credential check that could not get its turn (or whose client has gone).
func failBusy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "5")
	fail(w, 503, "the server is busy, try again in a moment")
}

func (a *App) logout(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	a.deleteSessions(`id_hash=?`, s.IDHash) // and the invites made from it
	a.live.recheck(u.ID)                    // its live-update streams end too
	clearCookie(w)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) me(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	writeJSON(w, 200, a.sessionBundle(u, s))
}

// kemPubkeyChallenge is sigPubkeyChallenge's twin for the X-Wing key: a fresh secret sealed to the account's X25519
// key, which only a device holding the master key opens, answered by the next PUT /api/me/kem-pubkey of the session.
func (a *App) kemPubkeyChallenge(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	a.possessionChallenge(w, u, s, a.kemProof)
}

type kemPubkeyReq struct {
	KEMPubkey   string          `json:"kem_pubkey"`
	Possession  string          `json:"possession"` // the answer to POST /api/me/kem-pubkey/challenge
	CurrentAuth string          `json:"current_auth"`
	Code        string          `json:"code"`
	Passkey     json.RawMessage `json:"passkey"`
}

// putKEMPubkey stores the account's X-Wing public key (docs/CRYPTO.md, sealed blobs version 3), which the phone's
// background backup and search indexer seal to and the identity statement signs. The clients derive the key pair from
// the master key and set the public key when it is missing or differs from the one they compute; the server can't
// check it against the master key it never sees. So a session alone never sets it: the device answers a challenge
// only the account's X25519 private key opens (kemPubkeyChallenge), for this very key, or, to replace one, gives the
// password and, with two-step sign-in, the second step, as a password change does. A stolen session alone can't put
// in a key of its own that the backup would then seal new photos to. The same key again changes nothing and takes
// the session alone (an older app setting it at unlock); a key that comes with the account at registration needs
// nothing more either. A 2.15.0 app sends no answer: refused (403 possession), it tries again at its next unlock.
func (a *App) putKEMPubkey(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req kemPubkeyReq
	if !readJSON(w, r, &req) {
		return
	}
	kp, err := b64.DecodeString(req.KEMPubkey)
	if err != nil || len(kp) != kemPubkeyLen {
		fail(w, 400, "invalid request")
		return
	}
	if req.KEMPubkey == u.KEMPubkey {
		noContent(w)
		return
	}
	if req.Possession != "" {
		ch := a.kemProof.take(s.IDHash, a.now())
		got, err := b64.DecodeString(req.Possession)
		if ch == nil || ch.userID != u.ID || err != nil || !hmac.Equal(got, possessionMACFor(labelKEMPossession, ch.secret, u.ID, kp)) {
			writeJSON(w, 403, map[string]string{"error": "this device couldn't show it holds your account's key; try again", "code": "possession"})
			return
		}
		// only over what was read: a change that ran meanwhile isn't undone
		res, err := a.db.Exec(`UPDATE users SET kem_pubkey=? WHERE id=? AND kem_pubkey=? AND status='active'`, req.KEMPubkey, u.ID, u.KEMPubkey)
		if rowsAffected(res, err) != 1 {
			fail(w, 409, "your account changed meanwhile; try again")
			return
		}
		a.keyReplaced(u, u.KEMPubkey != "")
		noContent(w)
		return
	}
	if req.CurrentAuth == "" {
		writeJSON(w, 403, map[string]string{"error": "this device couldn't show it holds your account's key; try again", "code": "possession"})
		return
	}
	at, ok := reserve(slot{a.loginAcct, "kemkey|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if !a.proofOK(w, r, u, s, at, req.CurrentAuth) {
		return
	}
	if !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	checked := u.twoFactor()
	res, err := a.db.Exec(`UPDATE users SET kem_pubkey=? WHERE id=? AND auth_hash=? AND status='active' AND kem_pubkey=? AND (? OR `+noSecondStep+`)`,
		req.KEMPubkey, u.ID, u.AuthHash, u.KEMPubkey, checked)
	if err != nil {
		serverError(w, err)
		return
	}
	if rowsAffected(res, nil) != 1 {
		if !stepUpLate(w, a.db, u.ID, checked) {
			fail(w, 409, "your account changed meanwhile; try again")
		}
		return
	}
	at.success()
	a.keyReplaced(u, u.KEMPubkey != "")
	noContent(w)
}

// keyReplaced: a stored X-Wing key was replaced (not set the first time): the people the account shares with load
// its keys again (its identity statement signs the X-Wing key).
func (a *App) keyReplaced(u *user, replaced bool) {
	if !replaced {
		return
	}
	a.changed(u.ID, tShares)
	a.pingSharesOf(u.ID)
}
