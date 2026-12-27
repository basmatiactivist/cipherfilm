package main

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// runBackup writes a consistent snapshot of the database (and the HMAC secret) to <data>/backup/.
// The caller then copies <data>/backup and <data>/blobs. Order matters: database first, blobs second,
// so every item in the snapshot has its blobs (extra, unreferenced blobs are harmless).
// The new snapshot is built in backup.new/ and checked before it replaces the old one, so a failed run (a full
// disk, say) leaves the previous snapshot in place instead of none.
// Only one run at a time (a cron job and the nightly timer can overlap): they share backup.new/.
func runBackup(dataDir string) error {
	lock, err := os.OpenFile(filepath.Join(dataDir, "backup.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close() // closing releases the lock
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("another backup is running")
	}
	db, err := openDB(filepath.Join(dataDir, "app.db"))
	if err != nil {
		return err
	}
	defer db.Close()
	dir, next, old := filepath.Join(dataDir, "backup"), filepath.Join(dataDir, "backup.new"), filepath.Join(dataDir, "backup.old")
	if err := os.RemoveAll(next); err != nil {
		return err
	}
	if err := os.MkdirAll(next, 0o700); err != nil {
		return err
	}
	if _, err := db.Exec(`VACUUM INTO ?`, filepath.Join(next, "app.db")); err != nil {
		os.RemoveAll(next)
		return fmt.Errorf("database snapshot: %w", err)
	}
	if err := checkSnapshot(filepath.Join(next, "app.db")); err != nil {
		os.RemoveAll(next)
		return fmt.Errorf("database snapshot: %w", err)
	}
	if err := copyFile(filepath.Join(dataDir, "secret"), filepath.Join(next, "secret")); err != nil {
		os.RemoveAll(next)
		return err
	}
	os.RemoveAll(old)
	if err := os.Rename(dir, old); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Rename(next, dir); err != nil {
		os.Rename(old, dir) // put the previous snapshot back
		return err
	}
	os.RemoveAll(old)
	fmt.Println("database snapshot written to", dir)
	return nil
}

// runAfterRestore prepares restored data before the app serves it. Every session ends: the backup brings back
// sessions that were revoked since. Devices signed out on purpose since the backup was made stay marked as such
// (their records are taken over from the replaced database that restore.sh leaves in .previous/), so they still
// delete what they keep. And everything in the restored trash gets a fresh 30 days: the cleanup counts from today's
// date and would otherwise purge, within seconds of starting, exactly the deleted items a restore is usually meant
// to bring back. The incremental lists' cursors (since.go) start a new epoch.
func runAfterRestore(dataDir string) error {
	db, err := openDB(filepath.Join(dataDir, "app.db"))
	if err != nil {
		return err
	}
	defer db.Close()
	ctx := context.Background()
	conn, err := db.Conn(ctx) // ATTACH holds for one connection only, and not inside a transaction
	if err != nil {
		return err
	}
	defer conn.Close()
	prev := filepath.Join(dataDir, ".previous", "app.db")
	carry, accounts := false, false
	if _, err := os.Stat(prev); err == nil {
		if _, err := conn.ExecContext(ctx, `ATTACH DATABASE ? AS prev`, "file:"+prev+"?mode=ro"); err != nil {
			return fmt.Errorf("open the replaced database: %w", err)
		}
		defer conn.ExecContext(ctx, `DETACH DATABASE prev`)
		var n int
		conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name='revoked_sessions'`).Scan(&n)
		carry = n > 0 // a database from before signed-out devices were remembered has none
		// the accounts' later state only from the same server (same secret): never from a database of another one
		old, err1 := os.ReadFile(filepath.Join(dataDir, ".previous", "secret"))
		cur, err2 := os.ReadFile(filepath.Join(dataDir, "secret"))
		accounts = err1 == nil && err2 == nil && len(cur) > 0 && string(old) == string(cur)
		if accounts {
			var cols, tables int
			conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name IN ('kdf','auth_hash','wrapped_master_pw','wrapped_master_recovery','recovery_hash','role','status')`).Scan(&cols)
			conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name IN ('invites','audit_log')`).Scan(&tables)
			accounts = cols == 7 && tables == 2
		} else {
			fmt.Println("the replaced data has no secret of this server: accounts are taken as the backup has them")
		}
	} else {
		fmt.Println("no replaced database in .previous/: sign-outs, password changes and disabled or deleted accounts since the backup are not carried over")
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	revoked := int64(0)
	if carry {
		res, err := tx.Exec(`INSERT OR IGNORE INTO main.revoked_sessions(id_hash,at) SELECT id_hash,at FROM prev.revoked_sessions`)
		if err != nil {
			return err
		}
		revoked, _ = res.RowsAffected()
		// and the devices the replaced server already owed that answer but had not told yet, because they haven't come
		// back since: unused for longer than their account allows, or past their end without reaching the year's
		// (as lookupSession and startSession judge them)
		var cols int
		if err := tx.QueryRow(`SELECT (SELECT COUNT(*) FROM pragma_table_info('sessions','prev') WHERE name IN ('id_hash','user_id','created_at','last_seen','expires_at'))
			+ (SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name='device_idle_days')`).Scan(&cols); err != nil {
			return err
		}
		if cols == 6 {
			now := time.Now().Unix()
			var in []string
			for _, d := range idleChoices {
				in = append(in, strconv.Itoa(d))
			}
			days := `CASE WHEN u.device_idle_days IN (` + strings.Join(in, ",") + `) THEN u.device_idle_days ELSE ` + strconv.Itoa(idleDays(0)) + ` END`
			res, err := tx.Exec(`INSERT OR IGNORE INTO main.revoked_sessions(id_hash,at) SELECT s.id_hash,? FROM prev.sessions s
				JOIN prev.users u ON u.id=s.user_id WHERE ?-s.last_seen > (`+days+`)*86400 OR (s.expires_at < ? AND s.expires_at < s.created_at + ?)`,
				now, now, now, int64(sessionAbs.Seconds()))
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			revoked += n
		}
	}
	if accounts {
		if err := carryAccounts(tx); err != nil {
			return err
		}
	}
	res, err := tx.Exec(`DELETE FROM sessions`)
	if err != nil {
		return err
	}
	sessions, _ := res.RowsAffected()
	res, err = tx.Exec(`UPDATE items SET trashed_at=? WHERE trashed_at IS NOT NULL`, time.Now().Unix())
	if err != nil {
		return err
	}
	trashed, _ := res.RowsAffected()
	// the change numbers went back with the database: every device's ?since cursor is void, they load their lists anew
	if _, err := tx.Exec(`INSERT INTO settings(key,value) VALUES ('sync_epoch', lower(hex(randomblob(8)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value`); err != nil {
		return err
	}
	if err := bumpNoticeIDs(tx, time.Now()); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	fmt.Printf("ended %d sessions; kept %d later sign-outs; %d items in the trash keep it for another 30 days\n", sessions, revoked, trashed)
	if err := os.Remove(filepath.Join(dataDir, restorePending)); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// restorePending is the file scripts/restore.sh writes into the data before it swaps it for the backup; after-restore
// removes it once it succeeded. While it is there the server does not start (it would serve the backup's sessions and
// cursors) and restore.sh does not run again (it would drop .previous/, which then holds the live data).
const restorePending = ".restore-pending"

func checkNoPendingRestore(dataDir string) error {
	if _, err := os.Lstat(filepath.Join(dataDir, restorePending)); err == nil {
		return fmt.Errorf("a restore is not finished (%s in the data): run `after-restore` first (docs/SELF-HOSTING.md); the replaced data is in .previous/", restorePending)
	}
	return nil
}

// bumpNoticeIDs moves the notices' id counter past every id this server can have handed out before the restore. The
// counter went back with the database: without this, new notices would get ids the devices have already seen (and
// remembered as shown), so a new sign-in after a restore onto a fresh machine would not be announced. The new base is
// the time in milliseconds: later than any earlier restore's base plus the notices since (far fewer than one per
// millisecond), and still an exact number in every app (below 2^53).
func bumpNoticeIDs(tx *sql.Tx, now time.Time) error {
	var seq, top int64
	if err := tx.QueryRow(`SELECT COALESCE((SELECT MAX(seq) FROM sqlite_sequence WHERE name='notices'),0),
		COALESCE((SELECT MAX(id) FROM notices),0)`).Scan(&seq, &top); err != nil {
		return err
	}
	base := max(seq, top, now.UnixMilli())
	res, err := tx.Exec(`UPDATE sqlite_sequence SET seq=? WHERE name='notices'`, base)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		_, err = tx.Exec(`INSERT INTO sqlite_sequence(name,seq) VALUES ('notices',?)`, base)
	}
	return err
}

// carryAccounts takes over from the replaced database what happened to the accounts since the backup: a changed
// password or recovery key (it wraps the same master key), two-step sign-in turned on or off, passkeys added or
// removed and new recovery codes, links to the single sign-on provider made or removed (and its settings),
// a changed role, storage limit (and the default one for new people) or explicit search, a disabled account, the
// pinned keys of other people and what a shared library shares, and accounts deleted since stay disabled. A restore brings photos back, not
// access that was taken away (nor a second step that was added). The replaced activity log is kept too, invites that
// were withdrawn or used since stay so, and the accounts' notices are the replaced database's (the newer ones; the
// sign-in notices among them are not shown to the sessions after the restore, which all start later, an
// administrator's reset of two-step sign-in is, until dismissed). The authenticator secrets are sealed under this
// server's secret, which the caller checked is the same (so are the passkey records).
func carryAccounts(tx *sql.Tx) error {
	disabled := []string{}
	rows, err := tx.Query(`SELECT email FROM main.users m WHERE status='active' AND (NOT EXISTS (SELECT 1 FROM prev.users p WHERE p.id=m.id)
		OR EXISTS (SELECT 1 FROM prev.users p WHERE p.id=m.id AND p.status<>'active'))`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var e string
		if rows.Scan(&e) == nil {
			disabled = append(disabled, e)
		}
	}
	rows.Close()
	for _, q := range []string{
		`UPDATE main.users SET kdf=p.kdf, auth_hash=p.auth_hash, wrapped_master_pw=p.wrapped_master_pw,
			wrapped_master_recovery=p.wrapped_master_recovery, recovery_hash=p.recovery_hash, role=p.role, status=p.status
			FROM prev.users p WHERE p.id=users.id`,
		`UPDATE main.users SET status='disabled' WHERE id NOT IN (SELECT id FROM prev.users)`,
		`DELETE FROM main.invites WHERE used_at IS NULL AND token_hash NOT IN (SELECT token_hash FROM prev.invites WHERE used_at IS NULL)`,
		`INSERT INTO main.audit_log(at,actor,action,target,detail) SELECT at,actor,action,target,detail FROM prev.audit_log p
			WHERE NOT EXISTS (SELECT 1 FROM main.audit_log m WHERE m.at=p.at AND m.actor=p.actor AND m.action=p.action AND m.target=p.target AND m.detail=p.detail)
			ORDER BY p.id`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	// storage limits and explicit search, as the administrator set them since (a restore must not lift a limit that was
	// lowered or give back explicit search that was turned off); likewise only from a replaced database that knew them
	var cols, tables int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name IN ('quota_bytes','nsfw')`).Scan(&cols); err != nil {
		return err
	}
	if cols == 2 {
		if _, err := tx.Exec(`UPDATE main.users SET quota_bytes=p.quota_bytes, nsfw=p.nsfw FROM prev.users p WHERE p.id=users.id`); err != nil {
			return err
		}
	}
	// how long the person's devices may go unused (a shorter limit chosen since must not be lengthened again)
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name='device_idle_days'`).Scan(&cols); err != nil {
		return err
	}
	if cols == 1 {
		if _, err := tx.Exec(`UPDATE main.users SET device_idle_days=p.device_idle_days FROM prev.users p WHERE p.id=users.id`); err != nil {
			return err
		}
	}
	// which session made the recovery key carried over above (changePassword)
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name='recovery_made_by'`).Scan(&cols); err != nil {
		return err
	}
	if cols == 1 {
		if _, err := tx.Exec(`UPDATE main.users SET recovery_made_by=p.recovery_made_by, recovery_made_on=p.recovery_made_on FROM prev.users p WHERE p.id=users.id`); err != nil {
			return err
		}
	}
	// the device cookies of browsers signed out since stay void (device.go)
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name='device_epoch'`).Scan(&cols); err != nil {
		return err
	}
	if cols == 1 {
		if _, err := tx.Exec(`UPDATE main.users SET device_epoch=MAX(users.device_epoch, p.device_epoch) FROM prev.users p WHERE p.id=users.id`); err != nil {
			return err
		}
	}
	// the X-Wing public key a client set since (sealed blobs version 3): the same master key derives the same one, so a
	// key set later is kept rather than going back to none (the snapshot itself carries the column like any other)
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name='kem_pubkey'`).Scan(&cols); err != nil {
		return err
	}
	if cols == 1 {
		if _, err := tx.Exec(`UPDATE main.users SET kem_pubkey=p.kem_pubkey FROM prev.users p WHERE p.id=users.id AND p.kem_pubkey<>''`); err != nil {
			return err
		}
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name='settings'`).Scan(&tables); err != nil {
		return err
	}
	if tables == 1 {
		// the default limit, and single sign-on as Admin set it since (a restore must not bring back groups that were
		// narrowed, a second step that was asked for again, or SSO that was turned off)
		for _, key := range []string{settingDefaultQuota, settingSSO, settingSSOSecret} {
			if _, err := tx.Exec(`DELETE FROM main.settings WHERE key=?1 AND NOT EXISTS (SELECT 1 FROM prev.settings WHERE key=?1)`, key); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO main.settings(key,value) SELECT key,value FROM prev.settings WHERE key=?
				ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key); err != nil {
				return err
			}
		}
	}
	// the links to the identity provider's accounts: a link removed since stays removed, one made since is kept
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name='sso_links'`).Scan(&tables); err != nil {
		return err
	}
	if tables == 1 {
		for _, q := range []string{
			`DELETE FROM main.sso_links`,
			`INSERT INTO main.sso_links(user_id,issuer,subject,linked_at,last_used_at) SELECT user_id,issuer,subject,linked_at,last_used_at
				FROM prev.sso_links WHERE user_id IN (SELECT id FROM main.users)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	// the account's documents that hold its sharing choices: the pinned keys and the newest roster seen per share
	// (contacts), and what the shared library shares (partner: its start, the people chosen, places). The replaced
	// database's, with their versions, so no device takes the backup's older copy for a newer one
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name='user_blobs'`).Scan(&tables); err != nil {
		return err
	}
	if tables == 1 {
		for _, q := range []string{
			`DELETE FROM main.user_blobs WHERE name IN ('contacts','partner') AND user_id IN (SELECT id FROM prev.users)`,
			`INSERT INTO main.user_blobs(user_id,name,data_enc,version,updated_at) SELECT user_id,name,data_enc,version,updated_at
				FROM prev.user_blobs WHERE name IN ('contacts','partner') AND user_id IN (SELECT id FROM main.users)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	// two-step sign-in, only from a replaced database that knew it (an older one: as the backup has it)
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name IN ('totp_secret','totp_pending','totp_last')`).Scan(&cols); err != nil {
		return err
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name IN ('recovery_codes','notices')`).Scan(&tables); err != nil {
		return err
	}
	if cols == 3 && tables == 2 {
		for _, q := range []string{
			`UPDATE main.users SET totp_secret=p.totp_secret, totp_pending=p.totp_pending, totp_last=p.totp_last
				FROM prev.users p WHERE p.id=users.id`,
			`DELETE FROM main.recovery_codes WHERE user_id IN (SELECT id FROM prev.users)`,
			`INSERT INTO main.recovery_codes(user_id,code_hash) SELECT user_id,code_hash FROM prev.recovery_codes
				WHERE user_id IN (SELECT id FROM main.users)`,
			`DELETE FROM main.notices WHERE user_id IN (SELECT id FROM prev.users)`,
			`INSERT INTO main.notices(id,user_id,kind,device,session_pub,at,dismissed) SELECT id,user_id,kind,device,session_pub,at,dismissed
				FROM prev.notices WHERE user_id IN (SELECT id FROM main.users) AND id NOT IN (SELECT id FROM main.notices)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	// passkeys, likewise only from a replaced database that had them
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name='passkeys'`).Scan(&tables); err != nil {
		return err
	}
	if tables == 1 {
		for _, q := range []string{
			`DELETE FROM main.passkeys WHERE user_id IN (SELECT id FROM prev.users)`,
			`INSERT INTO main.passkeys(id,user_id,cred_id,rp_id,cred,name,created_at,last_used_at)
				SELECT id,user_id,cred_id,rp_id,cred,name,created_at,last_used_at FROM prev.passkeys
				WHERE user_id IN (SELECT id FROM main.users) AND cred_id NOT IN (SELECT cred_id FROM main.passkeys)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	// sign-in passkeys, likewise: from a replaced database that had them, or 2.12.0's unlocks of a replaced database
	// from then (as migrateSigninPasskeys moves them)
	var signin, unlocks int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name='signin_passkeys'`).Scan(&signin); err != nil {
		return err
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name IN ('passkey_unlock','passkeys')`).Scan(&unlocks); err != nil {
		return err
	}
	from := ""
	switch {
	case signin == 1:
		from = `SELECT id,user_id,cred_id,rp_id,cred,name,salt_v,wrapped,created_at,last_used_at FROM prev.signin_passkeys`
	case unlocks == 2:
		from = `SELECT p.id,p.user_id,p.cred_id,p.rp_id,p.cred,p.name,k.salt_v,k.wrapped,k.created_at,p.last_used_at
			FROM prev.passkey_unlock k JOIN prev.passkeys p ON p.id=k.passkey_id AND p.user_id=k.user_id`
	}
	if from != "" {
		for _, q := range []string{
			`DELETE FROM main.signin_passkeys WHERE user_id IN (SELECT id FROM prev.users)`,
			`INSERT OR IGNORE INTO main.signin_passkeys(id,user_id,cred_id,rp_id,cred,name,salt_v,wrapped,created_at,last_used_at)
				SELECT * FROM (` + from + `) WHERE user_id IN (SELECT id FROM main.users)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	if err := carrySharing(tx); err != nil {
		return err
	}
	if err := carrySafety(tx); err != nil { // blocks, reports, the unused sharing rules columns (safety.go)
		return err
	}
	for _, e := range disabled {
		fmt.Println("stays disabled (disabled or deleted after the backup):", e)
	}
	return nil
}

// carrySharing takes over from the replaced database the sharing as it is there, as carryAccounts does for sign-in:
// a restore brings photos back, not access. Shares stopped or deleted since stay gone. Every share both databases
// have is the replaced database's, whole: its epoch, key copies, name, signed roster with its seq, change number,
// memberships (state, role, grant), links and rows; only rows of photos the restored library doesn't have, and
// memberships of accounts it doesn't have, are left out. The roster is a statement the owner signed over the share's
// epoch, members with their roles and grants, and links: the server can't sign one, so the only roster that fits a
// share is the one signed with that very state, and the replaced database's is also the newest one every device saw
// (the backup's would be a rollback to them, and could name a member removed since, or a role taken back). So a
// membership is never stronger than the replaced database's (joined there stays joined, invited stays invited, ended
// stays ended) and a role never higher. A share whose roster or epoch changed since the backup, that left something
// of the replaced database's out, or that waited for a new key there, gets a new key (needs_rotation): the owner's
// next unlock signs a roster above every one seen. The administrator's sharing switches, for the server and for each
// account, and the sharing keys people set since are the replaced database's too. Only from a replaced database that
// had sharing (docs/SHARING.md, "Restoring a backup").
func carrySharing(tx *sql.Tx) error {
	var tables, cols int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name IN ('shares','share_members','share_links','share_items')`).Scan(&tables); err != nil {
		return err
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users','prev') WHERE name IN ('sharing_off','sig_pubkey','identity_sig')`).Scan(&cols); err != nil {
		return err
	}
	if tables != 4 || cols != 3 {
		return nil
	}
	for _, q := range []string{
		// the switches: as the administrator left them (also turned on again since)
		`UPDATE main.users SET sharing_off=p.sharing_off FROM prev.users p WHERE p.id=users.id`,
		`DELETE FROM main.settings WHERE key='` + settingSharingOff + `' AND NOT EXISTS (SELECT 1 FROM prev.settings WHERE key='` + settingSharingOff + `')`,
		`INSERT INTO main.settings(key,value) SELECT key,value FROM prev.settings WHERE key='` + settingSharingOff + `'
			ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		// a sharing key replaced since (a lost or exposed one) must not come back
		`UPDATE main.users SET sig_pubkey=p.sig_pubkey, identity_sig=p.identity_sig FROM prev.users p WHERE p.id=users.id AND p.sig_pubkey<>''`,
		// shares stopped or deleted since (their members, links and rows go by the cascade)
		`DELETE FROM main.shares WHERE id NOT IN (SELECT id FROM prev.shares)`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	// the shares that get a new key: changed since the backup, waiting for one there, or not carried whole
	due, err := queryIDs(tx, `SELECT m.id FROM main.shares m JOIN prev.shares p ON p.id=m.id
		WHERE p.needs_rotation<>0 OR p.seq<>m.seq OR p.epoch<>m.epoch
		OR EXISTS (SELECT 1 FROM prev.share_members pm WHERE pm.share_id=m.id AND pm.user_id NOT IN (SELECT id FROM main.users))`)
	if err != nil {
		return err
	}
	// every share left is in both: the replaced database's state of it, whole
	shareCols, err := commonCols(tx, "shares", "epoch", "next_epoch", "rotation_id", "name_enc", "owner_wrap", "roster", "roster_sig", "seq")
	if err != nil {
		return err
	}
	set := make([]string, len(shareCols))
	for i, c := range shareCols {
		set[i] = c + "=p." + c
	}
	if _, err := tx.Exec(`UPDATE main.shares SET ` + strings.Join(set, ",") + ` FROM prev.shares p WHERE p.id=shares.id`); err != nil {
		return err
	}
	for _, t := range []struct{ table, where string }{
		{"share_members", `share_id IN (SELECT id FROM main.shares) AND user_id IN (SELECT id FROM main.users)`},
		{"share_links", `share_id IN (SELECT id FROM main.shares)`},
		{"share_items", `share_id IN (SELECT id FROM main.shares) AND item_id IN (SELECT id FROM main.items)`},
	} {
		cs, err := commonCols(tx, t.table)
		if err != nil {
			return err
		}
		var keep []string
		for _, c := range cs {
			if c != "rev" { // a row's change number is the share's, given by the trigger as it goes in
				keep = append(keep, c)
			}
		}
		list := strings.Join(keep, ",")
		if _, err := tx.Exec(`DELETE FROM main.` + t.table); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO main.` + t.table + `(` + list + `) SELECT ` + list + ` FROM prev.` + t.table + ` WHERE ` + t.where); err != nil {
			return err
		}
	}
	// the change numbers: never below the replaced database's (the cursors start a new sync epoch anyway, so the
	// tombstones of the swap above are of no use); the new keys due, and only those (the swap's deletes set it on all)
	for _, q := range []string{
		`UPDATE main.shares SET rev=MAX(shares.rev, p.rev) FROM prev.shares p WHERE p.id=shares.id`,
		`DELETE FROM main.share_tombstones`,
		`UPDATE main.shares SET tomb_floor=rev, needs_rotation=0`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	for _, id := range due {
		if _, err := tx.Exec(`UPDATE main.shares SET needs_rotation=1 WHERE id=?`, id); err != nil {
			return err
		}
	}
	// comments and hearts in the shares (comments.go)
	if err := carryComments(tx); err != nil {
		return err
	}
	// the sharing notices name the other person (actor); older replaced databases have none
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('notices','prev') WHERE name='actor'`).Scan(&cols); err != nil {
		return err
	}
	if cols == 1 {
		if _, err := tx.Exec(`UPDATE main.notices SET actor=p.actor FROM prev.notices p WHERE p.id=notices.id AND p.user_id=notices.user_id`); err != nil {
			return err
		}
	}
	return nil
}

// commonCols lists the columns of a table that both the restored database and the replaced one have (a replaced
// database of an older version may lack some: those keep the restored schema's default), in the restored one's order;
// only of `only`, if given.
func commonCols(tx *sql.Tx, table string, only ...string) ([]string, error) {
	rows, err := tx.Query(`SELECT m.name FROM pragma_table_info(?,'main') m WHERE m.name IN (SELECT name FROM pragma_table_info(?,'prev')) ORDER BY m.cid`, table, table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var c string
		if err := rows.Scan(&c); err != nil {
			return nil, err
		}
		if len(only) == 0 || slices.Contains(only, c) {
			out = append(out, c)
		}
	}
	return out, rows.Err()
}

func queryIDs(tx *sql.Tx, q string) ([]string, error) {
	rows, err := tx.Query(q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// checkSnapshot opens a freshly written snapshot on its own and runs SQLite's integrity check on it. Read-only and
// immutable: the check must not turn the file into a WAL database or leave -wal/-shm files next to it.
func checkSnapshot(path string) error {
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&immutable=1")
	if err != nil {
		return err
	}
	defer db.Close()
	var res string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&res); err != nil {
		return err
	}
	if res != "ok" {
		return fmt.Errorf("integrity check of the snapshot: %s", res)
	}
	var tables int // an empty file passes the integrity check too
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('users','items')`).Scan(&tables); err != nil {
		return err
	}
	if tables != 2 {
		return fmt.Errorf("the snapshot holds no library")
	}
	return nil
}

func copyFile(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(to, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	return dst.Close()
}

type checkResult struct {
	Integrity    string
	Users        int
	Items        int
	Trashed      int
	BlobDirs     int
	MissingBlobs []string // ready items whose files are not all on disk
}

// runCheck verifies the database and that every finished item's segment files exist.
func runCheck(dataDir string) (*checkResult, error) {
	db, err := openDB(filepath.Join(dataDir, "app.db"))
	if err != nil {
		return nil, err
	}
	defer db.Close()
	return checkDB(db, dataDir)
}

func checkDB(db *sql.DB, dataDir string) (*checkResult, error) {
	r := &checkResult{}
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&r.Integrity); err != nil {
		return nil, err
	}
	db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&r.Users)
	db.QueryRow(`SELECT COUNT(*) FROM items WHERE state='ready' AND trashed_at IS NULL`).Scan(&r.Items)
	db.QueryRow(`SELECT COUNT(*) FROM items WHERE state='ready' AND trashed_at IS NOT NULL`).Scan(&r.Trashed)
	rows, err := db.Query(`SELECT id, segment_count FROM items WHERE state='ready'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var n int
		if rows.Scan(&id, &n) != nil || !idRe.MatchString(id) {
			continue
		}
		r.BlobDirs++
		for i := 0; i < n; i++ {
			if _, err := os.Stat(filepath.Join(dataDir, "blobs", id[:2], id, fmt.Sprintf("seg%06d", i))); err != nil {
				r.MissingBlobs = append(r.MissingBlobs, id)
				break
			}
		}
	}
	return r, nil
}

func printCheck(r *checkResult) {
	fmt.Printf("integrity: %s\nusers: %d\nitems: %d (+%d in trash)\nitems with missing files: %d\n", r.Integrity, r.Users, r.Items, r.Trashed, len(r.MissingBlobs))
	for _, id := range r.MissingBlobs {
		fmt.Println("  missing files for item", id)
	}
}
