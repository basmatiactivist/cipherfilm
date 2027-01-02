package main

import (
	"database/sql"
	"errors"
	"net/http"
)

// ---- invites ----

// inviteCreatorOK is the condition (on invites) that an invite's creator may still invite: the server console, or an
// administrator who is still one and active, from a session that is still live (its row there, not past its end and
// not unused for longer than the account allows, as lookupSession judges it). An invite of someone demoted, disabled
// or deleted since stops working, and so does one whose session has ended (the paths that end a session also delete
// its invites; this holds should one of them be missed, or the ended session's row not be swept yet). It takes the
// arguments inviteCreatorArgs gives, after the query's own ones before it.
var inviteCreatorOK = `(invites.created_by='` + consoleActor + `' OR (EXISTS (SELECT 1 FROM users c WHERE c.id=invites.created_by
	AND c.role='admin' AND c.status='active') AND (invites.created_session='' OR EXISTS (SELECT 1 FROM sessions cs
	JOIN users cu ON cu.id=cs.user_id WHERE cs.pub=invites.created_session AND cs.user_id=invites.created_by
	AND cs.expires_at >= ? AND ? - cs.last_seen <= ` + idleLimitSQL("cu.device_idle_days") + `))))`

// inviteCreatorArgs are inviteCreatorOK's arguments: now, for the session's end and for its idle limit.
func (a *App) inviteCreatorArgs() []any {
	now := a.now().Unix()
	return []any{now, now}
}

// dropInvitesOf deletes the open invites an account made from the sessions where selects (a fixed condition on
// invites, values in args): sessions that were just signed out, by the person or by a password change or recovery,
// may have been someone else's, and what they invited must not outlive them.
func (a *App) dropInvitesOf(userID, where string, args ...any) {
	a.db.Exec(`DELETE FROM invites WHERE used_at IS NULL AND created_by=? AND (`+where+`)`, append([]any{userID}, args...)...)
}

func (a *App) validInvite(token string) (id, email string, err error) {
	var exp int64
	var used sql.NullInt64
	err = a.db.QueryRow(`SELECT id,email,expires_at,used_at FROM invites WHERE token_hash=? AND `+inviteCreatorOK, append([]any{sha256hex(token)}, a.inviteCreatorArgs()...)...).Scan(&id, &email, &exp, &used)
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
	if err := tx.QueryRow(`SELECT id,email,expires_at,used_at,quota_bytes FROM invites WHERE token_hash=? AND `+inviteCreatorOK, append([]any{tokHash}, a.inviteCreatorArgs()...)...).Scan(&id, &email, &exp, &used, &invQuota); err != nil || used.Valid || a.now().Unix() > exp {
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
