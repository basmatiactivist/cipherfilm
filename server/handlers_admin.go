package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

func (a *App) adminListUsers(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	rows, err := a.db.Query(`SELECT u.id,u.email,u.role,u.status,u.created_at,u.quota_bytes,
		` + usedBytesSQL("u.id") + `,
		(SELECT COUNT(*) FROM items i WHERE i.user_id=u.id AND i.state='ready'), u.last_login_at, u.nsfw, (u.totp_secret<>'' OR EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id=u.id)),
		(SELECT COUNT(*) FROM signin_passkeys k WHERE k.user_id=u.id), EXISTS (SELECT 1 FROM sso_links l WHERE l.user_id=u.id)
		FROM users u ORDER BY u.created_at`)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	type row struct {
		ID, Email, Role, Status string
		CreatedAt, LastLogin    int64
		Quota, Used, Count      int64
		NSFW, TwoFactor, SSO    bool
		Unlock                  int64
	}
	out := []map[string]any{}
	for rows.Next() {
		var x row
		if rows.Scan(&x.ID, &x.Email, &x.Role, &x.Status, &x.CreatedAt, &x.Quota, &x.Used, &x.Count, &x.LastLogin, &x.NSFW, &x.TwoFactor, &x.Unlock, &x.SSO) == nil {
			// sizes and counts are metadata the server knows anyway; names, albums and content stay private
			out = append(out, map[string]any{"id": x.ID, "email": x.Email, "role": x.Role, "status": x.Status, "created_at": x.CreatedAt, "quota_bytes": x.Quota, "used_bytes": x.Used, "item_count": x.Count, "last_login_at": x.LastLogin, "nsfw": x.NSFW, "two_factor": x.TwoFactor, "passkey_unlock": x.Unlock, "sso": x.SSO})
		}
	}
	inv, err := a.db.Query(`SELECT id,email,expires_at,quota_bytes FROM invites WHERE used_at IS NULL AND expires_at > ? AND `+inviteCreatorOK+` ORDER BY created_at`, append([]any{a.now().Unix()}, a.inviteCreatorArgs()...)...)
	invites := []map[string]any{}
	defQuota := a.defaultQuota()
	if err == nil {
		defer inv.Close()
		for inv.Next() {
			var id, email string
			var exp int64
			var q sql.NullInt64
			if inv.Scan(&id, &email, &exp, &q) == nil {
				invites = append(invites, map[string]any{"id": id, "email": email, "expires_at": exp, "quota_bytes": inviteQuota(q, defQuota)})
			}
		}
	}
	writeJSON(w, 200, map[string]any{"users": out, "invites": invites, "default_quota_bytes": a.defaultQuota()})
}

type inviteReq struct {
	Email      string `json:"email"`
	QuotaBytes *int64 `json:"quota_bytes"` // optional; 0 = unlimited, omitted = server default
}

func (a *App) adminCreateInvite(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req inviteReq
	if !readJSON(w, r, &req) {
		return
	}
	email, ok := normEmail(req.Email)
	if !ok {
		fail(w, 400, "invalid e-mail")
		return
	}
	if _, err := a.userByEmail(email); err == nil {
		fail(w, 409, "an account with this e-mail already exists")
		return
	}
	if req.QuotaBytes != nil && (*req.QuotaBytes < 0 || *req.QuotaBytes > 1<<50) {
		fail(w, 400, "invalid storage limit")
		return
	}
	var quota any // NULL = whatever the default is when the person joins
	if req.QuotaBytes != nil {
		quota = *req.QuotaBytes
	}
	tok := randToken()
	exp := a.now().Add(inviteTTL).Unix()
	// a new invite replaces any open one for the same address
	a.db.Exec(`DELETE FROM invites WHERE email=? AND used_at IS NULL`, email)
	if _, err := a.db.Exec(`INSERT INTO invites(id,token_hash,email,created_by,created_at,expires_at,quota_bytes,created_session) VALUES (?,?,?,?,?,?,?,?)`,
		randID(), sha256hex(tok), email, u.ID, a.now().Unix(), exp, quota, s.Pub); err != nil {
		serverError(w, err)
		return
	}
	a.audit(u.Email, "invited", email, "")
	writeJSON(w, 201, map[string]any{"token": tok, "email": email, "expires_at": exp})
}

type patchReq struct {
	Status     *string `json:"status"`
	QuotaBytes *int64  `json:"quota_bytes"` // 0 = unlimited
	Role       *string `json:"role"`        // "admin" or "user"
	NSFW       *bool   `json:"nsfw"`        // search of explicit content allowed
}

// adminGuard serialises administrative changes to accounts and re-checks, under the lock, that the caller is still an
// active administrator and that the change would not remove the last one. Without it, two admins who act on each other
// at the same moment both pass the per-request role check and can leave the server with no administrator.
// keepsAdmin holds for a row whose change or removal still leaves an active administrator. In the UPDATE or DELETE
// itself it makes the rule atomic, also when the console and the web change accounts at the same moment.
const keepsAdmin = `(role<>'admin' OR status<>'active' OR EXISTS (SELECT 1 FROM users o WHERE o.role='admin' AND o.status='active' AND o.id<>users.id))`

func (a *App) adminGuard(w http.ResponseWriter, caller *user, target *user, removesAdmin bool) bool {
	cur, err := a.userByID(caller.ID)
	if err != nil || cur.Role != "admin" || cur.Status != "active" {
		fail(w, http.StatusNotFound, "not found")
		return false
	}
	if removesAdmin && target.Role == "admin" && target.Status == "active" {
		var others int
		scanned(a.db.QueryRow(`SELECT COUNT(*) FROM users WHERE role='admin' AND status='active' AND id<>?`, target.ID).Scan(&others))
		if others < 1 {
			fail(w, http.StatusConflict, "at least one active administrator must remain")
			return false
		}
	}
	return true
}

func (a *App) adminPatchUser(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	id := r.PathValue("id")
	var req patchReq
	if !readJSON(w, r, &req) {
		return
	}
	// an admin may allow or forbid explicit search for themselves too, but not change their own role, status or limit
	if id == u.ID && (req.Status != nil || req.QuotaBytes != nil || req.Role != nil) {
		fail(w, 400, "you can't change your own role, status or limit")
		return
	}
	if (req.Status == nil && req.QuotaBytes == nil && req.Role == nil && req.NSFW == nil) || (req.Role != nil && *req.Role != "admin" && *req.Role != "user") || (req.Status != nil && *req.Status != "active" && *req.Status != "disabled") || (req.QuotaBytes != nil && (*req.QuotaBytes < 0 || *req.QuotaBytes > 1<<50)) {
		fail(w, 400, "invalid request")
		return
	}
	a.adminMu.Lock()
	defer a.adminMu.Unlock()
	target, err := a.userByID(id)
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	demotes := (req.Status != nil && *req.Status == "disabled") || (req.Role != nil && *req.Role == "user")
	if !a.adminGuard(w, u, target, demotes) {
		return
	}
	if req.NSFW != nil && *req.NSFW != target.NSFW {
		a.db.Exec(`UPDATE users SET nsfw=? WHERE id=?`, *req.NSFW, id)
		a.audit(u.Email, map[bool]string{true: "explicit search allowed", false: "explicit search turned off"}[*req.NSFW], target.Email, "")
	}
	if req.Status != nil {
		res, err := a.db.Exec(`UPDATE users SET status=? WHERE id=? AND (?='active' OR `+keepsAdmin+`)`, *req.Status, id, *req.Status)
		if rowsAffected(res, err) != 1 {
			fail(w, http.StatusConflict, "at least one active administrator must remain")
			return
		}
		a.audit(u.Email, map[string]string{"active": "enabled", "disabled": "disabled"}[*req.Status], target.Email, "")
		if *req.Status == "disabled" {
			// its devices learn they were signed out on purpose and delete what they keep
			a.remember(`user_id=?`, id)
			a.db.Exec(`DELETE FROM sessions WHERE user_id=?`, id)
			a.moveEpoch(id) // nor are its browsers known ones any more, should it be enabled again
			// and its open invites go: enabling the account again must not bring them back
			a.dropInvitesOf(id, `1`)
			a.revokeTickets(id)
			a.ssoState.dropUser(id)
			a.live.recheck(id)
		}
	}
	if req.QuotaBytes != nil {
		a.db.Exec(`UPDATE users SET quota_bytes=? WHERE id=?`, *req.QuotaBytes, id)
		a.audit(u.Email, "storage limit changed", target.Email, strconv.FormatInt(*req.QuotaBytes, 10))
	}
	if req.Role != nil && *req.Role != target.Role {
		// the calling admin is never the target (checked above), so at least one admin always remains
		q := int64(0) // admins have no limit; someone moved back to "user" gets the default
		if *req.Role == "user" {
			q = a.defaultQuota()
		}
		if req.QuotaBytes != nil {
			q = *req.QuotaBytes // an explicit limit in the same request wins
		}
		res, err := a.db.Exec(`UPDATE users SET role=?, quota_bytes=? WHERE id=? AND (?='admin' OR `+keepsAdmin+`)`, *req.Role, q, id, *req.Role)
		if rowsAffected(res, err) != 1 {
			fail(w, http.StatusConflict, "at least one active administrator must remain")
			return
		}
		if *req.Role == "user" {
			a.dropInvitesOf(id, `1`) // no longer an administrator: making it one again must not bring its invites back
		}
		a.audit(u.Email, "role changed", target.Email, *req.Role)
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) adminDeleteUser(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	id := r.PathValue("id")
	if id == u.ID {
		fail(w, 400, "delete your own account under Account")
		return
	}
	a.adminMu.Lock()
	defer a.adminMu.Unlock()
	victim, verr := a.userByID(id)
	if verr != nil {
		fail(w, 404, "not found")
		return
	}
	if !a.adminGuard(w, u, victim, true) {
		return
	}
	ids := a.itemIDs(id)
	// its devices learn they were signed out on purpose and delete what they keep (as when it is disabled); kept only
	// once the account is really gone
	all := a.toRevoke(`user_id=?`, id)
	res, err := a.db.Exec(`DELETE FROM users WHERE id=? AND `+keepsAdmin, id)
	if rowsAffected(res, err) != 1 {
		fail(w, http.StatusConflict, "at least one active administrator must remain")
		return
	}
	a.revokeLater(all, "")
	a.revokeTickets(id)
	a.pending.dropUser(id, a.now())
	a.ssoState.dropUser(id)
	for _, it := range ids {
		a.removeBlobs(it)
	}
	a.live.recheck(id)
	forgetEmail(a.db, victim.Email)
	a.audit(u.Email, "deleted", victim.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// adminRevokeInvite withdraws an open invite so its link stops working.
func (a *App) adminRevokeInvite(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var who string
	scanned(a.db.QueryRow(`SELECT email FROM invites WHERE id=? AND used_at IS NULL`, r.PathValue("id")).Scan(&who))
	res, err := a.db.Exec(`DELETE FROM invites WHERE id=? AND used_at IS NULL`, r.PathValue("id"))
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.audit(u.Email, "invite revoked", who, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

const (
	settingDefaultQuota = "default_quota_bytes"
	auditKeep           = 500

	// what the operator's own backup tool last reported with /app backup-report, shown under Admin > Server
	settingBackupOKAt     = "backup_ok_at"
	settingBackupFailedAt = "backup_failed_at"
	settingBackupFailedIn = "backup_failed_in" // which step: "snapshot" or "upload"
)

// backupFailSteps are the steps a failure can be reported for. Only these fixed words are stored: never a tool's
// own error output, which can contain addresses or user names of the backup target.
var backupFailSteps = map[string]bool{"snapshot": true, "upload": true}

// runBackupReport records the outcome of an off-site backup run: "ok", or "failed <step>".
func runBackupReport(dataDir string, args []string) error {
	ok := len(args) == 1 && args[0] == "ok"
	failed := len(args) == 2 && args[0] == "failed" && backupFailSteps[args[1]]
	if !ok && !failed {
		return fmt.Errorf("usage: backup-report ok | backup-report failed snapshot|upload")
	}
	db, err := openDB(filepath.Join(dataDir, "app.db"))
	if err != nil {
		return err
	}
	defer db.Close()
	now := strconv.FormatInt(time.Now().Unix(), 10)
	set := func(k, v string) error {
		_, err := db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
		return err
	}
	if ok {
		return set(settingBackupOKAt, now)
	}
	if err := set(settingBackupFailedAt, now); err != nil {
		return err
	}
	return set(settingBackupFailedIn, args[1])
}

func (a *App) setting(key string) string {
	var v string
	scanned(a.db.QueryRow(`SELECT value FROM settings WHERE key=?`, key).Scan(&v))
	return v
}

func (a *App) settingInt(key string) int64 {
	n, _ := strconv.ParseInt(a.setting(key), 10, 64)
	return n
}

var startedAt = time.Now()

// defaultQuota is the storage limit new people get unless the invite says otherwise.
func (a *App) defaultQuota() int64 {
	var v string
	if a.db.QueryRow(`SELECT value FROM settings WHERE key=?`, settingDefaultQuota).Scan(&v) == nil {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
			return n
		}
	}
	return defaultUserQuota
}

// inviteQuota resolves an invite's stored limit: NULL means "use the default at the time the person joins". The
// default is read by the caller before it opens a transaction: reading it inside one would need a second pooled connection.
func inviteQuota(q sql.NullInt64, def int64) int64 {
	if q.Valid {
		return q.Int64
	}
	return def
}

// forgetEmail removes what the server keeps of a deleted account's e-mail address outside its own rows: the invite
// it came with and its mentions in the activity log (its own device entries go, its name in others' entries is
// replaced). Only the entry of the deletion itself, written afterwards, names it, as the delete-account page says.
func forgetEmail(x dbtx, email string) error {
	for _, q := range []string{
		`DELETE FROM invites WHERE email=?`,
		`DELETE FROM audit_log WHERE ` + selfService + ` AND actor=?`,
		`UPDATE audit_log SET actor='a deleted account' WHERE actor=?`,
		`UPDATE audit_log SET target='a deleted account' WHERE target=?`,
		`UPDATE notices SET actor='a deleted account' WHERE actor=?`, // others' sharing notices that named it
	} {
		if _, err := x.Exec(q, email); err != nil {
			return err
		}
	}
	return nil
}

// audit records an administrative event: who did what to whom. Metadata only, never content.
//
// The log has three parts, each trimmed to its own newest auditKeep rows, so no part can push another's out: the
// administrators' actions; the changes people make to their own account's sign-in (ownSignIn); and what people do
// with sharing (ownSharing), which any account can repeat as often as it likes (making and revoking links). In the
// two parts people write themselves, one account keeps at most auditPerActor rows, so one account alone can't push
// every other account's entries out of its part either.
// auditPart is the part of the log an action is filed under.
type auditPart int

const (
	auditAdmin   auditPart = iota // the administrators' actions (and anything else not people's own)
	auditSignIn                   // changes people make to their own account's sign-in
	auditSharing                  // what people do with sharing
)

// auditActions is every action the server writes, with its part. The parts' conditions below are built from it, and
// TestAuditActionsListed checks that every action a call writes is here, so a mistyped one can't land in the wrong
// part unnoticed.
var auditActions = map[string]auditPart{
	"role changed":                    auditAdmin,
	"explicit search allowed":         auditAdmin,
	"explicit search turned off":      auditAdmin,
	"turned sharing on":               auditAdmin,
	"turned sharing off":              auditAdmin,
	"two-step sign-in turned off":     auditAdmin,
	"storage limit changed":           auditAdmin,
	"single sign-on settings changed": auditAdmin,
	"single sign-on link removed":     auditAdmin,
	"invited":                         auditAdmin,
	"deleted":                         auditAdmin,
	"enabled":                         auditAdmin,
	"disabled":                        auditAdmin,
	"joined":                          auditAdmin,
	"joined with single sign-on":      auditAdmin,
	"invite revoked":                  auditAdmin,
	"dismissed a report about":        auditAdmin,
	"deleted own account":             auditAdmin,
	"default limit changed":           auditAdmin,
	"signed out every device":         auditAdmin,

	"signed out a device":             auditSignIn,
	"signed out other devices":        auditSignIn,
	"signed out unused devices":       auditSignIn,
	"turned on two-step sign-in":      auditSignIn,
	"turned off two-step sign-in":     auditSignIn,
	"made new recovery codes":         auditSignIn,
	"made a new recovery key":         auditSignIn,
	"added a passkey":                 auditSignIn,
	"removed a passkey":               auditSignIn,
	"added an authenticator app":      auditSignIn,
	"removed the authenticator app":   auditSignIn,
	"added a sign-in passkey":         auditSignIn,
	"removed a sign-in passkey":       auditSignIn,
	"recovered the account":           auditSignIn,
	"strengthened the password hash":  auditSignIn,
	"changed their sharing key":       auditSignIn,
	"connected a phone":               auditSignIn,
	"signed in with single sign-on":   auditSignIn,
	"linked single sign-on":           auditSignIn,
	"unlinked single sign-on":         auditSignIn,
	"single sign-on refused (groups)": auditSignIn,

	"shared an album with":                auditSharing,
	"removed someone from a shared album": auditSharing,
	"left a shared album of":              auditSharing,
	"joined a shared album of":            auditSharing,
	"stopped sharing an album":            auditSharing,
	"made a share link":                   auditSharing,
	"revoked a share link":                auditSharing,
	"reported someone":                    auditSharing,
	"shared their library with":           auditSharing,
	"stopped sharing their library":       auditSharing,
}

// auditIn is the SQL condition for the entries of one part of the log (ownSignIn, ownSharing).
func auditIn(part auditPart) string {
	var in []string
	for action, p := range auditActions {
		if p == part {
			in = append(in, "'"+action+"'")
		}
	}
	slices.Sort(in)
	return "action IN (" + strings.Join(in, ",") + ")"
}

var (
	ownSignIn  = auditIn(auditSignIn)
	ownSharing = auditIn(auditSharing)
	// selfService matches the entries people write about their own account (both of their parts).
	selfService = `(` + ownSignIn + ` OR ` + ownSharing + `)`
)

// auditPerActor: the most rows one account keeps in each of the parts people write themselves (well below auditKeep,
// which is also what administrators are shown of each part)
const auditPerActor = 100

func (a *App) audit(actor, action, target, detail string) {
	a.db.Exec(`INSERT INTO audit_log(at,actor,action,target,detail) VALUES (?,?,?,?,?)`, a.now().Unix(), actor, action, target, detail)
	for _, cond := range []string{ownSignIn, ownSharing, "NOT " + selfService} {
		// keep this part's newest auditKeep rows. The parts share one id counter, so a distance in ids is not a row
		// count: rows written to another part must never move this part's cutoff.
		a.db.Exec(`DELETE FROM audit_log WHERE `+cond+` AND id <= (SELECT id FROM audit_log WHERE `+cond+` ORDER BY id DESC LIMIT 1 OFFSET ?)`, auditKeep)
	}
	for _, cond := range []string{ownSignIn, ownSharing} {
		a.db.Exec(`DELETE FROM audit_log WHERE `+cond+` AND actor=? AND id <= (SELECT id FROM audit_log WHERE `+cond+` AND actor=? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
			actor, actor, auditPerActor)
	}
}

type settingsReq struct {
	DefaultQuotaBytes *int64 `json:"default_quota_bytes"` // 0 = unlimited
}

func (a *App) adminPatchSettings(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req settingsReq
	if !readJSON(w, r, &req) {
		return
	}
	if req.DefaultQuotaBytes == nil || *req.DefaultQuotaBytes < 0 || *req.DefaultQuotaBytes > 1<<50 {
		fail(w, 400, "invalid request")
		return
	}
	if _, err := a.db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		settingDefaultQuota, strconv.FormatInt(*req.DefaultQuotaBytes, 10)); err != nil {
		serverError(w, err)
		return
	}
	a.audit(u.Email, "default limit changed", "", strconv.FormatInt(*req.DefaultQuotaBytes, 10))
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) adminAudit(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	// every kept row of each part (auditKeep), more than one account keeps in it (auditPerActor): one account's own
	// entries can't push the others' out of what administrators are shown either
	rows, err := a.db.Query(`SELECT at,actor,action,target,detail FROM (
		SELECT * FROM (SELECT * FROM audit_log WHERE NOT `+selfService+` ORDER BY id DESC LIMIT ?)
		UNION ALL SELECT * FROM (SELECT * FROM audit_log WHERE `+ownSignIn+` ORDER BY id DESC LIMIT ?)
		UNION ALL SELECT * FROM (SELECT * FROM audit_log WHERE `+ownSharing+` ORDER BY id DESC LIMIT ?))
		ORDER BY id DESC`, auditKeep, auditKeep, auditKeep)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var at int64
		var actor, action, target, detail string
		if rows.Scan(&at, &actor, &action, &target, &detail) == nil {
			out = append(out, map[string]any{"at": at, "actor": actor, "action": action, "target": target, "detail": detail})
		}
	}
	writeJSON(w, 200, map[string]any{"entries": out})
}

func dirSize(root string) int64 {
	var n int64
	filepath.Walk(root, func(_ string, info os.FileInfo, err error) error {
		if err == nil && info.Mode().IsRegular() {
			n += info.Size()
		}
		return nil
	})
	return n
}

// adminStatus reports the health of the server itself: disk, data size, sessions, last backup.
func (a *App) adminStatus(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	free, total := diskSpace(a.dataDir)
	var sessions int
	scanned(a.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE expires_at > ?`, a.now().Unix()).Scan(&sessions))
	var lastBackup int64
	if fi, err := os.Stat(filepath.Join(a.dataDir, "backup")); err == nil {
		lastBackup = fi.ModTime().Unix()
	}
	writeJSON(w, 200, map[string]any{
		"disk_free_bytes": free, "disk_total_bytes": total,
		"data_bytes": dirSize(a.dataDir), "active_sessions": sessions,
		"last_backup_at": lastBackup, "uptime_seconds": int64(time.Since(startedAt).Seconds()),
		"default_quota_bytes": a.defaultQuota(), "version": version,
		"backup_ok_at": a.settingInt(settingBackupOKAt), "backup_failed_at": a.settingInt(settingBackupFailedAt),
		"backup_failed_in": a.setting(settingBackupFailedIn),
	})
}
