package main

import (
	"fmt"
	"net/http"
	"strconv"
	"time"
)

// Notices: what the person's devices show once, as a banner, because it may not have been them. A new sign-in (shown
// on the devices that were signed in before it, never on the new one itself), two-step sign-in turned off by an
// administrator (shown on every device, also ones that sign in afterwards: the person who lost their phone signs in
// anew), and, on an account with two-step sign-in, a password step that wasn't followed by a right code (shown on
// every device once it can no longer finish), and the person's own changes to two-step sign-in (an authenticator app or
// a passkey added or removed, new recovery codes, two-step sign-in turned off; shown on the other devices that were
// signed in at the time). They arrive through the live-update stream ("notices") and GET /api/me/notices. Dismissing one, on any
// device that is shown it, dismisses it for the account; a change to two-step sign-in or a new recovery key only for
// the device that dismisses it (notice_dismissals): whoever made the change with a stolen password may hold another
// session that is shown it too, and must not take it down on the person's devices. Only what the session list already
// shows is stored: the device's own label and the time; never an IP address or a place.
//
// Who is shown, and so may dismiss, a notice (shownTo): never the session it is about, and a sign-in only the sessions
// from before it. "Before" is the order of the sign-in notices themselves (ids), not the second a session started:
// two sign-ins in the same second would otherwise each be shown, and could take down, the other's. So someone who
// signs in with a stolen password can't dismiss the notice about that sign-in, from that session or any later one;
// what the real person's devices show of it goes only when one of them dismisses it (or after noticesKept newer ones
// or noticesAge). Limits: a session can dismiss the notices about every later sign-in, also later ones of the same
// person (it can't tell them apart), and an administrator's reset is shown to, and dismissable by, every session.

const (
	noticeSignIn         = "sign_in"
	noticeTwoFactorReset = "2fa_reset"
	// the password of an account with two-step sign-in was used, and no right code followed (passwordUsedNotice)
	noticePasswordUsed = "password_used"
	// the person changed their own two-step sign-in (factorNotice): shown on the account's other devices that were
	// signed in at the time, so a change made with a stolen session and password doesn't go unseen
	noticeTOTPAdded      = "totp_added"
	noticeTOTPRemoved    = "totp_removed"
	noticePasskeyAdded   = "passkey_added"
	noticePasskeyRemoved = "passkey_removed"
	noticePasskeyUnlock  = "passkey_unlock" // a passkey may now sign in and unlock the library on its own
	noticeRecoveryCodes  = "recovery_codes"
	noticeTwoFactorOff   = "2fa_off"
	noticesKept          = 50 // per account and group (security notices; sharing notices, shareKinds)
	noticesListed        = 20 // per group in one answer of GET /api/me/notices
	actorNoticesPerHour  = 10 // sharing notices one other account causes an account, per hour
	noticesAge           = 90 * 24 * time.Hour
	passwordUsedEvery    = time.Hour // at most one such notice an hour per account

	// the person made a new recovery key: shown like the changes to two-step sign-in (a recovery key planted with a
	// stolen session and password would outlast a password change)
	noticeRecoveryKey = "recovery_key"

	// sharing (docs/SHARING.md §6.3), with the other person's e-mail as actor; shown on every device of the person and
	// dismissed for the account
	noticeShareInvited = "share_invited" // to the invitee
	noticeShareJoined  = "share_joined"  // to the owner
	noticeShareLeft    = "share_left"    // to the owner
	noticeShareRemoved = "share_removed" // to the removed member
	// a new comment in a shared album (comments.go): no actor, never a name; one until it is dismissed
	noticeShareComment = "share_comment"
	// to the invitee of a partner share (someone shares their whole library, §19); older apps drop it, as they can't
	// open such a share either
	noticePartnerInvited = "partner_invited"
)

// the kinds a notice can have (checked here; the table has no CHECK, so a new kind needs no table rebuild)
var noticeKinds = map[string]bool{noticeSignIn: true, noticeTwoFactorReset: true, noticePasswordUsed: true,
	noticeTOTPAdded: true, noticeTOTPRemoved: true, noticePasskeyAdded: true, noticePasskeyRemoved: true, noticePasskeyUnlock: true,
	noticeRecoveryCodes: true, noticeTwoFactorOff: true, noticeRecoveryKey: true,
	noticeShareInvited: true, noticeShareJoined: true, noticeShareLeft: true, noticeShareRemoved: true, noticeShareComment: true,
	noticePartnerInvited: true}

// shareKinds are the sharing notices (SQL list). They name another account (actor) and come from what that account
// does, so they are kept, pruned and listed apart from the others: however many another account causes, they never
// push out or hide a sign-in, password-used or two-step notice (noticesKept and noticesListed per group).
const shareKinds = `'share_invited','share_joined','share_left','share_removed','share_comment','partner_invited'`

// isShareKind: kind is one of shareKinds.
func isShareKind(kind string) bool {
	return kind == noticeShareInvited || kind == noticeShareJoined || kind == noticeShareLeft || kind == noticeShareRemoved ||
		kind == noticeShareComment || kind == noticePartnerInvited
}

// factorKinds are the notices about the person's own changes to two-step sign-in and the recovery key (SQL list for
// shownTo).
const factorKinds = `'totp_added','totp_removed','passkey_added','passkey_removed','passkey_unlock','recovery_codes','2fa_off','recovery_key'`

func (a *App) noticeRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/me/notices", a.auth(false, a.listNotices))
	m.HandleFunc("POST /api/me/notices/{id}/dismiss", a.auth(false, a.dismissNotice))
}

// notify stores a notice for the account and tells its devices. pub is the session it is about (not shown there).
func (a *App) notify(userID, kind, device, pub string) {
	a.addNotice(userID, kind, device, pub)
	a.changed(userID, tNotices)
}

// notifyActor stores a sharing notice naming the other person (actor, their e-mail) and tells the account's devices.
func (a *App) notifyActor(userID, kind, actor string) {
	if a.blockedActor(userID, actor) { // the person blocked the actor: not told (safety.go)
		return
	}
	if a.addNoticeBy(userID, kind, "", "", actor) != 0 {
		a.changed(userID, tNotices)
	}
}

// addNotice stores a notice and prunes the account's old ones; it returns the new notice's id (0 if none was stored).
func (a *App) addNotice(userID, kind, device, pub string) int64 {
	return a.addNoticeBy(userID, kind, device, pub, "")
}

func (a *App) addNoticeBy(userID, kind, device, pub, actor string) int64 {
	if !noticeKinds[kind] {
		return 0
	}
	now := a.now()
	group := `kind NOT IN (` + shareKinds + `)`
	if isShareKind(kind) {
		group = `kind IN (` + shareKinds + `)`
	}
	// a comment notice names no one (actor "") and comes once until dismissed (notifyComment): not limited per actor
	if isShareKind(kind) && kind != noticeShareComment {
		// one other account causes at most actorNoticesPerHour an hour (inviting, removing, inviting again): the
		// sharing itself still happens, the person just isn't told again and again
		var n int
		if a.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND actor=? AND `+group+` AND at>=?`,
			userID, actor, now.Add(-time.Hour).Unix()).Scan(&n) != nil || n >= actorNoticesPerHour {
			return 0
		}
	}
	res, err := a.db.Exec(`INSERT INTO notices(user_id,kind,device,session_pub,at,actor) VALUES (?,?,?,?,?,?)`, userID, kind, device, pub, now.Unix(), actor)
	if err != nil {
		return 0
	}
	id, _ := res.LastInsertId()
	// per account the newest noticesKept of the new notice's group (ids are shared by all accounts), dismissed ones
	// first to go: they are never shown again. The other group is untouched, so sharing notices never prune a
	// security notice.
	a.db.Exec(`DELETE FROM notices WHERE user_id=? AND `+group+` AND (at < ? OR id NOT IN
		(SELECT id FROM notices WHERE user_id=? AND `+group+` ORDER BY dismissed, id DESC LIMIT ?))`,
		userID, now.Add(-noticesAge).Unix(), userID, noticesKept)
	return id
}

// pruneNotices deletes every account's notices older than noticesAge. addNotice prunes only the account that gets a
// new one, so an account that gets none would otherwise keep its old ones for ever; the janitor runs this hourly.
func (a *App) pruneNotices() {
	a.db.Exec(`DELETE FROM notices WHERE at < ?`, a.now().Add(-noticesAge).Unix())
}

// passwordUsedNotice is called when the password step of an account with two-step sign-in succeeded. The notice is
// stored at once and shown pendingTTL later, once that pending sign-in can no longer finish; a right code deletes it
// again (dropPasswordUsed, only when that is certain: pendingStore.done). Within passwordUsedEvery of one, the same
// notice is used again, unchanged: it is shown pendingTTL after the first unfinished password step, however often the
// step is repeated meanwhile (moving it on with every step let someone with the password keep it hidden for ever). It
// returns the notice's id for the pending sign-in, and made: whether it was made now rather than used again.
func (a *App) passwordUsedNotice(u *user) (id int64, made bool) {
	now := a.now()
	if a.db.QueryRow(`SELECT id FROM notices WHERE user_id=? AND kind=? AND at>=? ORDER BY id DESC LIMIT 1`,
		u.ID, noticePasswordUsed, now.Add(-passwordUsedEvery).Unix()).Scan(&id) == nil {
		return id, false
	}
	if id = a.addNotice(u.ID, noticePasswordUsed, "", ""); id == 0 {
		return 0, false
	}
	// the devices hear of it when it is shown; after a restart meanwhile, at their next start
	time.AfterFunc(pendingTTL+2*time.Second, func() {
		var n int
		if a.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE id=?`, id).Scan(&n) == nil && n == 1 {
			a.changed(u.ID, tNotices)
		}
	})
	return id, true
}

// dropPasswordUsed deletes the notice of a pending sign-in that finished, once pendingStore.done found that no
// unfinished one needs it, and only while it is not shown yet.
func (a *App) dropPasswordUsed(id int64) {
	a.db.Exec(`DELETE FROM notices WHERE id=? AND kind=? AND at>?`, id, noticePasswordUsed, a.now().Add(-pendingTTL).Unix())
}

// noticeSignIn tells the account's other devices about a new sign-in.
func (a *App) noticeSignIn(u *user, s *session, r *http.Request) {
	a.notify(u.ID, noticeSignIn, deviceName(r), s.Pub)
}

// factorNotice tells the account's other devices that two-step sign-in was changed from session s (named as in the
// device list). Not on s itself, and not on devices that sign in afterwards: it is news to those signed in already.
// Two-step sign-in back on (an authenticator app or a passkey added) also takes down an administrator's reset notice:
// what it asked for is done.
func (a *App) factorNotice(u *user, s *session, r *http.Request, kind string) {
	if kind == noticeTOTPAdded || kind == noticePasskeyAdded {
		a.db.Exec(`UPDATE notices SET dismissed=1 WHERE user_id=? AND kind=? AND dismissed=0`, u.ID, noticeTwoFactorReset)
	}
	a.notify(u.ID, kind, deviceName(r), s.Pub)
}

// shownTo is the condition for the notices the session s is shown, with its arguments (after the notice's user_id).
// An unfinished password step (password_used) is shown to every session once its pending sign-in can't finish.
func (a *App) shownTo(u *user, s *session) (string, []any) {
	return `dismissed=0 AND session_pub<>? AND (kind<>'sign_in' OR (at>=? AND id > COALESCE((SELECT MAX(o.id) FROM notices o
		WHERE o.user_id=? AND o.kind='sign_in' AND o.session_pub=? AND o.session_pub<>''), 0)))
		AND (kind<>'password_used' OR at<=?) AND (kind NOT IN (` + factorKinds + `) OR (at>=? AND NOT EXISTS (SELECT 1 FROM
		notice_dismissals d WHERE d.notice_id=notices.id AND d.session_pub=?))) AND at>=?`,
		[]any{s.Pub, s.Created, u.ID, s.Pub, a.now().Add(-pendingTTL).Unix(), s.Created, s.Pub,
			a.now().Add(-noticesAge).Unix()} // none older than noticesAge, even before the janitor has pruned it
}

func (a *App) listNotices(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	out := []map[string]any{}
	// a sign-in is news only to devices that were signed in before it; an admin's reset to every device
	cond, args := a.shownTo(u, s)
	// the newest noticesListed of each group: sharing notices never hide a security notice from the list
	sel := `SELECT * FROM (SELECT id,kind,device,at,actor FROM notices WHERE user_id=? AND kind %s (` + shareKinds + `) AND ` +
		cond + ` ORDER BY id DESC LIMIT ` + strconv.Itoa(noticesListed) + `)`
	q := append([]any{u.ID}, args...)
	rows, err := a.db.Query(fmt.Sprintf(sel, "NOT IN")+` UNION ALL `+fmt.Sprintf(sel, "IN")+` ORDER BY id DESC`,
		append(q, q...)...)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id, at int64
		var kind, device, actor string
		if rows.Scan(&id, &kind, &device, &at, &actor) == nil {
			n := map[string]any{"id": id, "kind": kind, "device": device, "at": at}
			if actor != "" { // only sharing notices have one; the others are as before
				n["actor"] = actor
			}
			out = append(out, n)
		}
	}
	writeJSON(w, 200, map[string]any{"notices": out})
}

func (a *App) dismissNotice(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	// only one this session is shown (shownTo); a change to two-step sign-in or the recovery key only here
	cond, args := a.shownTo(u, s)
	q := append([]any{id, u.ID}, args...)
	res, err := a.db.Exec(`INSERT OR IGNORE INTO notice_dismissals(notice_id,session_pub) SELECT id,? FROM notices
		WHERE id=? AND user_id=? AND kind IN (`+factorKinds+`) AND `+cond, append([]any{s.Pub}, q...)...)
	if rowsAffected(res, err) != 1 {
		res, err = a.db.Exec(`UPDATE notices SET dismissed=1 WHERE id=? AND user_id=? AND kind NOT IN (`+factorKinds+`) AND `+cond, q...)
	}
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.changed(u.ID, tNotices) // the other devices take a dismissed one down too
	writeJSON(w, 200, map[string]bool{"ok": true})
}
