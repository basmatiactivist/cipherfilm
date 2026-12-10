package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
)

// Passkey unlock: signing in and unlocking with a passkey alone, no password (docs/CRYPTO.md §5).
//
// The passkey provider evaluates the WebAuthn PRF extension (hmac-secret) over a fixed salt; the client turns that
// secret into a wrapping key, KDF(prf, "PRFWRAP1", 1), and keeps a copy of the master key wrapped with it on the
// server, per passkey (wrapped_master_prf). The server never sees the PRF output: it only checks the assertion and,
// for a right one with user verification, starts a session and hands back that passkey's wrapped copy. A passkey with
// user verification counts as both steps of a sign-in. A passkey whose provider has no PRF stays a second step only.
//
// The salt is the same for every passkey (prfSalt), so the sign-in needs no e-mail first: the server can't know which
// passkey will answer, and evalByCredential would need the list of an account's credentials. The PRF output differs
// per credential anyway. prfSaltV is stored with each copy, so the salt can change in a later version.

const prfSaltV = 1

var prfSalt = sha256.Sum256([]byte("cipherfilm prf unlock v1"))

const (
	wrappedPRFLen  = 1 + 24 + 32 + 16 // the version-1 wrap of a 32-byte key
	unlockPending  = 2000             // open passwordless sign-ins kept at once
	errNoUnlockMsg = "that passkey can't unlock this library: sign in with your password"
)

func (a *App) passkeyUnlockRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/auth/passkey/begin", a.unlockLoginBegin)
	m.HandleFunc("POST /api/auth/passkey", a.unlockLogin)
	m.HandleFunc("POST /api/me/passkeys/{id}/unlock/begin", a.auth(false, a.unlockAddBegin))
	m.HandleFunc("PUT /api/me/passkeys/{id}/unlock", a.auth(false, a.unlockAdd))
	m.HandleFunc("DELETE /api/me/passkeys/{id}/unlock", a.auth(false, a.unlockRemove))
	m.HandleFunc("POST /api/me/unlock/passkey/begin", a.auth(false, a.reopenBegin))
	m.HandleFunc("POST /api/me/unlock/passkey", a.auth(false, a.reopen))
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

// ---- adding and removing the unlock of a passkey (signed in) ----

// unlockAddBegin starts letting a passkey unlock the library: the password proof, then a challenge only that passkey
// can answer, with user verification and the PRF salt.
func (a *App) unlockAddBegin(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if a.isDemo(u) {
		fail(w, 403, demoRefused)
		return
	}
	var req proofReq
	if !readJSON(w, r, &req) || !a.checkPassword(w, r, u, s, "passkey-unlock", req.CurrentAuth) {
		return
	}
	rp, err := a.relyingParty(r)
	if err != nil {
		failNoRP(w)
		return
	}
	l, err := a.passkeysOf(u.ID, rp.Config.RPID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	i := slices.IndexFunc(l, func(p passkey) bool { return p.ID == r.PathValue("id") })
	if i < 0 {
		fail(w, 404, "not found")
		return
	}
	opts, sd, err := rp.BeginLogin(waUser{u, credsOf(l[i : i+1])}, webauthn.WithUserVerification(protocol.VerificationRequired), prfInputs())
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.waUnlock.put(s.IDHash, &waChallenge{sd: *sd, rpID: rp.Config.RPID, userID: u.ID, authHash: u.AuthHash, passkeyID: l[i].ID,
		expires: a.now().Add(waTTL)}, a.now())
	writeJSON(w, 200, map[string]any{"options": opts.Response, "cred_id": l[i].CredID, "salt_v": prfSaltV})
}

type unlockAddReq struct {
	Credential json.RawMessage `json:"credential"`
	Wrapped    string          `json:"wrapped_master_prf"`
}

// unlockAdd stores the passkey's wrapped copy of the master key, made by the client from the PRF output of this same
// answer. The server can't check what is inside; the client opens it again before sending it.
func (a *App) unlockAdd(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if a.isDemo(u) {
		fail(w, 403, demoRefused)
		return
	}
	var req unlockAddReq
	if !readJSON(w, r, &req) {
		return
	}
	wrapped, err := b64.DecodeString(req.Wrapped)
	if err != nil || len(wrapped) != wrappedPRFLen || wrapped[0] != 1 {
		fail(w, 400, "invalid request")
		return
	}
	ch := a.waUnlock.take(s.IDHash, a.now())
	if ch == nil || ch.userID != u.ID || ch.passkeyID != r.PathValue("id") || !ctEqual(ch.authHash, u.AuthHash) {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "start again", "code": "passkey_expired"})
		return
	}
	if !noPRFSecret(req.Credential) {
		fail(w, 400, "invalid request")
		return
	}
	if !a.usePasskey(r, u, ch, req.Credential) {
		writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
		return
	}
	// the answer must have come from this passkey (usePasskey accepts any of the account's here; the challenge allowed one)
	res, err := a.db.Exec(`INSERT INTO passkey_unlock(passkey_id,user_id,salt_v,wrapped,created_at)
		SELECT id,user_id,?,?,? FROM passkeys WHERE id=? AND user_id=?
		ON CONFLICT(passkey_id) DO UPDATE SET salt_v=excluded.salt_v, wrapped=excluded.wrapped, created_at=excluded.created_at`,
		prfSaltV, req.Wrapped, a.now().Unix(), ch.passkeyID, u.ID)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.audit(u.Email, "let a passkey unlock the library", u.Email, "")
	a.factorNotice(u, s, r, noticePasskeyUnlock)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// unlockRemove makes a passkey a second step only again. Taking access away needs no proof.
func (a *App) unlockRemove(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if a.isDemo(u) {
		fail(w, 403, demoRefused)
		return
	}
	res, err := a.db.Exec(`DELETE FROM passkey_unlock WHERE passkey_id=? AND user_id=?`, r.PathValue("id"), u.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if rowsAffected(res, nil) == 1 {
		a.audit(u.Email, "stopped a passkey unlocking the library", u.Email, "")
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// unlockSet is which of an account's passkeys can unlock the library.
func (a *App) unlockSet(userID string) map[string]bool {
	out := map[string]bool{}
	rows, err := a.db.Query(`SELECT passkey_id FROM passkey_unlock WHERE user_id=?`, userID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			out[id] = true
		}
	}
	return out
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
	if a.waLogin.live(a.now()) >= unlockPending {
		failBusy(w)
		return
	}
	opts, sd, err := rp.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired), prfInputs())
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	tok := randToken()
	a.waLogin.put(sha256hex(tok), &waChallenge{sd: *sd, rpID: rp.Config.RPID, expires: a.now().Add(waTTL)}, a.now())
	writeJSON(w, 200, map[string]any{"options": opts.Response, "token": tok, "salt_v": prfSaltV})
}

type unlockLoginReq struct {
	Token      string          `json:"token"`
	Credential json.RawMessage `json:"credential"`
}

// unlockLogin checks the passkey's answer; a right one from a passkey that can unlock starts a session and returns the
// usual bundle with that passkey's wrapped copy of the master key and its credential id (the client binds the copy
// to it). Each challenge is answered once.
func (a *App) unlockLogin(w http.ResponseWriter, r *http.Request) {
	var req unlockLoginReq
	if !readJSON(w, r, &req) {
		return
	}
	ip := limiterIP(a.clientIP(r))
	at, ok := reserve(slot{a.loginIP, "pk|" + ip, false})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	refused := func(code, msg string) {
		writeJSON(w, 401, map[string]string{"error": msg, "code": code})
	}
	ch := a.waLogin.take(sha256hex(req.Token), a.now())
	if ch == nil {
		at.refund()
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
	var keys []passkey
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		x, err := a.userByID(string(userHandle))
		if err != nil || x.Status != "active" || a.isDemo(x) {
			return nil, errors.New("no such account")
		}
		l, err := a.passkeysOf(x.ID, ch.rpID)
		if err != nil {
			return nil, err
		}
		u, keys = x, l
		return waUser{x, credsOf(l)}, nil
	}
	_, cred, err := rp.ValidatePasskeyLogin(handler, ch.sd, parsed)
	if err != nil || cred == nil || cred.Authenticator.CloneWarning || !cred.Flags.UserVerified || u == nil {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	i := slices.IndexFunc(keys, func(p passkey) bool { return bytes.Equal(p.cred.ID, cred.ID) })
	if i < 0 {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	var wrapped string
	var saltV int
	if a.db.QueryRow(`SELECT wrapped, salt_v FROM passkey_unlock WHERE passkey_id=? AND user_id=?`, keys[i].ID, u.ID).Scan(&wrapped, &saltV) != nil {
		// a right passkey, but only a second step: no session, and the client says to use the password
		at.refund()
		writeJSON(w, 403, map[string]string{"error": errNoUnlockMsg, "code": "passkey_no_unlock"})
		return
	}
	sealed, err := a.sealPasskey(u.ID, keys[i].CredID, cred)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	// the new counter only if the record is still the one that was checked (as usePasskey)
	res, err := a.db.Exec(`UPDATE passkeys SET cred=?, last_used_at=? WHERE id=? AND user_id=? AND cred=?`, sealed, a.now().Unix(), keys[i].ID, u.ID, keys[i].sealed)
	if rowsAffected(res, err) != 1 {
		refused("wrong_passkey", "that passkey wasn't accepted")
		return
	}
	at.success()
	ss, err := a.startSession(w, r, u.ID, u.AuthHash)
	if errors.Is(err, errCredentialsChanged) {
		refused("passkey_expired", "this sign-in expired; try again")
		return
	}
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.noticeSignIn(u, ss, r)
	out := a.sessionBundle(u, ss)
	out["wrapped_master_prf"] = wrapped
	out["prf_salt_v"] = saltV
	out["cred_id"] = keys[i].CredID
	writeJSON(w, 200, out)
}

// ---- unlocking a signed-in browser again (a new tab, a reload after the key was dropped) ----

// reopenBegin gives a signed-in session a challenge only the account's unlocking passkeys of this name can answer.
func (a *App) reopenBegin(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	rp, err := a.relyingParty(r)
	if err != nil {
		failNoRP(w)
		return
	}
	l, err := a.passkeysOf(u.ID, rp.Config.RPID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	set := a.unlockSet(u.ID)
	l = slices.DeleteFunc(l, func(p passkey) bool { return !set[p.ID] })
	if len(l) == 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "no passkey of this account unlocks here", "code": "no_passkey"})
		return
	}
	opts, sd, err := rp.BeginLogin(waUser{u, credsOf(l)}, webauthn.WithUserVerification(protocol.VerificationRequired), prfInputs())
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
	if ch == nil {
		at.refund()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "start again", "code": "passkey_expired"})
		return
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(req.Credential)
	if err != nil || !noPRFSecret(req.Credential) || !a.usePasskey(r, u, ch, req.Credential) {
		writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
		return
	}
	credID := b64.EncodeToString(parsed.RawID)
	var wrapped string
	var saltV int
	if a.db.QueryRow(`SELECT k.wrapped, k.salt_v FROM passkey_unlock k JOIN passkeys p ON p.id=k.passkey_id WHERE p.cred_id=? AND p.user_id=?`,
		credID, u.ID).Scan(&wrapped, &saltV) != nil {
		writeJSON(w, 403, map[string]string{"error": errNoUnlockMsg, "code": "passkey_no_unlock"})
		return
	}
	at.success()
	writeJSON(w, 200, map[string]any{"wrapped_master_prf": wrapped, "prf_salt_v": saltV, "cred_id": credID})
}
