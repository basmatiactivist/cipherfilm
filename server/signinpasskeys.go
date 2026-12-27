package main

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
)

// Sign-in passkeys: signing in and unlocking with a passkey alone, no password (docs/CRYPTO.md §5).
//
// They are a list of their own, apart from the passkeys of two-step sign-in (passkeys.go): a sign-in passkey never
// counts as a second step, and a second-step passkey never signs in alone. Each one keeps a copy of the master key
// wrapped under a key from its PRF output (hmac-secret): the client turns the secret into KDF(prf, "PRFWRAP1", 1) and
// sends only the wrapped copy (wrapped_master_prf). The server never sees the PRF output: it only checks the passkey's
// answers and, for a right one with user verification, starts a session and hands back that passkey's copy. A
// passkey with user verification counts as both steps of a sign-in, so adding one needs the password and, while
// two-step sign-in is on, a second step too.
//
// Adding one takes two answers: the new passkey is made (with the PRF extension asked for), then it answers a
// challenge with the PRF salt, which gives the client the secret to wrap with. The passkey is stored only with its
// copy, so there is never one that signs in but can't unlock.
//
// The salt is the same for every passkey (prfSalt), so the sign-in needs no e-mail first: the server can't know which
// passkey will answer, and evalByCredential would need the list of an account's credentials. The PRF output differs
// per credential anyway. prfSaltV is stored with each copy, so the salt can change in a later version.

const prfSaltV = 1

var prfSalt = sha256.Sum256([]byte("cipherfilm prf unlock v1"))

const (
	wrappedPRFLen   = 1 + 24 + 32 + 16 // the version-1 wrap of a 32-byte key
	unlockPending   = 2000             // open passwordless sign-ins kept at once
	unlockPerSource = 20               // of them from one source (limiterIP)
	errNoUnlockMsg  = "that passkey is a second step only: sign in with your password, or add a passkey under Sign in with passkey"
)

// challengeSource is the source key of the open passwordless sign-ins: limiterIP's, but an IPv6 /64 widened to its /48.
func challengeSource(ip string) string {
	if p, err := netip.ParsePrefix(ip); err == nil && p.Addr().Is6() && p.Bits() > 48 {
		if q, err := p.Addr().Prefix(48); err == nil {
			return q.String()
		}
	}
	return ip
}

func (a *App) signinPasskeyRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/auth/passkey/begin", a.unlockLoginBegin)
	m.HandleFunc("POST /api/auth/passkey", a.unlockLogin)
	m.HandleFunc("GET /api/me/signin-passkeys", a.auth(false, a.signinList))
	m.HandleFunc("POST /api/me/signin-passkeys/begin", a.auth(false, a.signinAddBegin))
	m.HandleFunc("POST /api/me/signin-passkeys/check", a.auth(false, a.signinAddCheck))
	m.HandleFunc("PUT /api/me/signin-passkeys", a.auth(false, a.signinAdd))
	m.HandleFunc("PATCH /api/me/signin-passkeys/{id}", a.auth(false, a.signinRename))
	m.HandleFunc("DELETE /api/me/signin-passkeys/{id}", a.auth(false, a.signinDelete))
	m.HandleFunc("POST /api/me/signin-passkeys/{id}/second-step", a.auth(false, a.signinAsSecondStep))
	m.HandleFunc("POST /api/me/unlock/passkey/begin", a.auth(false, a.reopenBegin))
	m.HandleFunc("POST /api/me/unlock/passkey", a.auth(false, a.reopen))
	// 2.12.0 let a second-step passkey unlock; the apps of that version get told to update
	for _, p := range []string{"POST /api/me/passkeys/{id}/unlock/begin", "PUT /api/me/passkeys/{id}/unlock", "DELETE /api/me/passkeys/{id}/unlock"} {
		m.HandleFunc(p, a.auth(false, func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
			writeJSON(w, http.StatusGone, map[string]string{"error": "Update the app: passkeys that sign in without the password are now under Account, Sign in with passkey.", "code": "update_app"})
		}))
	}
}

func prfInputs() webauthn.LoginOption {
	return webauthn.WithAssertionExtensions(webauthn.WithExtensionPRF(protocol.PRFValues{First: prfSalt[:]}))
}

// noPRFSecret refuses an answer that carries the PRF output: it is the client's alone and must never be sent here.
func noPRFSecret(raw json.RawMessage) bool {
	var x struct {
		Ext struct {
			PRF *struct {
				Results json.RawMessage `json:"results"`
			} `json:"prf"`
		} `json:"clientExtensionResults"`
	}
	if json.Unmarshal(raw, &x) != nil {
		return false
	}
	return x.Ext.PRF == nil || len(x.Ext.PRF.Results) == 0 || string(x.Ext.PRF.Results) == "null"
}

// ---- stored sign-in passkeys ----

type signinKey struct {
	passkey
	wrapped string
	saltV   int
}

// signinKeysOf lists an account's sign-in passkeys; with rpID, only those made for that name (and readable).
func (a *App) signinKeysOf(userID, rpID string) ([]signinKey, error) {
	rows, err := a.db.Query(`SELECT id,cred_id,rp_id,cred,name,created_at,last_used_at,wrapped,salt_v FROM signin_passkeys
		WHERE user_id=? AND (?='' OR rp_id=?) ORDER BY created_at, id`, userID, rpID, rpID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []signinKey
	for rows.Next() {
		k := signinKey{passkey: passkey{UserID: userID}}
		if err := rows.Scan(&k.ID, &k.CredID, &k.RPID, &k.sealed, &k.Name, &k.Created, &k.LastUsed, &k.wrapped, &k.saltV); err != nil {
			return nil, err
		}
		if rpID != "" {
			if k.cred, err = a.openPasskey(userID, k.CredID, k.sealed); err != nil {
				continue // not this server's (a database from elsewhere) or changed: never accepted
			}
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func signinCreds(l []signinKey) []webauthn.Credential {
	out := make([]webauthn.Credential, len(l))
	for i, k := range l {
		out[i] = k.cred
	}
	return out
}

// recordSigninUse stores the passkey's new signature counter, only if the record is still the one that was checked,
// so two requests with the same answer can't both pass.
func (a *App) recordSigninUse(u *user, k signinKey, cred *webauthn.Credential) bool {
	sealed, err := a.sealPasskey(u.ID, k.CredID, cred)
	if err != nil {
		return false
	}
	res, err := a.db.Exec(`UPDATE signin_passkeys SET cred=?, last_used_at=? WHERE id=? AND user_id=? AND cred=?`, sealed, a.now().Unix(), k.ID, u.ID, k.sealed)
	return rowsAffected(res, err) == 1
}

type signinView struct {
	ID       string `json:"id"`
	CredID   string `json:"cred_id"` // the credential id (base64url): a passkey also in the two-step list has the same one
	Name     string `json:"name"`
	RPID     string `json:"rp_id"`
	Here     bool   `json:"here"` // made for the name this request reached the server by
	Created  int64  `json:"created_at"`
	LastUsed int64  `json:"last_used_at"`
}

func (a *App) signinList(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	l, err := a.signinKeysOf(u.ID, "")
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	name, _, rpErr := a.rpName(r)
	out := []signinView{}
	for _, k := range l {
		out = append(out, signinView{k.ID, k.CredID, k.Name, k.RPID, k.RPID == name, k.Created, k.LastUsed})
	}
	writeJSON(w, 200, map[string]any{"passkeys": out, "available": rpErr == nil, "max": passkeyMax})
}

// ---- adding one (signed in) ----

// signinAddBegin starts adding a sign-in passkey: the password and, while two-step sign-in is on, a second step, as
// such a passkey skips both at sign-in. The options ask for a discoverable passkey with user verification and PRF.
func (a *App) signinAddBegin(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req proofReq
	if !readJSON(w, r, &req) || !a.checkPassword(w, r, u, s, "signin-passkey", req.CurrentAuth) {
		return
	}
	if u.twoFactor() && !a.secondFactor(w, r, u, s, req) {
		return
	}
	rp, err := a.relyingParty(r)
	if err != nil {
		failNoRP(w)
		return
	}
	// the second steps it is checked against, so that one removed before the passkey is stored ends this (signinAdd)
	steps, err := a.passkeysOf(u.ID, "")
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	var keys []string
	for _, p := range steps {
		keys = append(keys, p.ID)
	}
	all, err := a.signinKeysOf(u.ID, "")
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if len(all) >= passkeyMax {
		fail(w, http.StatusConflict, fmt.Sprintf("an account can have at most %d sign-in passkeys", passkeyMax))
		return
	}
	var exclude []protocol.CredentialDescriptor
	for _, k := range all {
		if id, err := base64.RawURLEncoding.DecodeString(k.CredID); err == nil && k.RPID == rp.Config.RPID {
			exclude = append(exclude, protocol.CredentialDescriptor{Type: protocol.PublicKeyCredentialType, CredentialID: id})
		}
	}
	opts, sd, err := rp.BeginRegistration(waUser{u, nil}, webauthn.WithExclusions(exclude),
		webauthn.WithAuthenticatorSelection(protocol.AuthenticatorSelection{
			ResidentKey: protocol.ResidentKeyRequirementRequired, RequireResidentKey: protocol.ResidentKeyRequired(),
			UserVerification: protocol.VerificationRequired,
		}),
		webauthn.WithExtensions(webauthn.WithExtensionPRFSupport()))
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.waSignin.put(s.IDHash, &waChallenge{sd: *sd, rpID: rp.Config.RPID, userID: u.ID, authHash: u.AuthHash, twoFactorAtBegin: u.twoFactor(),
		totpAtBegin: u.TOTPSecret, keysAtBegin: keys, expires: a.now().Add(waTTL)}, a.now())
	writeJSON(w, 200, map[string]any{"options": opts.Response})
}

type signinCheckReq struct {
	Name       string          `json:"name"`
	Credential json.RawMessage `json:"credential"`
}

// signinAddCheck checks the new passkey (made with user verification) and gives a challenge only it can answer, with
// the PRF salt. Nothing is stored yet: the passkey waits with the challenge for its copy of the master key.
func (a *App) signinAddCheck(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req signinCheckReq
	if !readJSON(w, r, &req) {
		return
	}
	name, ok := passkeyName(req.Name)
	if !ok {
		fail(w, 400, "that name is too long")
		return
	}
	again := func() {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "start adding the passkey again", "code": "passkey_expired"})
	}
	ch := a.waSignin.take(s.IDHash, a.now())
	if ch == nil || ch.pending != nil || ch.userID != u.ID || !ctEqual(ch.authHash, u.AuthHash) {
		again()
		return
	}
	rp, err := a.relyingParty(r)
	if err != nil || rp.Config.RPID != ch.rpID {
		again()
		return
	}
	if !noPRFSecret(req.Credential) {
		fail(w, 400, "invalid request")
		return
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes(req.Credential)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": "this passkey couldn't be added", "code": "passkey_refused"})
		return
	}
	cred, err := rp.CreateCredential(waUser{u, nil}, ch.sd, parsed)
	if err != nil || !cred.Flags.UserVerified {
		writeJSON(w, 400, map[string]string{"error": "this passkey couldn't be added", "code": "passkey_refused"})
		return
	}
	credID := base64.RawURLEncoding.EncodeToString(cred.ID)
	var n int
	if err := a.db.QueryRow(`SELECT COUNT(*) FROM signin_passkeys WHERE cred_id=?`, credID).Scan(&n); err != nil {
		fail(w, 500, "server error")
		return
	}
	if n > 0 {
		fail(w, http.StatusConflict, "this passkey is already added")
		return
	}
	opts, sd, err := rp.BeginLogin(waUser{u, []webauthn.Credential{*cred}}, webauthn.WithUserVerification(protocol.VerificationRequired), prfInputs())
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.waSignin.put(s.IDHash, &waChallenge{sd: *sd, rpID: ch.rpID, userID: u.ID, authHash: u.AuthHash, twoFactorAtBegin: ch.twoFactorAtBegin,
		totpAtBegin: ch.totpAtBegin, keysAtBegin: ch.keysAtBegin, pending: cred, name: name, expires: a.now().Add(waTTL)}, a.now())
	writeJSON(w, 200, map[string]any{"options": opts.Response, "cred_id": credID, "salt_v": prfSaltV})
}

type signinAddReq struct {
	Credential json.RawMessage `json:"credential"`
	Wrapped    string          `json:"wrapped_master_prf"`
	// SecondStep stores the same passkey as a second step of two-step sign-in too, in the same transaction: adding one
	// was begun with the same proof (the password and, while two-step sign-in is on, a second step)
	SecondStep bool `json:"second_step"`
}

// signinAdd stores the new passkey with its wrapped copy of the master key, made by the client from the PRF output of
// this same answer. The server can't check what is inside; the client opens it again before sending it.
func (a *App) signinAdd(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req signinAddReq
	if !readJSON(w, r, &req) {
		return
	}
	wrapped, err := b64.DecodeString(req.Wrapped)
	if err != nil || len(wrapped) != wrappedPRFLen || wrapped[0] != 1 {
		fail(w, 400, "invalid request")
		return
	}
	again := func() {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "start adding the passkey again", "code": "passkey_expired"})
	}
	ch := a.waSignin.take(s.IDHash, a.now())
	if ch == nil || ch.pending == nil || ch.userID != u.ID || !ctEqual(ch.authHash, u.AuthHash) {
		again()
		return
	}
	rp, err := a.relyingParty(r)
	if err != nil || rp.Config.RPID != ch.rpID {
		again()
		return
	}
	if !noPRFSecret(req.Credential) {
		fail(w, 400, "invalid request")
		return
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(req.Credential)
	if err != nil {
		writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
		return
	}
	cred, err := rp.ValidateLogin(waUser{u, []webauthn.Credential{*ch.pending}}, ch.sd, parsed)
	if err != nil || cred.Authenticator.CloneWarning || !cred.Flags.UserVerified || !bytes.Equal(cred.ID, ch.pending.ID) {
		writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
		return
	}
	credID := base64.RawURLEncoding.EncodeToString(cred.ID)
	sealed, err := a.sealPasskey(u.ID, credID, cred)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	// still the password it was begun under, still room, and two-step sign-in as it was when this began: not turned on
	// since it began without a second step (such a passkey would skip one that was never checked), and, begun with one,
	// still with a second step it was checked against (one removed meanwhile, e.g. turned off and on again with a new
	// authenticator, may have been someone else's); decided from what is stored, as for passkeyRegisterFinish
	var count int
	if err := tx.QueryRow(`SELECT (SELECT COUNT(*) FROM signin_passkeys WHERE user_id=users.id)
		FROM users WHERE id=? AND auth_hash=? AND status='active'`, u.ID, u.AuthHash).Scan(&count); err != nil {
		again()
		return
	}
	if same, err := checkedStepsStand(tx, u.ID, ch); err != nil || !same {
		again()
		return
	}
	if count >= passkeyMax {
		fail(w, http.StatusConflict, fmt.Sprintf("an account can have at most %d sign-in passkeys", passkeyMax))
		return
	}
	id := randID()
	now := a.now().Unix()
	if _, err := tx.Exec(`INSERT INTO signin_passkeys(id,user_id,cred_id,rp_id,cred,name,salt_v,wrapped,created_at,last_used_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
		id, u.ID, credID, ch.rpID, sealed, ch.name, prfSaltV, req.Wrapped, now, now); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			fail(w, http.StatusConflict, "this passkey is already added")
			return
		}
		fail(w, 500, "server error")
		return
	}
	var step *addedStep
	if req.SecondStep {
		if step = a.addSecondStepTx(w, tx, u, credID, ch.rpID, sealed, ch.name, now); step == nil {
			return
		}
	}
	if tx.Commit() != nil {
		fail(w, 500, "server error")
		return
	}
	a.audit(u.Email, "added a sign-in passkey", u.Email, "")
	a.factorNotice(u, s, r, noticePasskeyUnlock)
	out := map[string]any{"passkey": signinView{id, credID, ch.name, ch.rpID, true, now, now}}
	if step != nil {
		a.secondStepAdded(u, s, r, step, out, "second_step")
	}
	writeJSON(w, 200, out)
}

// addedStep is a passkey just stored as a second step (addSecondStepTx), with the recovery codes when it turned
// two-step sign-in on.
type addedStep struct {
	view  passkeyView
	codes []string
}

// addSecondStepTx stores a passkey, already checked and sealed, as a second step of two-step sign-in, within tx, with
// the rules of passkeyRegisterFinish: still room, an authenticator setup still open dropped, and the recovery codes
// made when it is the account's first second step. The caller has checked the proof that adding a second step needs
// (the password and, while two-step sign-in is on, a second step) and that two-step sign-in is still as it was then.
// Nil when it answered an error.
func (a *App) addSecondStepTx(w http.ResponseWriter, tx *sql.Tx, u *user, credID, rpID, sealed, name string, now int64) *addedStep {
	var totp string
	var count int
	if err := tx.QueryRow(`SELECT totp_secret, (SELECT COUNT(*) FROM passkeys WHERE user_id=users.id) FROM users WHERE id=?`, u.ID).Scan(&totp, &count); err != nil {
		fail(w, 500, "server error")
		return nil
	}
	if count >= passkeyMax {
		fail(w, http.StatusConflict, fmt.Sprintf("an account can have at most %d passkeys", passkeyMax))
		return nil
	}
	id := randID()
	if _, err := tx.Exec(`INSERT INTO passkeys(id,user_id,cred_id,rp_id,cred,name,created_at,last_used_at) VALUES (?,?,?,?,?,?,?,0)`,
		id, u.ID, credID, rpID, sealed, name, now); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "this passkey is already a second step", "code": "passkey_already_step"})
			return nil
		}
		fail(w, 500, "server error")
		return nil
	}
	if _, err := tx.Exec(`UPDATE users SET totp_pending='' WHERE id=?`, u.ID); err != nil {
		fail(w, 500, "server error")
		return nil
	}
	st := &addedStep{view: passkeyView{id, credID, name, rpID, true, now, 0}}
	if totp == "" && count == 0 {
		st.codes = newRecoveryCodes()
		if a.replaceCodes(tx, u.ID, st.codes) != nil {
			fail(w, 500, "server error")
			return nil
		}
	}
	return st
}

// secondStepAdded tells of a second step stored by addSecondStepTx, once committed: the log, the other devices, and
// the answer (the passkey under key, and the recovery codes when it turned two-step sign-in on).
func (a *App) secondStepAdded(u *user, s *session, r *http.Request, st *addedStep, out map[string]any, key string) {
	if st.codes != nil {
		a.audit(u.Email, "turned on two-step sign-in", u.Email, "passkey")
		out["recovery_codes"] = st.codes
	} else {
		a.audit(u.Email, "added a passkey", u.Email, "")
	}
	a.factorNotice(u, s, r, noticePasskeyAdded)
	out[key] = st.view
}

// signinAsSecondStep stores one of the account's sign-in passkeys as a second step of two-step sign-in too (the same
// passkey, so it is one for both). It needs what adding a second-step passkey needs: the password and, while two-step
// sign-in is on, a second step. The passkey's record is the one stored (sealed the same way, bound to the account and
// the credential id), so no new ceremony is needed; the person holds it already, and with the password and the second
// step they could add a passkey of their own anyway.
func (a *App) signinAsSecondStep(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req proofReq
	if !readJSON(w, r, &req) || !a.checkPassword(w, r, u, s, "passkey-add", req.CurrentAuth) {
		return
	}
	on := u.twoFactor()
	if on && !a.secondFactor(w, r, u, s, req) {
		return
	}
	var credID, rpID, sealed, name string
	if err := a.db.QueryRow(`SELECT cred_id, rp_id, cred, name FROM signin_passkeys WHERE id=? AND user_id=?`, r.PathValue("id"), u.ID).
		Scan(&credID, &rpID, &sealed, &name); err != nil {
		fail(w, 404, "not found")
		return
	}
	if _, err := a.openPasskey(u.ID, credID, sealed); err != nil {
		fail(w, 404, "not found") // not this server's record: never accepted
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	// still the password this was checked under, and two-step sign-in as it was then: turned on meanwhile, this would
	// add a second step that skipped one (decided from what is stored, as stepUpLate)
	var now2FA bool
	if err := tx.QueryRow(`SELECT NOT `+noSecondStep+` FROM users WHERE id=? AND auth_hash=? AND status='active'`, u.ID, u.AuthHash).Scan(&now2FA); err != nil || now2FA != on {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "start again", "code": "passkey_expired"})
		return
	}
	now := a.now().Unix()
	st := a.addSecondStepTx(w, tx, u, credID, rpID, sealed, name, now)
	if st == nil {
		return
	}
	if tx.Commit() != nil {
		fail(w, 500, "server error")
		return
	}
	out := map[string]any{}
	a.secondStepAdded(u, s, r, st, out, "passkey")
	writeJSON(w, 200, out)
}

func (a *App) signinRename(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req renameReq
	if !readJSON(w, r, &req) {
		return
	}
	name, ok := passkeyName(req.Name)
	if !ok {
		fail(w, 400, "that name is too long")
		return
	}
	res, err := a.db.Exec(`UPDATE signin_passkeys SET name=? WHERE id=? AND user_id=?`, name, r.PathValue("id"), u.ID)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// signinDelete removes a sign-in passkey. Taking access away needs no proof. The sessions the passkey started end too
// (except this one), as signed out from another device: they delete what they keep when they come back.
func (a *App) signinDelete(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	id := r.PathValue("id")
	res, err := a.db.Exec(`DELETE FROM signin_passkeys WHERE id=? AND user_id=?`, id, u.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if rowsAffected(res, nil) != 1 {
		fail(w, 404, "not found")
		return
	}
	const started = `user_id=? AND signin_key=? AND id_hash<>?`
	a.remember(started, u.ID, id, s.IDHash)
	if n, _ := a.deleteSessions(started, u.ID, id, s.IDHash); n > 0 {
		a.live.recheck(u.ID)
		a.forgetDevices(w, u.ID, s)
	}
	a.audit(u.Email, "removed a sign-in passkey", u.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- signing in with a passkey alone ----

// unlockLoginBegin gives a challenge any passkey of this name can answer (a discoverable credential: the provider
// shows the ones it has), with user verification and the PRF salt. It answers the same whether or not anyone has
// such a passkey, so it tells nothing about the accounts.
func (a *App) unlockLoginBegin(w http.ResponseWriter, r *http.Request) {
	ip := limiterIP(a.clientIP(r))
	if !a.pkBegin.take(ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	rp, err := a.relyingParty(r)
	if err != nil {
		failNoRP(w)
		return
	}
	opts, sd, err := rp.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired), prfInputs())
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	// at most unlockPerSource open ones per source (a newer one replaces its oldest), and a full store makes room by
	// taking from the source that holds the most, so many sources can't fill it and keep everyone else from signing in
	// with a passkey. An IPv6 source counts by its /48 here: a /64 is cheap, and a /48 holds 65,536 of them.
	tok := randToken()
	if !a.waLogin.putFrom(sha256hex(tok), &waChallenge{sd: *sd, rpID: rp.Config.RPID, source: challengeSource(ip), expires: a.now().Add(waTTL)}, a.now(), unlockPending, unlockPerSource) {
		failBusy(w)
		return
	}
	writeJSON(w, 200, map[string]any{"options": opts.Response, "token": tok, "salt_v": prfSaltV})
}

type unlockLoginReq struct {
	Token      string          `json:"token"`
	Credential json.RawMessage `json:"credential"`
}

// unlockLogin checks the passkey's answer; a right one from a sign-in passkey starts a session and returns the usual
// bundle with that passkey's wrapped copy of the master key and its credential id (the client binds the copy to it).
// Each challenge is answered once.
//
// Wrong answers are counted per source, but the count never turns a right answer away: a passkey's signature can't be
// guessed, so there is nothing to slow down, and everyone behind one shared source address (a proxy, Tailscale Serve)
// would otherwise lose passkey sign-in to whoever sends wrong answers from there. How many answers a source can send
// at all is bounded by the challenges it gets (unlockLoginBegin, pkBegin); over the count, wrong ones are told so.
func (a *App) unlockLogin(w http.ResponseWriter, r *http.Request) {
	var req unlockLoginReq
	if !readJSON(w, r, &req) {
		return
	}
	ip := limiterIP(a.clientIP(r))
	refused := func(code, msg string) {
		if code == "wrong_passkey" && !a.loginIP.take("pk|"+ip) {
			fail(w, 429, "too many attempts, try later")
			return
		}
		writeJSON(w, 401, map[string]string{"error": msg, "code": code})
	}
	ch := a.waLogin.take(sha256hex(req.Token), a.now())
	if ch == nil {
		refused("passkey_expired", "this sign-in expired; try again")
		return
	}
	rp, err := a.relyingParty(r)
	if err != nil || rp.Config.RPID != ch.rpID || !noPRFSecret(req.Credential) {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(req.Credential)
	if err != nil {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	var u *user
	var keys []signinKey
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		x, err := a.userByID(string(userHandle))
		if err != nil || x.Status != "active" {
			return nil, errors.New("no such account")
		}
		l, err := a.signinKeysOf(x.ID, ch.rpID)
		if err != nil {
			return nil, err
		}
		u, keys = x, l
		return waUser{x, signinCreds(l)}, nil
	}
	_, cred, err := rp.ValidatePasskeyLogin(handler, ch.sd, parsed)
	if err != nil || cred == nil || u == nil {
		if a.secondStepOnly(rp, ch, parsed) {
			// a right passkey, but one of two-step sign-in: no session, and the client says to use the password
			writeJSON(w, 403, map[string]string{"error": errNoUnlockMsg, "code": "passkey_no_unlock"})
			return
		}
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	if cred.Authenticator.CloneWarning || !cred.Flags.UserVerified {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	i := slices.IndexFunc(keys, func(k signinKey) bool { return bytes.Equal(k.cred.ID, cred.ID) })
	if i < 0 || !a.recordSigninUse(u, keys[i], cred) {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	// an account that must sign in through single sign-on doesn't sign in with a passkey alone (sso.go)
	if a.ssoRequired(u) {
		failSSORequired(w, a)
		return
	}
	ss, err := a.startSession(w, r, u.ID, u.AuthHash)
	if errors.Is(err, errCredentialsChanged) {
		refused("passkey_expired", "this sign-in expired; try again")
		return
	}
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	// the session remembers the passkey that started it, so removing the passkey ends it (signinDelete); a passkey
	// removed meanwhile starts none
	res, err := a.db.Exec(`UPDATE sessions SET signin_key=? WHERE id_hash=? AND EXISTS (SELECT 1 FROM signin_passkeys WHERE id=? AND user_id=?)`,
		keys[i].ID, ss.IDHash, keys[i].ID, u.ID)
	if rowsAffected(res, err) != 1 {
		a.deleteSessions(`id_hash=?`, ss.IDHash)
		clearCookie(w)
		refused("passkey_expired", "this sign-in expired; try again")
		return
	}
	a.noticeSignIn(u, ss, r)
	out := a.sessionBundle(u, ss)
	out["wrapped_master_prf"] = keys[i].wrapped
	out["prf_salt_v"] = keys[i].saltV
	out["cred_id"] = keys[i].CredID
	writeJSON(w, 200, out)
}

// secondStepOnly says whether a passwordless answer that no sign-in passkey accepted is a right answer from one of
// the account's two-step passkeys, only to say so instead of "not accepted". It records nothing and starts nothing.
func (a *App) secondStepOnly(rp *webauthn.WebAuthn, ch *waChallenge, parsed *protocol.ParsedCredentialAssertionData) bool {
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		x, err := a.userByID(string(userHandle))
		if err != nil || x.Status != "active" {
			return nil, errors.New("no such account")
		}
		l, err := a.passkeysOf(x.ID, ch.rpID)
		if err != nil {
			return nil, err
		}
		return waUser{x, credsOf(l)}, nil
	}
	_, cred, err := rp.ValidatePasskeyLogin(handler, ch.sd, parsed)
	return err == nil && cred != nil && !cred.Authenticator.CloneWarning && cred.Flags.UserVerified
}

// ---- unlocking a signed-in browser again (a new tab, a reload after the key was dropped) ----

// reopenBegin gives a signed-in session a challenge only the account's sign-in passkeys of this name can answer.
func (a *App) reopenBegin(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	rp, err := a.relyingParty(r)
	if err != nil {
		failNoRP(w)
		return
	}
	l, err := a.signinKeysOf(u.ID, rp.Config.RPID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if len(l) == 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "no passkey of this account unlocks here", "code": "no_passkey"})
		return
	}
	opts, sd, err := rp.BeginLogin(waUser{u, signinCreds(l)}, webauthn.WithUserVerification(protocol.VerificationRequired), prfInputs())
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.waOpen.put(s.IDHash, &waChallenge{sd: *sd, rpID: rp.Config.RPID, userID: u.ID, expires: a.now().Add(waTTL)}, a.now())
	writeJSON(w, 200, map[string]any{"options": opts.Response, "salt_v": prfSaltV})
}

type reopenReq struct {
	Credential json.RawMessage `json:"credential"`
}

// reopen checks the answer and returns that passkey's wrapped copy of the master key; the session stays the same.
func (a *App) reopen(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req reopenReq
	if !readJSON(w, r, &req) {
		return
	}
	at, ok := reserve(slot{a.loginAcct, "pk-open|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	ch := a.waOpen.take(s.IDHash, a.now())
	if ch == nil || ch.userID != u.ID {
		at.refund()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "start again", "code": "passkey_expired"})
		return
	}
	notAccepted := func() {
		writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
	}
	rp, err := a.relyingParty(r)
	if err != nil || rp.Config.RPID != ch.rpID || !noPRFSecret(req.Credential) {
		notAccepted()
		return
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(req.Credential)
	if err != nil {
		notAccepted()
		return
	}
	l, err := a.signinKeysOf(u.ID, ch.rpID)
	if err != nil || len(l) == 0 {
		notAccepted()
		return
	}
	cred, err := rp.ValidateLogin(waUser{u, signinCreds(l)}, ch.sd, parsed)
	if err != nil || cred.Authenticator.CloneWarning || !cred.Flags.UserVerified {
		notAccepted()
		return
	}
	i := slices.IndexFunc(l, func(k signinKey) bool { return bytes.Equal(k.cred.ID, cred.ID) })
	if i < 0 || !a.recordSigninUse(u, l[i], cred) {
		notAccepted()
		return
	}
	at.success()
	writeJSON(w, 200, map[string]any{"wrapped_master_prf": l[i].wrapped, "prf_salt_v": l[i].saltV, "cred_id": l[i].CredID})
}
