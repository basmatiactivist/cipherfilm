package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"sync"
	"time"
)

// ---- raising the password hash's strength at sign-in ----
//
// An account whose Argon2id settings are below what new accounts get (the clients' default) has them raised at its next
// sign-in with the password. The client fetched the settings (GET /api/auth/params); when they are weaker, it derives a
// second proof from the same password with the default settings and sends it, with those settings, in the sign-in
// itself (new_kdf, new_auth on POST /api/auth/login). So the raise is authorised by exactly what the sign-in is: the
// right password and, with two-step sign-in on, the second step (it waits with the pending sign-in and goes on only
// when POST /api/auth/login/2fa accepts the code or passkey). The password step alone, or a session alone, raises
// nothing; nor does a sign-in where the identity provider's sign-in counted as the second step (SSO_SECOND_STEP) of
// an account with two-step sign-in on, since it gave no step of the account's own.
//
// The master key's new wrap can only be made once the client has the master key, which the sign-in's answer brings: so
// the sign-in leaves the raise open for the session it starts (kdf_upgrade: true in its answer), and the client
// finishes it right away with POST /api/auth/kdf-upgrade, sending the wrap and the new proof again. The server stores
// it only for that session, once, within raiseTTL, with the same new proof the sign-in sent (a stolen session cookie
// alone can't finish it, nor choose another password), and only while the account still has the password and settings
// the sign-in was checked against (a password change or recovery meanwhile wins). The master key stays the same; only
// its wrap under the password changes, the recovery wrap is untouched.
//
// The account's other devices get no notice of its own: the sign-in that brought it is shown to them already ("New
// sign-in"), the password stays the same for the person, and a notice of a new kind would be dropped by the apps of
// 2.15.0 and before, which keep only kinds they know.
//
// The server cannot check that the new proof comes from the same password: someone with the full sign-in proof could
// set a different one this way. That grants nothing new: the same proof is all a password change takes
// (POST /api/auth/password). The raise is in the activity log.

const (
	raiseTTL = 5 * time.Minute
	raiseMax = 10000 // open raises on the server at once
	// the settings new accounts get (web/src/crypto/kdf.ts DEFAULT_KDF; 128 MiB since 2.18, 64 MiB before): a raise
	// goes to these and no further, so it can't be used to set settings so costly that a phone with little memory can
	// no longer sign in. Unknown addresses are answered with them too (fakeParams).
	defaultOps, defaultMem = 3, 128 << 20
)

// kdfRaise is a raise the sign-in authorised: the account's proof hash and settings it was checked against, the new
// settings (as stored) and the SHA-256 of the new proof (the Argon2 hash is made when it is finished).
type kdfRaise struct {
	userID, authHash, kdf string
	newKDF                string
	authSum               [32]byte
	expires               time.Time
	// the sign-in checked a second step (two-step sign-in was on): without one, the raise is finished only while
	// two-step sign-in is still off, as a password change is (changePassword)
	checked bool
}

type raiseStore struct {
	mu sync.Mutex
	m  map[string]*kdfRaise // session id hash ->
}

func newRaiseStore() *raiseStore { return &raiseStore{m: map[string]*kdfRaise{}} }

// put leaves a raise open for a session; false when the server holds too many already (then the next sign-in tries).
func (p *raiseStore) put(sessionHash string, x *kdfRaise, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, o := range p.m {
		if now.After(o.expires) {
			delete(p.m, k)
		}
	}
	if len(p.m) >= raiseMax {
		return false
	}
	x.expires = now.Add(raiseTTL)
	p.m[sessionHash] = x
	return true
}

// take hands out a session's open raise once, rightly finished or not.
func (p *raiseStore) take(sessionHash string, now time.Time) *kdfRaise {
	p.mu.Lock()
	defer p.mu.Unlock()
	x := p.m[sessionHash]
	delete(p.m, sessionHash)
	if x == nil || now.After(x.expires) {
		return nil
	}
	return x
}

// raisedTo is what settings a raise of cur may set: the default where cur is weaker, cur's own where it is stronger.
// ok is false when cur isn't below the default (nothing to raise).
func raisedTo(cur kdfParams) (ops, mem uint32, ok bool) {
	if cur.Ops >= defaultOps && cur.Mem >= defaultMem {
		return 0, 0, false
	}
	return max(cur.Ops, defaultOps), max(cur.Mem, defaultMem), true
}

// raiseFor checks a raise sent with a sign-in of u whose password was just found right. nil when none was sent, or
// when it is not one to leave open (malformed, the account not below the default, or other settings than exactly
// raisedTo's, with a salt of its own): the sign-in goes on as without it, and its answer has no kdf_upgrade.
func raiseFor(u *user, newKDF *kdfParams, newAuth string) *kdfRaise {
	if newKDF == nil {
		return nil
	}
	var cur kdfParams
	if json.Unmarshal([]byte(u.KDF), &cur) != nil {
		return nil
	}
	ops, mem, ok := raisedTo(cur)
	if !ok || newKDF.validate() != nil || newKDF.Ops != ops || newKDF.Mem != mem || checkLen(newAuth, 32) != nil {
		return nil
	}
	b, _ := b64.DecodeString(newAuth)
	return &kdfRaise{userID: u.ID, authHash: u.AuthHash, kdf: u.KDF, newKDF: newKDF.json(), authSum: sha256.Sum256(b), checked: u.twoFactor()}
}

// openRaise leaves the raise a sign-in brought open for the session it started, and says so in the sign-in's answer.
func (a *App) openRaise(bundle map[string]any, up *kdfRaise, s *session) map[string]any {
	if up != nil && a.raises.put(s.IDHash, up, a.now()) {
		bundle["kdf_upgrade"] = true
	}
	return bundle
}

type raiseReq struct {
	NewAuth            string `json:"new_auth"`
	NewWrappedMasterPW string `json:"new_wrapped_master_pw"`
}

// finishRaise stores the raise the session's sign-in left open: the new proof must be the one the sign-in sent.
func (a *App) finishRaise(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req raiseReq
	if !readJSON(w, r, &req) {
		return
	}
	up := a.raises.take(s.IDHash, a.now())
	if up == nil || up.userID != u.ID {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "nothing to raise", "code": "no_kdf_upgrade"})
		return
	}
	nb, err := b64.DecodeString(req.NewAuth)
	sum := sha256.Sum256(nb)
	if err != nil || subtle.ConstantTimeCompare(sum[:], up.authSum[:]) != 1 || checkLen(req.NewWrappedMasterPW, wrappedLen) != nil {
		fail(w, 400, "invalid request")
		return
	}
	ah, err := hashSecret(req.NewAuth)
	if err != nil {
		fail(w, 400, "invalid request")
		return
	}
	// and, if the sign-in checked no second step, only while two-step sign-in is still off
	res, err := a.db.Exec(`UPDATE users SET kdf=?, auth_hash=?, wrapped_master_pw=? WHERE id=? AND auth_hash=? AND kdf=? AND status='active'
		AND EXISTS (SELECT 1 FROM sessions WHERE id_hash=? AND user_id=?) AND (? OR `+noSecondStep+`)`,
		up.newKDF, ah, req.NewWrappedMasterPW, u.ID, up.authHash, up.kdf, s.IDHash, u.ID, up.checked)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if rowsAffected(res, nil) != 1 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "your password changed meanwhile", "code": "no_kdf_upgrade"})
		return
	}
	a.audit(u.Email, "strengthened the password hash", u.Email, "")
	if nu, err := a.userByID(u.ID); err == nil {
		a.setDevice(w, nu) // the device cookie is bound to the password hash
	}
	writeJSON(w, 200, map[string]any{"ok": true, "kdf": json.RawMessage(up.newKDF), "wrapped_master_pw": req.NewWrappedMasterPW})
}
