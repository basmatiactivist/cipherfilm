package main

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin','user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  kdf TEXT NOT NULL,
  auth_hash TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  wrapped_master_pw TEXT NOT NULL,
  wrapped_master_recovery TEXT NOT NULL,
  wrapped_privkey TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  quota_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  pub TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
-- sessions signed out from another device: such a device is told so (X-CF-Session: revoked) and deletes its data
CREATE TABLE IF NOT EXISTS revoked_sessions (
  id_hash TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('image','video','other')),
  state TEXT NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading','ready')),
  size_bytes INTEGER NOT NULL,
  segment_count INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL DEFAULT 0,
  wrapped_item_key TEXT,
  meta_enc TEXT,
  has_thumb INTEGER NOT NULL DEFAULT 0,
  has_preview INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  trashed_at INTEGER
);
CREATE INDEX IF NOT EXISTS items_user ON items(user_id, state);
-- the library list's order, so a page doesn't sort the whole library first (and the trash's)
CREATE INDEX IF NOT EXISTS items_list ON items(user_id, state, created_at DESC, id);
CREATE INDEX IF NOT EXISTS items_trash ON items(user_id, trashed_at DESC, id);
CREATE TABLE IF NOT EXISTS segments (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (item_id, n)
);
CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS albums_user ON albums(user_id);
CREATE TABLE IF NOT EXISTS album_items (
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (album_id, item_id)
);
CREATE TABLE IF NOT EXISTS item_index (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model TEXT NOT NULL DEFAULT '',
  data_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, model)
);
CREATE INDEX IF NOT EXISTS item_index_user ON item_index(user_id, updated_at, item_id);
CREATE TABLE IF NOT EXISTS user_blobs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  data_enc TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);
CREATE TABLE IF NOT EXISTS setup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash TEXT NOT NULL
);
-- two-step sign-in (twofactor.go): one row per unused recovery code, keyed HMAC of the code; a used one is deleted
CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);
-- passkeys (passkeys.go), a second step instead of a code: cred_id is the credential id (base64url), rp_id the name it
-- was made for, cred the credential record sealed under a key derived from the server's secret file
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cred_id TEXT NOT NULL UNIQUE,
  rp_id TEXT NOT NULL,
  cred TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id, rp_id);
-- passkeys that sign in and unlock without the password (signinpasskeys.go), apart from those of two-step sign-in:
-- as passkeys above, plus the master key wrapped under a key from the passkey's PRF output (docs/CRYPTO.md), which
-- only the client can open
CREATE TABLE IF NOT EXISTS signin_passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cred_id TEXT NOT NULL UNIQUE,
  rp_id TEXT NOT NULL,
  cred TEXT NOT NULL,
  name TEXT NOT NULL,
  salt_v INTEGER NOT NULL,
  wrapped TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS signin_passkeys_user ON signin_passkeys(user_id, rp_id);
-- what the person's devices show once (notices.go): a new sign-in, two-step sign-in turned off by an admin, a password
-- step without a right code; kind is checked in notices.go (a CHECK here would need a table rebuild for every new one)
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  device TEXT NOT NULL DEFAULT '',
  session_pub TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS notices_user ON notices(user_id, id);
-- a change to two-step sign-in or a new recovery key is dismissed per device: the sessions that dismissed it
-- (notices.go), so one held by whoever made the change can't take it down on the person's other devices
-- an account's link to its account at the single sign-on identity provider (sso.go): one per account, and one
-- account per (issuer, subject), never by e-mail
CREATE TABLE IF NOT EXISTS sso_links (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  linked_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE (issuer, subject)
);
CREATE TABLE IF NOT EXISTS notice_dismissals (
  notice_id INTEGER NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
  session_pub TEXT NOT NULL,
  PRIMARY KEY (notice_id, session_pub)
);
`

func openDB(path string) (*sql.DB, error) {
	// _txlock=immediate: a transaction takes the write lock when it begins and waits for it (busy_timeout), instead
	// of failing with "database is locked" when it first reads and then writes while another write is going on
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)&_txlock=immediate", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	// shared albums and share links (shares.go): tables, columns and triggers; after migrate, before the usage
	// counter's triggers, which count the share rows
	if err := migrateSharing(db); err != nil {
		db.Close()
		return nil, err
	}
	// list pages read only their own rows (items.go listItems, index.go listIndex): the library alone (finished, not
	// in the trash) in its order, and one model's index entries in theirs. After migrate, which gives item_index its
	// model.
	if _, err := db.Exec(`CREATE INDEX IF NOT EXISTS items_lib ON items(user_id, created_at DESC, id) WHERE state='ready' AND trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS item_index_model ON item_index(user_id, model, updated_at, item_id);`); err != nil {
		db.Close()
		return nil, err
	}
	// the incremental lists' change numbers, tombstones and triggers (since.go): after migrate, which they build on
	if err := migrateSync(db); err != nil {
		db.Close()
		return nil, err
	}
	if err := migrateAlbumSync(db); err != nil { // the same for albums (albumsince.go)
		db.Close()
		return nil, err
	}
	// the per-account storage counter and its triggers (usage.go): after migrate, which may rebuild item_index
	if err := migrateUsage(db); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// migrate adds columns introduced after the first release. SQLite has no "ADD COLUMN IF NOT EXISTS".
func migrate(db *sql.DB) error {
	have := map[string]bool{}
	rows, err := db.Query(`PRAGMA table_info(items)`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt sql.NullString
		if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil {
			have[name] = true
		}
	}
	rows.Close()
	// items.aux_ver: counts replacements of a finished item's thumbnail or preview (items.go replaceAux), so the change
	// list (since.go) shows the item again even when has_thumb/has_preview stay 1; adding it rewrites nothing
	for _, col := range []string{"thumb_bytes", "preview_bytes", "favorite", "aux_ver"} {
		if !have[col] {
			if _, err := db.Exec(`ALTER TABLE items ADD COLUMN ` + col + ` INTEGER NOT NULL DEFAULT 0`); err != nil {
				return err
			}
		}
	}
	// users.last_login_at: when the person last signed in (the server sees this anyway)
	urows, err := db.Query(`PRAGMA table_info(users)`)
	if err != nil {
		return err
	}
	userCols := map[string]bool{}
	for urows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt sql.NullString
		if urows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil {
			userCols[name] = true
		}
	}
	urows.Close()
	// users.nsfw: the admin allows this person search of explicit content (search results unfiltered); off by default
	for _, col := range []string{"last_login_at", "nsfw"} {
		if !userCols[col] {
			if _, err := db.Exec(`ALTER TABLE users ADD COLUMN ` + col + ` INTEGER NOT NULL DEFAULT 0`); err != nil {
				return err
			}
		}
	}
	// users.device_idle_days: how long a device may go unused before it is signed out, the person's choice of 7, 14
	// or 30 days (sessions.go idleLimit)
	if !userCols["device_idle_days"] {
		if _, err := db.Exec(`ALTER TABLE users ADD COLUMN device_idle_days INTEGER NOT NULL DEFAULT 30`); err != nil {
			return err
		}
	}
	// invites.quota_bytes: storage limit chosen when inviting (NULL = the server default)
	irows, err := db.Query(`PRAGMA table_info(invites)`)
	if err != nil {
		return err
	}
	hasInvQuota := false
	for irows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt sql.NullString
		if irows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == "quota_bytes" {
			hasInvQuota = true
		}
	}
	irows.Close()
	if !hasInvQuota {
		if _, err := db.Exec(`ALTER TABLE invites ADD COLUMN quota_bytes INTEGER`); err != nil {
			return err
		}
	}
	// invites.created_session: the session (pub id) that made the invite; signing that session out, or the creator's
	// password change from another one, ends the invite ('' for older ones and the server console's)
	if invCols, err := tableCols(db, "invites"); err != nil {
		return err
	} else if !invCols["created_session"] {
		if _, err := db.Exec(`ALTER TABLE invites ADD COLUMN created_session TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	// users.indexer: the one device (session pub id) that computes the search index; the others only read it
	if !userCols["indexer"] {
		if _, err := db.Exec(`ALTER TABLE users ADD COLUMN indexer TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	// two-step sign-in (twofactor.go): totp_secret is the authenticator secret while it is on, totp_pending one shown
	// but not yet confirmed with a code (both encrypted under a key derived from the server's secret file, '' = none),
	// totp_last the last time step a code was accepted for (a code is never accepted twice)
	for _, col := range []string{"totp_secret", "totp_pending"} {
		if !userCols[col] {
			if _, err := db.Exec(`ALTER TABLE users ADD COLUMN ` + col + ` TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
		}
	}
	if !userCols["totp_last"] {
		if _, err := db.Exec(`ALTER TABLE users ADD COLUMN totp_last INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	// sessions.pub: an id for the device list that is not the cookie's hash; sessions.device: what the device calls itself
	scols, err := tableCols(db, "sessions")
	if err != nil {
		return err
	}
	for _, col := range []string{"pub", "device"} {
		if !scols[col] {
			if _, err := db.Exec(`ALTER TABLE sessions ADD COLUMN ` + col + ` TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
		}
	}
	// sessions.last_upload_at: when the device last finished an upload (storage.go, the backup overview); only the
	// newest time, never which items
	if !scols["last_upload_at"] {
		if _, err := db.Exec(`ALTER TABLE sessions ADD COLUMN last_upload_at INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	// sessions.app_version: the Android app's version as it says (X-CF-App, appversion.go), for oldAndroidApps
	if !scols["app_version"] {
		if _, err := db.Exec(`ALTER TABLE sessions ADD COLUMN app_version TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	// revoked_sessions.reason: why the session was ended from another device (revokeReason*), told to that device with
	// X-CF-Session-Reason; '' for a sign-out from Account › Devices and for every session ended before 2.18
	rcols, err := tableCols(db, "revoked_sessions")
	if err != nil {
		return err
	}
	if !rcols["reason"] {
		if _, err := db.Exec(`ALTER TABLE revoked_sessions ADD COLUMN reason TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	// sessions.signin_key: the sign-in passkey (signin_passkeys.id) a session was started with, '' for a password
	// sign-in; removing that passkey ends the session (signinDelete)
	if !scols["signin_key"] {
		if _, err := db.Exec(`ALTER TABLE sessions ADD COLUMN signin_key TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	// users.device_epoch: part of the device cookie (device.go); signing a device out from another one moves it on,
	// so the cookies of browsers signed out that way no longer count as known
	if !userCols["device_epoch"] {
		if _, err := db.Exec(`ALTER TABLE users ADD COLUMN device_epoch INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	// users.recovery_made_by, recovery_made_on: the session (pub) that made the account's current recovery key and the
	// device's label, '' when it came with the account or a recovery; a password change from another session tells
	// that device the key is still valid (changePassword)
	for _, col := range []string{"recovery_made_by", "recovery_made_on"} {
		if !userCols[col] {
			if _, err := db.Exec(`ALTER TABLE users ADD COLUMN ` + col + ` TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
		}
	}
	// users.kem_pubkey: the account's X-Wing public key (docs/CRYPTO.md, sealed blobs version 3), derived from the master
	// key by the clients and set by them (PUT /api/me/kem-pubkey); '' until one has
	if !userCols["kem_pubkey"] {
		if _, err := db.Exec(`ALTER TABLE users ADD COLUMN kem_pubkey TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	if _, err := db.Exec(`UPDATE sessions SET pub=lower(hex(randomblob(12))) WHERE pub=''`); err != nil {
		return err
	}
	if _, err := db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS sessions_pub ON sessions(pub)`); err != nil {
		return err
	}
	if err := migrateNotices(db); err != nil {
		return err
	}
	if err := migrateSigninPasskeys(db); err != nil {
		return err
	}
	// item_index.model: one entry per item and model family, so entries of two models didn't overwrite each other
	// (before 1.9.0 an item had one entry; those keep the family ''). Now only LAION's are written (index.go).
	icols, err := tableCols(db, "item_index")
	if err != nil {
		return err
	}
	if !icols["model"] {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		for _, q := range []string{
			`CREATE TABLE item_index_m (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model TEXT NOT NULL DEFAULT '',
  data_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, model)
)`,
			`INSERT INTO item_index_m(item_id,user_id,model,data_enc,updated_at) SELECT item_id,user_id,'',data_enc,updated_at FROM item_index`,
			`DROP TABLE item_index`,
			`ALTER TABLE item_index_m RENAME TO item_index`,
			`CREATE INDEX IF NOT EXISTS item_index_user ON item_index(user_id, updated_at, item_id)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// migrateSigninPasskeys moves 2.12.0's unlocks (a second-step passkey that could also sign in and unlock alone, in
// passkey_unlock) to the sign-in passkeys: the same credential and copy, so they keep working; the passkey stays a
// second step as well. Once the old table is gone it does nothing.
func migrateSigninPasskeys(db *sql.DB) error {
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='passkey_unlock'`).Scan(&n); err != nil || n == 0 {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		`INSERT OR IGNORE INTO signin_passkeys(id,user_id,cred_id,rp_id,cred,name,salt_v,wrapped,created_at,last_used_at)
			SELECT p.id,p.user_id,p.cred_id,p.rp_id,p.cred,p.name,k.salt_v,k.wrapped,k.created_at,p.last_used_at
			FROM passkey_unlock k JOIN passkeys p ON p.id=k.passkey_id AND p.user_id=k.user_id`,
		`DROP TABLE passkey_unlock`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// migrateNotices rebuilds the notices table of 2.5.0's development versions without the CHECK on kind, so a new kind
// (password_used) can be stored; the rows and the AUTOINCREMENT counter are kept (the apps remember dismissed ids, so
// an id must never come again). Once rebuilt, it finds no CHECK and does nothing.
func migrateNotices(db *sql.DB) error {
	var def string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='notices'`).Scan(&def); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	}
	if !strings.Contains(strings.ToUpper(def), "CHECK") {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var seq int64
	scanned(tx.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM sqlite_sequence WHERE name='notices'`).Scan(&seq))
	for _, q := range []string{
		`DROP TABLE IF EXISTS notices_new`,
		`CREATE TABLE notices_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  device TEXT NOT NULL DEFAULT '',
  session_pub TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0
)`,
		`INSERT INTO notices_new(id,user_id,kind,device,session_pub,at,dismissed) SELECT id,user_id,kind,device,session_pub,at,dismissed FROM notices`,
		`DROP TABLE notices`,
		`ALTER TABLE notices_new RENAME TO notices`,
		`CREATE INDEX IF NOT EXISTS notices_user ON notices(user_id, id)`,
		`DELETE FROM sqlite_sequence WHERE name='notices'`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`INSERT INTO sqlite_sequence(name,seq) SELECT 'notices', MAX(?, COALESCE((SELECT MAX(id) FROM notices),0))`, seq); err != nil {
		return err
	}
	return tx.Commit()
}

// isUniqueViolation: err is SQLite refusing a row whose unique key (a UNIQUE column or the primary key) another row
// has already, for an answer such as "already exists" instead of a server error.
func isUniqueViolation(err error) bool {
	var se *sqlite.Error
	if !errors.As(err, &se) {
		return false
	}
	return se.Code() == sqlite3.SQLITE_CONSTRAINT_UNIQUE || se.Code() == sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY
}

// dbtx is what *sql.DB and *sql.Tx have in common, for code that runs in a transaction or outside one.
type dbtx interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

// queryCol runs a query of one column and returns its values in order (an empty list, not nil, when there are none).
func queryCol[T any](q dbtx, query string, args ...any) ([]T, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		var v T
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func tableCols(db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	have := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt sql.NullString
		if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil {
			have[name] = true
		}
	}
	return have, rows.Err()
}
