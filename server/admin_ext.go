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

// auditPerActor: the most rows one account keeps in each of the parts people write themselves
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
	rows, err := a.db.Query(`SELECT at,actor,action,target,detail FROM (
		SELECT * FROM (SELECT * FROM audit_log WHERE NOT ` + selfService + ` ORDER BY id DESC LIMIT 100)
		UNION ALL SELECT * FROM (SELECT * FROM audit_log WHERE ` + ownSignIn + ` ORDER BY id DESC LIMIT 100)
		UNION ALL SELECT * FROM (SELECT * FROM audit_log WHERE ` + ownSharing + ` ORDER BY id DESC LIMIT 100))
		ORDER BY id DESC`)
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
