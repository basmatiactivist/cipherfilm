package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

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
