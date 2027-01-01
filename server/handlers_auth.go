package main

import (
	"crypto/hmac"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func (a *App) routes() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte("ok"))
	})
	m.HandleFunc("GET /api/setup/status", a.setupStatus)
	m.HandleFunc("POST /api/setup", a.setup)
	m.HandleFunc("GET /api/auth/params", a.authParams)
	m.HandleFunc("POST /api/auth/login", a.login)
	m.HandleFunc("POST /api/auth/logout", a.auth(false, a.logout))
	m.HandleFunc("GET /api/me", a.auth(false, a.me))
	m.HandleFunc("POST /api/auth/password", a.auth(false, a.changePassword))
	m.HandleFunc("POST /api/auth/kdf-upgrade", a.auth(false, a.finishRaise))
	m.HandleFunc("DELETE /api/me", a.auth(false, a.deleteMe))
	m.HandleFunc("POST /api/auth/recovery-key", a.auth(false, a.newRecoveryKey))
	m.HandleFunc("GET /api/me/usage", a.auth(false, a.usage))
	m.HandleFunc("POST /api/me/kem-pubkey/challenge", a.auth(false, a.kemPubkeyChallenge))
	m.HandleFunc("PUT /api/me/kem-pubkey", a.auth(false, a.putKEMPubkey))
	m.HandleFunc("POST /api/auth/recover/start", a.recoverStart)
	m.HandleFunc("POST /api/auth/recover/passkey", a.recoverPasskeyBegin)
	m.HandleFunc("POST /api/auth/recover/finish", a.recoverFinish)
	m.HandleFunc("GET /api/invites/{token}", a.inviteInfo)
	m.HandleFunc("POST /api/invites/{token}/accept", a.inviteAccept)
	a.itemRoutes(m)
	a.albumRoutes(m)
	a.indexRoutes(m)
	a.sessionRoutes(m)
	a.storageRoutes(m)
	a.thumbRoutes(m)
	a.eventRoutes(m)
	a.twoFactorRoutes(m)
	a.passkeyRoutes(m)
	a.noticeRoutes(m)
	a.shareKeyRoutes(m)
	a.shareRoutes(m)
	a.linkRoutes(m)
	a.pairRoutes(m)
	a.ssoRoutes(m)
	m.HandleFunc("GET /api/admin/users", a.auth(true, a.adminListUsers))
	m.HandleFunc("DELETE /api/admin/invites/{id}", a.auth(true, a.adminRevokeInvite))
	m.HandleFunc("PATCH /api/admin/settings", a.auth(true, a.adminPatchSettings))
	m.HandleFunc("GET /api/admin/audit", a.auth(true, a.adminAudit))
	m.HandleFunc("GET /api/admin/status", a.auth(true, a.adminStatus))
	m.HandleFunc("GET /api/admin/storage", a.auth(true, a.adminStorage))
	m.HandleFunc("POST /api/admin/invites", a.auth(true, a.adminCreateInvite))
	m.HandleFunc("PATCH /api/admin/users/{id}", a.auth(true, a.adminPatchUser))
	m.HandleFunc("DELETE /api/admin/users/{id}", a.auth(true, a.adminDeleteUser))
	return sameOrigin(m)
}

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
	// the token of a single sign-on round trip for this account (sso.go ssoClaim): the password step that follows it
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

// ---- password change ----

// The password change, the recovery key's rotation and deleting the account take, with two-step sign-in on, a second
// step as well (stepUp): a code (authenticator or recovery) or a passkey's answer to POST /api/me/2fa/passkey.
type changeReq struct {
	CurrentAuth        string    `json:"current_auth"`
	NewAuth            string    `json:"new_auth"`
	NewKDF             kdfParams `json:"new_kdf"`
	NewWrappedMasterPW string    `json:"new_wrapped_master_pw"`
	// a new recovery key made with the change (both or neither): the master key wrapped under it and its verifier.
	// Older clients (2.15.0 and before) send neither: their change keeps the recovery key as it is.
	NewWrappedMasterRec string          `json:"new_wrapped_master_recovery"`
	NewRecoveryVerifier string          `json:"new_recovery_verifier"`
	Code                string          `json:"code"`
	Passkey             json.RawMessage `json:"passkey"`
}

func (a *App) changePassword(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req changeReq
	if !readJSON(w, r, &req) {
		return
	}
	at, ok := reserve(slot{a.loginAcct, "pwchange|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if !a.proofOK(w, r, u, s, at, req.CurrentAuth) {
		return
	}
	newKey := req.NewWrappedMasterRec != "" || req.NewRecoveryVerifier != ""
	if req.NewKDF.validate() != nil || checkLen(req.NewAuth, 32) != nil || checkLen(req.NewWrappedMasterPW, wrappedLen) != nil ||
		(newKey && (checkLen(req.NewWrappedMasterRec, wrappedLen) != nil || checkLen(req.NewRecoveryVerifier, 32) != nil)) {
		fail(w, 400, "invalid request")
		return
	}
	if !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	ah, err := hashSecret(req.NewAuth)
	if err != nil {
		fail(w, 400, "invalid request")
		return
	}
	var rh string
	if newKey {
		if rh, err = hashSecret(req.NewRecoveryVerifier); err != nil {
			fail(w, 400, "invalid request")
			return
		}
	}
	// the other devices learn they were signed out on purpose and delete what they keep (as from Account › Devices)
	others := a.toRevoke(`user_id=? AND id_hash<>?`, u.ID, s.IDHash)
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	// a recovery key made from another session outlasts a password change that brings no new one (an older client,
	// 2.15.0 and before): whoever made it could use it to take the account back
	var keyBy, keyOn string
	if err := tx.QueryRow(`SELECT recovery_made_by, recovery_made_on FROM users WHERE id=?`, u.ID).Scan(&keyBy, &keyOn); err != nil {
		serverError(w, err)
		return
	}
	// only if the password is still the one just checked: when two devices change it at the same moment, the second
	// would otherwise overwrite the first and leave a password that neither person typed last
	// and, if no second step was checked (stepUp), only while two-step sign-in is still off
	checked := u.twoFactor()
	res, err := tx.Exec(`UPDATE users SET kdf=?, auth_hash=?, wrapped_master_pw=?, totp_pending='' WHERE id=? AND auth_hash=? AND status='active'
		AND (? OR `+noSecondStep+`)`, req.NewKDF.json(), ah, req.NewWrappedMasterPW, u.ID, u.AuthHash, checked)
	if err != nil {
		serverError(w, err)
		return
	}
	if rowsAffected(res, err) != 1 {
		if !stepUpLate(w, tx, u.ID, checked) {
			fail(w, 409, "your password was changed on another device; sign in with the new one")
		}
		return
	}
	// the new recovery key, with the password: the old key stops working, and the new one is this device's
	if newKey {
		if _, err := tx.Exec(`UPDATE users SET wrapped_master_recovery=?, recovery_hash=?, recovery_made_by=?, recovery_made_on=? WHERE id=?`,
			req.NewWrappedMasterRec, rh, s.Pub, deviceName(r), u.ID); err != nil {
			serverError(w, err)
			return
		}
	}
	// sign out every other session
	if _, err := tx.Exec(`DELETE FROM sessions WHERE user_id=? AND id_hash<>?`, u.ID, s.IDHash); err != nil {
		serverError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	at.success()
	// the other devices are told why: the password changed here (and, with a new key, the old recovery key stopped working)
	why := revokeReasonPassword
	if newKey {
		why = revokeReasonPasswordKey
	}
	a.revokeLater(others, why)
	a.revokeTickets(u.ID)                              // recoveries opened with the old recovery key, or for the old password, end
	a.dropInvitesOf(u.ID, `created_session<>?`, s.Pub) // the other sessions just ended
	// the pending sign-ins were issued for the old password. The account's code count stays: the session changing the
	// password may be the one guessing codes, and must not get a fresh budget with every change it makes
	a.pending.dropUser(u.ID, a.now())
	a.live.recheck(u.ID) // the other devices' live-update streams end with their sessions
	if nu, err := a.userByID(u.ID); err == nil {
		a.setDevice(w, nu) // the old device cookie is bound to the old password hash
	}
	if newKey {
		// as for a new recovery key on its own (newRecoveryKey): in the activity log, and told to the account's devices
		a.audit(u.Email, "made a new recovery key", u.Email, "")
		a.factorNotice(u, s, r, noticeRecoveryKey)
	}
	// without a new key: so this device, the only one still signed in, is told again (whether or not it saw or
	// dismissed the first notice) where the recovery key that still works was made, and the person can make a new one
	// if that wasn't them
	elsewhere := !newKey && keyBy != "" && keyBy != s.Pub
	if elsewhere {
		a.notify(u.ID, noticeRecoveryKey, keyOn, keyBy)
	}
	// recovery_key_replaced: the new recovery key was stored (an older server leaves it out: it kept the old key)
	writeJSON(w, 200, map[string]bool{"ok": true, "recovery_key_elsewhere": elsewhere, "recovery_key_replaced": newKey})
}

// ---- deleting one's own account ----

type deleteMeReq struct {
	CurrentAuth string          `json:"current_auth"`
	Code        string          `json:"code"`
	Passkey     json.RawMessage `json:"passkey"`
}

// deleteMe deletes the signed-in account permanently, with the same proof as a password change (with two-step sign-in
// on, the second step too): its photos and videos,
// albums, search index, people and every session (the other devices learn they were signed out on purpose and wipe
// what they keep). The last active administrator can't: someone else must be made administrator first.
func (a *App) deleteMe(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req deleteMeReq
	if !readJSON(w, r, &req) {
		return
	}
	at, ok := reserve(slot{a.loginAcct, "delete|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if !a.proofOK(w, r, u, s, at, req.CurrentAuth) {
		return
	}
	// with the admin changes: an admin deleting or demoting the other one at the same moment must not leave none
	a.adminMu.Lock()
	defer a.adminMu.Unlock()
	if cur, err := a.userByID(u.ID); err == nil && lastAdmin(a, cur) {
		at.success()
		fail(w, http.StatusConflict, "you're the only administrator; make someone else an administrator first")
		return
	}
	if !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	ids, err := queryCol[string](tx, `SELECT id FROM items WHERE user_id=?`, u.ID)
	if err != nil {
		serverError(w, err)
		return
	}
	// so the other devices learn they were signed out on purpose (not only that the session ended) and wipe their copy;
	// this one wipes its own when the answer comes
	if _, err := tx.Exec(`INSERT OR IGNORE INTO revoked_sessions(id_hash,at) SELECT id_hash,? FROM sessions WHERE user_id=? AND id_hash<>?`, a.now().Unix(), u.ID, s.IDHash); err != nil {
		serverError(w, err)
		return
	}
	// only with the password just checked (a change or recovery meanwhile wins), never the last active admin, and, if
	// no second step was checked (stepUp), only while two-step sign-in is still off
	checked := u.twoFactor()
	res, err := tx.Exec(`DELETE FROM users WHERE id=? AND auth_hash=? AND `+keepsAdmin+` AND (? OR `+noSecondStep+`)`, u.ID, u.AuthHash, checked)
	if err != nil {
		serverError(w, err)
		return
	}
	if rowsAffected(res, err) != 1 {
		if !stepUpLate(w, tx, u.ID, checked) {
			fail(w, 409, "your password or role changed; sign in again and retry")
		}
		return
	}
	if err := forgetEmail(tx, u.Email); err != nil {
		serverError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	at.success()
	for _, id := range ids {
		a.removeBlobs(id)
	}
	a.revokeTickets(u.ID)
	a.live.recheck(u.ID)
	a.audit(u.Email, "deleted own account", u.Email, strconv.Itoa(len(ids))+" items")
	clearCookie(w)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- recovery key rotation ----

type newRecKeyReq struct {
	CurrentAuth           string          `json:"current_auth"`
	WrappedMasterRecovery string          `json:"wrapped_master_recovery"`
	RecoveryVerifier      string          `json:"recovery_verifier"`
	Code                  string          `json:"code"`
	Passkey               json.RawMessage `json:"passkey"`
}

// newRecoveryKey replaces the account's recovery key: the browser made a new key, wrapped the master key
// under it and sends only the wrap and a verifier. The old recovery key stops working at once.
func (a *App) newRecoveryKey(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req newRecKeyReq
	if !readJSON(w, r, &req) {
		return
	}
	at, ok := reserve(slot{a.loginAcct, "newreckey|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if !a.proofOK(w, r, u, s, at, req.CurrentAuth) {
		return
	}
	if checkLen(req.WrappedMasterRecovery, wrappedLen) != nil || checkLen(req.RecoveryVerifier, 32) != nil {
		fail(w, 400, "invalid request")
		return
	}
	if !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	rh, err := hashSecret(req.RecoveryVerifier)
	if err != nil {
		fail(w, 400, "invalid request")
		return
	}
	// only while the password and the session that authorised this are still current: a recovery, password change or
	// sign-out that ran meanwhile has ended the session, and must not be undone by a request that was already on its way;
	// and, if no second step was checked (stepUp), only while two-step sign-in is still off
	checked := u.twoFactor()
	res, err := a.db.Exec(`UPDATE users SET wrapped_master_recovery=?, recovery_hash=?, recovery_made_by=?, recovery_made_on=?
		WHERE id=? AND auth_hash=? AND status='active' AND EXISTS (SELECT 1 FROM sessions WHERE id_hash=? AND user_id=?) AND (? OR `+noSecondStep+`)`,
		req.WrappedMasterRecovery, rh, s.Pub, deviceName(r), u.ID, u.AuthHash, s.IDHash, u.ID, checked)
	if err != nil {
		serverError(w, err)
		return
	}
	if rowsAffected(res, nil) != 1 {
		if !stepUpLate(w, a.db, u.ID, checked) {
			fail(w, 401, "your session ended, sign in again")
		}
		return
	}
	at.success()
	a.revokeTickets(u.ID)
	// the account's other devices are told, and it is in the activity log: the old key no longer works, and a new one
	// made by someone else would outlast a password change (which then tells the changing device again)
	a.audit(u.Email, "made a new recovery key", u.Email, "")
	a.factorNotice(u, s, r, noticeRecoveryKey)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) usage(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var quota, used int64
	scanned(a.db.QueryRow(`SELECT quota_bytes, used_bytes FROM users WHERE id=?`, u.ID).Scan(&quota, &used)) // usage.go
	writeJSON(w, 200, map[string]any{"used_bytes": used, "quota_bytes": quota, "unlimited": quota == 0})
}

// ---- recovery ----

type recoverStartReq struct {
	Email        string `json:"email"`
	RecoveryAuth string `json:"recovery_auth"`
}

// A ticket is bound to the recovery key it was opened with: if that key is replaced in the meantime (a rotation that
// ran while this one was being checked), the ticket can no longer finish. On an account with two-step sign-in it
// finishes only with a right second step as well (recoverSecondStep); tries, busy and wa (under ticketMu) are for that.
type ticket struct {
	userID  string
	recHash string
	expires time.Time
	tries   int          // wrong second steps; pendingTries of them end the ticket
	busy    bool         // a recover/finish with it is under way
	checked bool         // its second step was right (a retry after a server error needs none again)
	wa      *waChallenge // its passkey challenge (POST /api/auth/recover/passkey), used up by the next check
}

const recoveryGone = "recovery session expired, start again"

func failRecoveryGone(w http.ResponseWriter) {
	writeJSON(w, 403, map[string]string{"error": recoveryGone, "code": "recovery_expired"})
}

// liveTicket is the open ticket of a token hash, nil if there is none or it expired.
func (a *App) liveTicket(key string) *ticket {
	v, ok := a.tickets.Load(key)
	t, _ := v.(*ticket)
	if !ok || t == nil || a.now().After(t.expires) {
		return nil
	}
	return t
}

// recoverSlots are the buckets of the second step a recovery asks for, as large as the sign-in's but apart: someone
// who has only the password and fills the sign-in's with wrong codes must not keep the real person from recovering,
// and someone who has only the recovery key must not keep the person from signing in.
func (a *App) recoverSlots(userID string) []slot {
	return []slot{{a.totpAcct, "recover2fa|" + userID, true}, {a.totpDay, "recover2fa|" + userID, true}}
}

func (a *App) recoverStart(w http.ResponseWriter, r *http.Request) {
	var req recoverStartReq
	if !readJSON(w, r, &req) {
		return
	}
	email, ok := normEmail(req.Email)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	ip := limiterIP(a.clientIP(r))
	u, err := a.userByEmail(email)
	slots := []slot{{a.loginIP, "recover|" + ip, false}, {a.loginAcct, "recover|" + email + "|" + ip, true}}
	known := false
	if err == nil {
		u, known = a.knownDeviceNow(r, u)
	}
	if known {
		// like login: a browser that signed in before is limited per account, not per source
		slots = []slot{{a.loginDev, "recover|" + u.ID, true}}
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
		hash = u.RecoveryHash
	}
	good, busy := verifySecretCtx(r.Context(), !known, hash, req.RecoveryAuth)
	if busy != nil {
		at.refund()
		failBusy(w)
		return
	}
	if !(good && err == nil && u.Status == "active") {
		fail(w, 401, "wrong e-mail or recovery key")
		return
	}
	at.success()
	a.revokeTickets(u.ID) // one live ticket per user; also drops expired ones
	tok := randToken()
	a.tickets.Store(sha256hex(tok), &ticket{userID: u.ID, recHash: u.RecoveryHash, expires: a.now().Add(ticketTTL)})
	// with two-step sign-in, finishing needs the second step too: which ones the account has (only told after the
	// right recovery key), as the password step of a sign-in tells
	writeJSON(w, 200, map[string]any{"ticket": tok, "wrapped_master_recovery": u.WrappedMasterRecovery,
		"two_factor": u.twoFactor(), "totp": u.TOTPSecret != "", "passkey": a.hasPasskeysHere(r, u)})
}

type ticketReq struct {
	Ticket string `json:"ticket"`
}

// recoverPasskeyBegin gives an open ticket a challenge for the account's passkeys, to answer in place of a code at
// recover/finish ("passkey"). A new one replaces the previous.
func (a *App) recoverPasskeyBegin(w http.ResponseWriter, r *http.Request) {
	var req ticketReq
	if !readJSON(w, r, &req) {
		return
	}
	t := a.liveTicket(sha256hex(req.Ticket))
	if t == nil {
		failRecoveryGone(w)
		return
	}
	u, err := a.userByID(t.userID)
	if err != nil || u.Status != "active" {
		failRecoveryGone(w)
		return
	}
	opts, ch, err := a.beginAssertion(r, u)
	if errors.Is(err, errNoRelyingParty) {
		failNoRP(w)
		return
	}
	if err != nil {
		serverError(w, err)
		return
	}
	if opts == nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "this account has no passkey for this address", "code": "no_passkey"})
		return
	}
	a.ticketMu.Lock()
	t.wa = ch
	a.ticketMu.Unlock()
	writeJSON(w, 200, map[string]any{"options": opts})
}

// recoverSecondStep checks the second step a recovery of an account with two-step sign-in needs, before anything is
// changed: a code (authenticator or recovery code, used up) or a passkey's answer to the ticket's challenge (ch).
// Without one, or with a wrong one, the answer says why and release is called (a wrong one is counted: pendingTries
// of them end the ticket). Counted in recoverSlots before it is checked.
func (a *App) recoverSecondStep(w http.ResponseWriter, r *http.Request, u *user, ch *waChallenge, code string, passkey json.RawMessage, release func(counted bool)) bool {
	if strings.TrimSpace(code) == "" && !hasPasskey(passkey) {
		release(false)
		writeJSON(w, 403, map[string]any{"code": stepUpRequired, "totp": u.TOTPSecret != "", "passkey": a.hasPasskeysHere(r, u),
			"error": "this account uses two-step sign-in: enter a code from your authenticator app, a recovery code or use a passkey (update the app if it doesn't ask for one)"})
		return false
	}
	at, ok := reserve(a.recoverSlots(u.ID)...)
	if !ok {
		release(false)
		fail(w, 429, "too many attempts, try later")
		return false
	}
	if hasPasskey(passkey) {
		if !a.usePasskey(r, u, ch, passkey) {
			release(true)
			writeJSON(w, 403, map[string]string{"error": "that passkey wasn't accepted", "code": "wrong_passkey"})
			return false
		}
	} else if !a.useCode(u, code) {
		release(true)
		writeJSON(w, 403, map[string]string{"error": "that code isn't right", "code": "wrong_code"})
		return false
	}
	at.success()
	return true
}

type recoverFinishReq struct {
	Ticket              string    `json:"ticket"`
	NewAuth             string    `json:"new_auth"`
	NewKDF              kdfParams `json:"new_kdf"`
	NewWrappedMasterPW  string    `json:"new_wrapped_master_pw"`
	NewWrappedMasterRec string    `json:"new_wrapped_master_recovery"`
	NewRecoveryVerifier string    `json:"new_recovery_verifier"`
	// the second step, on an account with two-step sign-in: a code (authenticator or recovery code) or a passkey's
	// answer to POST /api/auth/recover/passkey's challenge
	Code    string          `json:"code"`
	Passkey json.RawMessage `json:"passkey"`
}

func (a *App) recoverFinish(w http.ResponseWriter, r *http.Request) {
	var req recoverFinishReq
	if !readJSON(w, r, &req) {
		return
	}
	// a malformed request is refused before the ticket is used up, so it does not cost the person their recovery
	if req.NewKDF.validate() != nil || checkLen(req.NewAuth, 32) != nil || checkLen(req.NewRecoveryVerifier, 32) != nil ||
		checkLen(req.NewWrappedMasterPW, wrappedLen) != nil || checkLen(req.NewWrappedMasterRec, wrappedLen) != nil {
		fail(w, 400, "invalid request")
		return
	}
	key := sha256hex(req.Ticket)
	t := a.liveTicket(key)
	if t == nil {
		failRecoveryGone(w)
		return
	}
	u, err := a.userByID(t.userID)
	if err != nil || u.Status != "active" {
		a.tickets.CompareAndDelete(key, t)
		failRecoveryGone(w)
		return
	}
	// one finish at a time per ticket; the ticket is used up only once the change is stored, so a server error costs
	// neither it nor (checked) the second step that was given for it
	a.ticketMu.Lock()
	if t.busy {
		a.ticketMu.Unlock()
		fail(w, http.StatusConflict, "this recovery is being checked; wait a moment")
		return
	}
	t.busy = true
	ch, checked := t.wa, t.checked
	t.wa = nil // a passkey challenge is answered once, rightly or not
	a.ticketMu.Unlock()
	release := func(counted bool) {
		a.ticketMu.Lock()
		defer a.ticketMu.Unlock()
		t.busy = false
		if counted {
			if t.tries++; t.tries >= pendingTries {
				a.tickets.CompareAndDelete(key, t)
			}
		}
	}
	// the recovery key alone doesn't replace the password and recovery key of an account with two-step sign-in: the
	// second step is asked for as for a password change or a new recovery key from a signed-in device
	if u.twoFactor() && !checked {
		if !a.recoverSecondStep(w, r, u, ch, req.Code, req.Passkey, release) {
			return
		}
		checked = true
		a.ticketMu.Lock()
		t.checked = true
		a.ticketMu.Unlock()
	}
	ah, e1 := hashSecret(req.NewAuth)
	rh, e2 := hashSecret(req.NewRecoveryVerifier)
	if e1 != nil || e2 != nil {
		release(false)
		fail(w, 400, "invalid request")
		return
	}
	if v, ok := a.tickets.Load(key); !ok || v != t { // ended meanwhile (a password change)
		failRecoveryGone(w)
		return
	}
	failServer := func(err error) {
		release(false)
		serverError(w, err)
	}
	// every device learns it was signed out on purpose and deletes what it keeps: the account was taken back
	all := a.toRevoke(`user_id=?`, t.userID)
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		failServer(err)
		return
	}
	defer tx.Rollback()
	// and only if two-step sign-in wasn't turned on meanwhile when no second step was checked
	res, err := tx.Exec(`UPDATE users SET kdf=?, auth_hash=?, wrapped_master_pw=?, wrapped_master_recovery=?, recovery_hash=?, totp_pending='',
		recovery_made_by='', recovery_made_on='' WHERE id=? AND recovery_hash=? AND status='active'
		AND (? OR (totp_secret='' AND NOT EXISTS (SELECT 1 FROM passkeys WHERE user_id=users.id)))`,
		req.NewKDF.json(), ah, req.NewWrappedMasterPW, req.NewWrappedMasterRec, rh, t.userID, t.recHash, checked)
	if err != nil {
		failServer(err)
		return
	}
	if rowsAffected(res, nil) != 1 { // the recovery key changed since the ticket was opened
		a.tickets.CompareAndDelete(key, t)
		failRecoveryGone(w)
		return
	}
	if _, err := tx.Exec(`DELETE FROM sessions WHERE user_id=?`, t.userID); err != nil {
		failServer(err)
		return
	}
	if err := tx.Commit(); err != nil {
		failServer(err)
		return
	}
	a.tickets.CompareAndDelete(key, t) // single use
	a.revokeLater(all, revokeReasonRecovered)
	a.revokeTickets(t.userID)
	a.dropInvitesOf(t.userID, `1`) // every session just ended
	// the pending sign-ins were issued for the old password; the code count stays: the recovery key alone (with no
	// code) must not let anyone wipe it again and again and so guess more codes than the limits allow
	a.pending.dropUser(t.userID, a.now())
	a.live.recheck(t.userID)
	// in the activity log, like a new recovery key: the password and the recovery key were replaced
	a.audit(u.Email, "recovered the account", u.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- invites ----

// inviteCreatorOK is the condition (on invites) that an invite's creator may still invite: the server console, or an
// administrator who is still one and active, from a session that still exists. An invite of someone demoted, disabled
// or deleted since stops working, and so does one whose session has ended (the paths that end a session also delete
// its invites; this holds should one of them be missed).
const inviteCreatorOK = `(invites.created_by='` + consoleActor + `' OR (EXISTS (SELECT 1 FROM users c WHERE c.id=invites.created_by
	AND c.role='admin' AND c.status='active') AND (invites.created_session='' OR EXISTS (SELECT 1 FROM sessions cs
	WHERE cs.pub=invites.created_session AND cs.user_id=invites.created_by))))`

// dropInvitesOf deletes the open invites an account made from the sessions where selects (a fixed condition on
// invites, values in args): sessions that were just signed out, by the person or by a password change or recovery,
// may have been someone else's, and what they invited must not outlive them.
func (a *App) dropInvitesOf(userID, where string, args ...any) {
	a.db.Exec(`DELETE FROM invites WHERE used_at IS NULL AND created_by=? AND (`+where+`)`, append([]any{userID}, args...)...)
}

func (a *App) validInvite(token string) (id, email string, err error) {
	var exp int64
	var used sql.NullInt64
	err = a.db.QueryRow(`SELECT id,email,expires_at,used_at FROM invites WHERE token_hash=? AND `+inviteCreatorOK, sha256hex(token)).Scan(&id, &email, &exp, &used)
	if err != nil || used.Valid || a.now().Unix() > exp {
		return "", "", errors.New("invalid invite")
	}
	return
}

func (a *App) inviteInfo(w http.ResponseWriter, r *http.Request) {
	_, email, err := a.validInvite(r.PathValue("token"))
	if err != nil {
		fail(w, 404, "this invite link is invalid or expired")
		return
	}
	writeJSON(w, 200, map[string]string{"email": email})
}

func (a *App) inviteAccept(w http.ResponseWriter, r *http.Request) {
	var req keyBundle
	if !readJSON(w, r, &req) {
		return
	}
	ip := "invite|" + limiterIP(a.clientIP(r))
	if !a.loginIP.allowed(ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if req.validate() != nil {
		fail(w, 400, "invalid request")
		return
	}
	defQuota := a.defaultQuota() // before the transaction: a nested query would need a second pooled connection
	// Two accepts at once would each start a read transaction and then both try to write: SQLite refuses the second
	// upgrade, which used to surface as a bogus "invalid invite". Accepting one at a time is cheap for a family-sized server.
	a.acceptMu.Lock()
	defer a.acceptMu.Unlock()
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	tokHash := sha256hex(r.PathValue("token"))
	var id, email string
	var exp int64
	var used, invQuota sql.NullInt64
	if err := tx.QueryRow(`SELECT id,email,expires_at,used_at,quota_bytes FROM invites WHERE token_hash=? AND `+inviteCreatorOK, tokHash).Scan(&id, &email, &exp, &used, &invQuota); err != nil || used.Valid || a.now().Unix() > exp {
		a.loginIP.fail(ip)
		fail(w, 404, "this invite link is invalid or expired")
		return
	}
	res, err := tx.Exec(`UPDATE invites SET used_at=? WHERE id=? AND used_at IS NULL`, a.now().Unix(), id)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "this invite link is invalid or expired")
		return
	}
	uid, err := insertUser(r.Context(), tx, email, "user", inviteQuota(invQuota, defQuota), req, a.now())
	if err != nil {
		if isUniqueViolation(err) {
			fail(w, 409, "an account with this e-mail already exists")
			return
		}
		serverError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	ss, err := a.startSession(w, r, uid, "")
	if err != nil {
		serverError(w, err)
		return
	}
	u, _ := a.userByID(uid)
	a.audit(email, "joined", email, "")
	writeJSON(w, 201, a.sessionBundle(u, ss))
}
