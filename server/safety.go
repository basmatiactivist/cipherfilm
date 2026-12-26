package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Safety around sharing (docs/SHARING.md §17): blocking a person, reporting a person or an album to this server's
// administrators, and the sharing rules each account accepts once before it shares. The server can't see what is
// shared (end to end encrypted), so a report carries only who reported whom, about which share, a reason category and
// a short text the reporter wrote: never a photo, a name or a key. The administrators of this server read the reports
// and can turn sharing off for an account (the existing per-account switch, sharekeys.go).
//
// Blocking never tells the blocked person. An invitation they send afterwards is stored and answered as any other
// (so it looks sent), but the person who blocked them isn't told and doesn't see it; one that was open when they were
// blocked is declined, as the person could have declined it themselves. Their sharing notices to the blocker are
// dropped. A block takes no one out of an album: each person in an album decides for themselves (leave, or the owner
// removes them).

const (
	// sharingRulesVersion: the rules every account accepts before it shares, invites, accepts or makes a link. A new
	// version asks everyone again.
	sharingRulesVersion = 1
	maxBlocks           = 1000 // per account
	reportsPerDay       = 10   // reports one account sends per day
	maxOpenReports      = 100  // open reports from one account
	maxReportText       = 500  // characters
	reportsKeptHandled  = 180 * 24 * time.Hour
	adminReportsListed  = 500
)

// reportReasons are the categories a report can have (the clients show them in this order).
var reportReasons = map[string]bool{"child_safety": true, "illegal": true, "harassment": true, "spam": true, "other": true}

const safetySchema = `
CREATE TABLE IF NOT EXISTS blocks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS blocks_blocked ON blocks(blocked_id);
-- reports outlive the accounts they name (no ON DELETE CASCADE): a report about someone who then deletes their
-- account stays for the administrators, with the e-mail it was sent about.
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL,
  reported_id TEXT NOT NULL,
  reporter_email TEXT NOT NULL DEFAULT '',
  reported_email TEXT NOT NULL DEFAULT '',
  share_id TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','dismissed','sharing_off')),
  handled_by TEXT NOT NULL DEFAULT '',
  handled_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reports_reporter ON reports(reporter_id, state);
CREATE INDEX IF NOT EXISTS reports_at ON reports(state, at);
`

// migrateSafety adds the blocks and reports tables and the accepted rules on the account; every step can run again.
// Run from migrateSharing.
func migrateSafety(db *sql.DB) error {
	ucols, err := tableCols(db, "users")
	if err != nil {
		return err
	}
	// users.sharing_rules: the version of the sharing rules the account accepted (0: none), and when
	for _, col := range []string{"sharing_rules", "sharing_rules_at"} {
		if !ucols[col] {
			if _, err := db.Exec(`ALTER TABLE users ADD COLUMN ` + col + ` INTEGER NOT NULL DEFAULT 0`); err != nil {
				return err
			}
		}
	}
	_, err = db.Exec(safetySchema)
	return err
}

func (a *App) safetyRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/me/sharing", a.auth(false, a.mySharing))
	m.HandleFunc("POST /api/me/sharing/rules", a.auth(false, a.acceptRules))
	m.HandleFunc("POST /api/me/blocks", a.auth(false, a.block))
	m.HandleFunc("DELETE /api/me/blocks/{uid}", a.auth(false, a.unblock))
	m.HandleFunc("POST /api/reports", a.auth(false, a.report))
	m.HandleFunc("GET /api/admin/reports", a.auth(true, a.adminReports))
	m.HandleFunc("POST /api/admin/reports/{id}", a.auth(true, a.adminHandleReport))
}

// ---- the sharing rules ----

// rulesAccepted: the account accepted the current sharing rules.
func (a *App) rulesAccepted(q queryRower, userID string) bool {
	var v int
	return q.QueryRow(`SELECT sharing_rules FROM users WHERE id=?`, userID).Scan(&v) == nil && v >= sharingRulesVersion
}

// needRules answers a request that the sharing rules have to be accepted for first (403 sharing_rules): the apps then
// show the rules and try again. False when they are accepted.
func (a *App) needRules(w http.ResponseWriter, q queryRower, userID string) bool {
	if a.rulesAccepted(q, userID) {
		return false
	}
	writeJSON(w, 403, map[string]any{"error": "accept the sharing rules first", "code": "sharing_rules", "rules_version": sharingRulesVersion})
	return true
}

// mySharing: the account's standing with the sharing rules, and the people it blocked (Account › Sharing).
func (a *App) mySharing(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var ver, at int64
	a.db.QueryRow(`SELECT sharing_rules, sharing_rules_at FROM users WHERE id=?`, u.ID).Scan(&ver, &at)
	blocked := []map[string]any{}
	rows, err := a.db.Query(`SELECT b.blocked_id, u.email, b.at FROM blocks b JOIN users u ON u.id=b.blocked_id WHERE b.user_id=? ORDER BY u.email`, u.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id, email string
		var bat int64
		if rows.Scan(&id, &email, &bat) == nil {
			blocked = append(blocked, map[string]any{"user_id": id, "email": email, "at": bat})
		}
	}
	writeJSON(w, 200, map[string]any{
		"rules_version": sharingRulesVersion, "rules_accepted": ver, "rules_accepted_at": at, "rules_ok": ver >= sharingRulesVersion,
		"blocked": blocked,
	})
}

// acceptRules stores that the account accepted the rules of this version (the one the app showed).
func (a *App) acceptRules(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Version int `json:"version"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.Version != sharingRulesVersion {
		writeJSON(w, 409, map[string]any{"error": "the sharing rules changed; read them again", "code": "rules_version", "rules_version": sharingRulesVersion})
		return
	}
	if _, err := a.db.Exec(`UPDATE users SET sharing_rules=?, sharing_rules_at=? WHERE id=?`, req.Version, a.now().Unix(), u.ID); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.changed(u.ID, tShares)
	noContent(w)
}

// ---- blocking ----

// related: the other account did something toward this one in a share: it owns a share this account is in (an
// invitation counts: it was sent), or it joined a share this account owns or is in. Someone this account only
// invited, who never joined, is not related: a block or a report names only people who acted (audit of 2.16).
func related(q queryRower, me, other string) bool {
	var n int
	q.QueryRow(`SELECT COUNT(*) FROM shares s WHERE
		(s.owner_id=? AND EXISTS (SELECT 1 FROM share_members WHERE share_id=s.id AND user_id=?)) OR
		(EXISTS (SELECT 1 FROM share_members WHERE share_id=s.id AND user_id=? AND state='joined') AND
		 (s.owner_id=? OR EXISTS (SELECT 1 FROM share_members WHERE share_id=s.id AND user_id=?)))`,
		other, me, other, me, me).Scan(&n)
	return n > 0
}

// actedIn: the account owns the share or joined it (an open invitation alone is not enough).
func actedIn(q queryRower, shareID, userID string) bool {
	var n int
	q.QueryRow(`SELECT COUNT(*) FROM shares s WHERE s.id=? AND (s.owner_id=? OR EXISTS (SELECT 1 FROM share_members WHERE share_id=s.id AND user_id=? AND state='joined'))`,
		shareID, userID, userID).Scan(&n)
	return n > 0
}

// blocked: who blocked whom.
func (a *App) blocked(q queryRower, blocker, other string) bool {
	var n int
	q.QueryRow(`SELECT COUNT(*) FROM blocks WHERE user_id=? AND blocked_id=?`, blocker, other).Scan(&n)
	return n > 0
}

// blockedActor: userID blocked the account with this e-mail (a sharing notice's actor).
func (a *App) blockedActor(userID, actorEmail string) bool {
	var n int
	a.db.QueryRow(`SELECT COUNT(*) FROM blocks b JOIN users u ON u.id=b.blocked_id WHERE b.user_id=? AND u.email=?`, userID, actorEmail).Scan(&n)
	return n > 0
}

// notBlockedOwner is the SQL condition, on share_members m joined with shares s, that leaves out the invitations from
// owners the member blocked: those are stored (they look sent) but the member is neither told nor shown them.
const notBlockedOwner = `NOT (m.state='invited' AND EXISTS (SELECT 1 FROM blocks b WHERE b.user_id=m.user_id AND b.blocked_id=s.owner_id))`

// block blocks a person the caller shares with (or shared with: the block of someone already blocked is kept). Their
// open invitations to the caller are declined, as the caller could do; their sharing notices to the caller go. Nothing
// else changes: an album they are both in stays as it is.
func (a *App) block(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		UserID string `json:"user_id"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if !idRe.MatchString(req.UserID) || req.UserID == u.ID {
		fail(w, 400, "invalid request")
		return
	}
	var email string
	if a.db.QueryRow(`SELECT email FROM users WHERE id=?`, req.UserID).Scan(&email) != nil {
		fail(w, 404, "not found")
		return
	}
	if !a.blocked(a.db, u.ID, req.UserID) {
		// only people one shares with: a block names no stranger, and tells no one whether an id is an account
		if !related(a.db, u.ID, req.UserID) {
			fail(w, 404, "not found")
			return
		}
		var n int
		if a.db.QueryRow(`SELECT COUNT(*) FROM blocks WHERE user_id=?`, u.ID).Scan(&n); n >= maxBlocks {
			fail(w, 400, "too many people blocked")
			return
		}
		if _, err := a.db.Exec(`INSERT OR IGNORE INTO blocks(user_id,blocked_id,at) VALUES (?,?,?)`, u.ID, req.UserID, a.now().Unix()); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	// their open invitations to the caller: declined, exactly as the caller declining them would (the owner is told
	// the person left, as for any decline)
	var open []string
	if rows, err := a.db.Query(`SELECT m.share_id FROM share_members m JOIN shares s ON s.id=m.share_id WHERE m.user_id=? AND m.state='invited' AND s.owner_id=?`, u.ID, req.UserID); err == nil {
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				open = append(open, id)
			}
		}
		rows.Close()
	}
	for _, id := range open {
		people := a.sharePeople(a.db, id)
		if res, err := a.db.Exec(`DELETE FROM share_members WHERE share_id=? AND user_id=? AND state='invited'`, id, u.ID); rowsAffected(res, err) == 1 {
			a.notifyActor(req.UserID, noticeShareLeft, u.Email)
			a.audit(u.Email, "left a shared album of", email, "")
			a.pingPeople(people)
		}
	}
	a.db.Exec(`DELETE FROM notices WHERE user_id=? AND actor=? AND kind IN (`+shareKinds+`)`, u.ID, email)
	a.changed(u.ID, tShares)
	a.changed(u.ID, tNotices)
	noContent(w)
}

// unblock takes a block back. Invitations the person sent meanwhile show up again (they were kept, unannounced).
func (a *App) unblock(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	uid := r.PathValue("uid")
	if !idRe.MatchString(uid) {
		fail(w, 404, "not found")
		return
	}
	if _, err := a.db.Exec(`DELETE FROM blocks WHERE user_id=? AND blocked_id=?`, u.ID, uid); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.changed(u.ID, tShares)
	noContent(w)
}

// ---- reports ----

type reportReq struct {
	UserID  string `json:"user_id"`
	ShareID string `json:"share_id"`
	Reason  string `json:"reason"`
	Text    string `json:"text"`
}

// cleanReportText: trimmed, at most maxReportText characters, valid UTF-8, no control characters but line breaks.
func cleanReportText(t string) (string, bool) {
	t = strings.TrimSpace(t)
	if !utf8.ValidString(t) || utf8.RuneCountInString(t) > maxReportText {
		return "", false
	}
	for _, c := range t {
		if c != '\n' && (unicode.IsControl(c) || c == '\u2028' || c == '\u2029' || unicode.Is(unicode.Bidi_Control, c)) {
			return "", false
		}
	}
	return t, true
}

func newReportID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// inShare: the account owns the share or is a member of it (invited or joined).
func inShare(q queryRower, shareID, userID string) bool {
	var n int
	q.QueryRow(`SELECT COUNT(*) FROM shares s WHERE s.id=? AND (s.owner_id=? OR EXISTS (SELECT 1 FROM share_members WHERE share_id=s.id AND user_id=?))`,
		shareID, userID, userID).Scan(&n)
	return n > 0
}

// report stores a report about a person the caller shares with (or blocked), optionally about one share they are
// both in, for this server's administrators. No photo, name or key: the server has none to give.
func (a *App) report(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req reportReq
	if !readJSON(w, r, &req) {
		return
	}
	text, ok := cleanReportText(req.Text)
	if !ok || !idRe.MatchString(req.UserID) || req.UserID == u.ID || !reportReasons[req.Reason] || (req.ShareID != "" && !idRe.MatchString(req.ShareID)) {
		fail(w, 400, "invalid request")
		return
	}
	var email string
	if a.db.QueryRow(`SELECT email FROM users WHERE id=?`, req.UserID).Scan(&email) != nil {
		fail(w, 404, "not found")
		return
	}
	if req.ShareID != "" {
		if !inShare(a.db, req.ShareID, u.ID) || !actedIn(a.db, req.ShareID, req.UserID) {
			fail(w, 404, "not found")
			return
		}
	} else if !related(a.db, u.ID, req.UserID) && !a.blocked(a.db, u.ID, req.UserID) {
		fail(w, 404, "not found")
		return
	}
	if !a.reports.take(u.ID) { // counted at once, so parallel requests can't pass the daily limit together
		fail(w, 429, "too many reports today, try again tomorrow")
		return
	}
	var n int
	if a.db.QueryRow(`SELECT COUNT(*) FROM reports WHERE reporter_id=? AND state='open'`, u.ID).Scan(&n); n >= maxOpenReports {
		a.reports.give(u.ID)
		fail(w, 429, "too many open reports; the administrators haven't looked at them yet")
		return
	}
	now := a.now()
	a.db.Exec(`DELETE FROM reports WHERE state<>'open' AND handled_at<?`, now.Add(-reportsKeptHandled).Unix())
	// the same report again while the first is open: kept once (with the newer text)
	res, err := a.db.Exec(`UPDATE reports SET reason=?, text=?, at=? WHERE reporter_id=? AND reported_id=? AND share_id=? AND state='open'`,
		req.Reason, text, now.Unix(), u.ID, req.UserID, req.ShareID)
	if rowsAffected(res, err) == 0 {
		if _, err := a.db.Exec(`INSERT INTO reports(id,reporter_id,reported_id,reporter_email,reported_email,share_id,reason,text,at) VALUES (?,?,?,?,?,?,?,?,?)`,
			newReportID(), u.ID, req.UserID, u.Email, email, req.ShareID, req.Reason, text, now.Unix()); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	a.audit(u.Email, "reported someone", email, req.Reason)
	writeJSON(w, 201, map[string]bool{"ok": true})
}

type reportPerson struct {
	ID         string `json:"id"`
	Email      string `json:"email"`
	SharingOff bool   `json:"sharing_off"`
}

// adminReports lists the reports, open ones first, newest first.
func (a *App) adminReports(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	rows, err := a.db.Query(`SELECT r.id, r.at, r.reason, r.text, r.share_id, r.state, r.handled_by, r.handled_at,
		r.reporter_id, COALESCE(a.email, r.reporter_email || ' (deleted account)'), COALESCE(a.sharing_off,0),
		r.reported_id, COALESCE(b.email, r.reported_email || ' (deleted account)'), COALESCE(b.sharing_off,0), COALESCE(o.email,'')
		FROM reports r LEFT JOIN users a ON a.id=r.reporter_id LEFT JOIN users b ON b.id=r.reported_id
		LEFT JOIN shares s ON s.id=r.share_id LEFT JOIN users o ON o.id=s.owner_id
		ORDER BY r.state<>'open', r.at DESC, r.id LIMIT ?`, adminReportsListed)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, reason, text, share, state, by, ownerEmail string
		var at, hat int64
		var from, about reportPerson
		if rows.Scan(&id, &at, &reason, &text, &share, &state, &by, &hat, &from.ID, &from.Email, &from.SharingOff, &about.ID, &about.Email, &about.SharingOff, &ownerEmail) != nil {
			continue
		}
		out = append(out, map[string]any{"id": id, "at": at, "reason": reason, "text": text, "share_id": share, "share_owner": ownerEmail,
			"state": state, "handled_by": by, "handled_at": hat, "reporter": from, "reported": about})
	}
	open := 0
	a.db.QueryRow(`SELECT COUNT(*) FROM reports WHERE state='open'`).Scan(&open)
	writeJSON(w, 200, map[string]any{"reports": out, "open": open})
}

// adminHandleReport: "dismiss" closes the report; "sharing_off" turns sharing off for the reported account (as the
// per-account switch does) and closes it.
func (a *App) adminHandleReport(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Action string `json:"action"`
	}
	if !readJSON(w, r, &req) || (req.Action != "dismiss" && req.Action != "sharing_off") {
		fail(w, 400, "invalid request")
		return
	}
	id := r.PathValue("id")
	var reported, email string
	if !idRe.MatchString(id) || a.db.QueryRow(`SELECT r.reported_id, COALESCE(u.email, r.reported_email) FROM reports r LEFT JOIN users u ON u.id=r.reported_id WHERE r.id=?`, id).Scan(&reported, &email) != nil {
		fail(w, 404, "not found")
		return
	}
	state := "dismissed"
	if req.Action == "sharing_off" {
		state = "sharing_off"
		res, err := a.db.Exec(`UPDATE users SET sharing_off=1 WHERE id=? AND sharing_off=0`, reported)
		if err != nil {
			fail(w, 500, "server error")
			return
		}
		if rowsAffected(res, nil) == 1 {
			a.audit(u.Email, "turned sharing off", email, "report")
		}
	}
	if _, err := a.db.Exec(`UPDATE reports SET state=?, handled_by=?, handled_at=? WHERE id=?`, state, u.Email, a.now().Unix(), id); err != nil {
		fail(w, 500, "server error")
		return
	}
	if req.Action == "dismiss" {
		a.audit(u.Email, "dismissed a report about", email, "")
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// carrySafety takes over from the replaced database, at a restore (backup.go carryAccounts), the people each account
// blocked, the reports and what the administrators did with them, and the accepted sharing rules: a restore must not
// lift a block made since or lose a report. Only from a replaced database that had them.
func carrySafety(tx *sql.Tx) error {
	var tables, cols int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name IN ('blocks','reports')`).Scan(&tables); err != nil {
		return err
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name IN ('sharing_rules','sharing_rules_at')`).Scan(&cols); err != nil {
		return err
	}
	if tables != 2 || cols != 2 {
		return nil
	}
	for _, q := range []string{
		`UPDATE main.users SET sharing_rules=p.sharing_rules, sharing_rules_at=p.sharing_rules_at FROM prev.users p WHERE p.id=users.id`,
		`DELETE FROM main.blocks`,
		`INSERT OR IGNORE INTO main.blocks(user_id,blocked_id,at) SELECT user_id,blocked_id,at FROM prev.blocks
			WHERE user_id IN (SELECT id FROM main.users) AND blocked_id IN (SELECT id FROM main.users)`,
		`DELETE FROM main.reports`,
		// every report, also about or from an account the restored data lacks: reports outlive accounts
		`INSERT OR IGNORE INTO main.reports(id,reporter_id,reported_id,reporter_email,reported_email,share_id,reason,text,at,state,handled_by,handled_at)
			SELECT id,reporter_id,reported_id,reporter_email,reported_email,share_id,reason,text,at,state,handled_by,handled_at FROM prev.reports`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return nil
}
