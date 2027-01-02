package main

import (
	"encoding/json"
	"net/http"
	"strconv"
)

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
