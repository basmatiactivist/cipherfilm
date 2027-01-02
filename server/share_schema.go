package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

const sharingSchema = `
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('album','selection','partner')),
  epoch INTEGER NOT NULL,
  next_epoch INTEGER,
  needs_rotation INTEGER NOT NULL DEFAULT 0,
  rotation_id TEXT,
  name_enc TEXT NOT NULL,
  owner_wrap TEXT NOT NULL,
  roster TEXT NOT NULL,
  roster_sig TEXT NOT NULL,
  seq INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  tomb_floor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner_id);
CREATE TABLE IF NOT EXISTS share_members (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('invited','joined')),
  grant_enc TEXT NOT NULL,
  invited_at INTEGER NOT NULL,
  joined_at INTEGER NOT NULL DEFAULT 0,
  role INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (share_id, user_id)
);
CREATE INDEX IF NOT EXISTS share_members_user ON share_members(user_id);
CREATE TABLE IF NOT EXISTS share_items (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  key_wrap TEXT NOT NULL,
  next_wrap TEXT,
  meta_enc TEXT NOT NULL,
  orig INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, item_id)
);
CREATE INDEX IF NOT EXISTS share_items_item ON share_items(item_id);
CREATE INDEX IF NOT EXISTS share_items_rev ON share_items(share_id, rev);
CREATE INDEX IF NOT EXISTS share_items_list ON share_items(share_id, added_at, item_id);
CREATE TABLE IF NOT EXISTS share_tombstones (
  share_id TEXT NOT NULL, rev INTEGER NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (share_id, rev, item_id)
);
CREATE INDEX IF NOT EXISTS share_tombstones_at ON share_tombstones(at);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  lookup_hash TEXT NOT NULL UNIQUE,
  access_hash TEXT NOT NULL,
  kdf TEXT NOT NULL DEFAULT '',
  wrapped_key TEXT NOT NULL,
  owner_copy TEXT NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  opens INTEGER NOT NULL DEFAULT 0,
  wrong_recent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS share_links_share ON share_links(share_id);
`

// bumpShareRows gives the share rows the condition selects (in share_items, may use NEW/OLD) their shares' next number.
const bumpShareOf = `UPDATE shares SET rev=rev+1 WHERE id=%[1]s;
  UPDATE share_items SET rev=(SELECT rev FROM shares WHERE id=%[1]s) WHERE share_id=%[1]s AND item_id=%[2]s;`

// Made anew at every start, like albumsince.go's. Every change to what a share's list shows takes the share's next
// number (shares.rev, stored in the row's rev); a row taken out leaves a tombstone. A cascade from a deleted share finds
// no share row and writes nothing; shares_tomb_del and share_tomb_user take along what is left.
var sharingTriggers = []string{
	`DROP TRIGGER IF EXISTS share_items_rev_ins`,
	`DROP TRIGGER IF EXISTS share_items_rev_upd`,
	`DROP TRIGGER IF EXISTS share_items_rev_del`,
	`DROP TRIGGER IF EXISTS items_share_rev`,
	`DROP TRIGGER IF EXISTS items_share_del`,
	`DROP TRIGGER IF EXISTS share_items_bytes_ins`,
	`DROP TRIGGER IF EXISTS share_items_bytes_upd`,
	`DROP TRIGGER IF EXISTS share_items_bytes_del`,
	`DROP TRIGGER IF EXISTS album_items_share_del`,
	`DROP TRIGGER IF EXISTS share_members_rot`,
	`DROP TRIGGER IF EXISTS share_links_rot`,
	`DROP TRIGGER IF EXISTS shares_tomb_del`,
	`DROP TRIGGER IF EXISTS share_tomb_user`,
	`CREATE TRIGGER share_items_rev_ins AFTER INSERT ON share_items BEGIN ` + fmt.Sprintf(bumpShareOf, "NEW.share_id", "NEW.item_id") + ` END`,
	`CREATE TRIGGER share_items_rev_upd AFTER UPDATE OF key_wrap,meta_enc,orig ON share_items
WHEN OLD.key_wrap IS NOT NEW.key_wrap OR OLD.meta_enc IS NOT NEW.meta_enc OR OLD.orig IS NOT NEW.orig
BEGIN ` + fmt.Sprintf(bumpShareOf, "NEW.share_id", "NEW.item_id") + ` END`,
	`CREATE TRIGGER share_items_rev_del AFTER DELETE ON share_items
BEGIN
  UPDATE shares SET rev=rev+1 WHERE id=OLD.share_id;
  INSERT OR IGNORE INTO share_tombstones(share_id,rev,item_id,at) SELECT id, rev, OLD.item_id, CAST(strftime('%s','now') AS INTEGER) FROM shares WHERE id=OLD.share_id;
END`,
	// a shared photo trashed, restored or given a new thumbnail or preview: members see it (or no longer)
	`CREATE TRIGGER items_share_rev AFTER UPDATE OF state,trashed_at,aux_ver,has_thumb,has_preview ON items
WHEN (OLD.state IS NOT NEW.state OR OLD.trashed_at IS NOT NEW.trashed_at OR OLD.aux_ver IS NOT NEW.aux_ver
  OR OLD.has_thumb IS NOT NEW.has_thumb OR OLD.has_preview IS NOT NEW.has_preview) AND EXISTS (SELECT 1 FROM share_items WHERE item_id=NEW.id)
BEGIN
  UPDATE shares SET rev=rev+1 WHERE id IN (SELECT share_id FROM share_items WHERE item_id=NEW.id);
  UPDATE share_items SET rev=(SELECT rev FROM shares WHERE id=share_items.share_id) WHERE item_id=NEW.id;
END`,
	// what an item's share rows take, kept on the item (items.share_bytes) and so counted with it toward its owner's
	// storage (usage.go); a purged item's rows go by the foreign key's cascade, and its share_bytes with the item
	`CREATE TRIGGER share_items_bytes_ins AFTER INSERT ON share_items
BEGIN UPDATE items SET share_bytes=share_bytes+` + shareRowBytes("NEW") + ` WHERE id=NEW.item_id; END`,
	`CREATE TRIGGER share_items_bytes_upd AFTER UPDATE OF key_wrap,meta_enc,next_wrap,item_id ON share_items
BEGIN
  UPDATE items SET share_bytes=share_bytes-` + shareRowBytes("OLD") + ` WHERE id=OLD.item_id;
  UPDATE items SET share_bytes=share_bytes+` + shareRowBytes("NEW") + ` WHERE id=NEW.item_id;
END`,
	`CREATE TRIGGER share_items_bytes_del AFTER DELETE ON share_items
BEGIN UPDATE items SET share_bytes=share_bytes-` + shareRowBytes("OLD") + ` WHERE id=OLD.item_id; END`,
	// an owner's 2.15.0 app taking a photo out of the shared album takes it out of the share too (§9)
	`CREATE TRIGGER album_items_share_del AFTER DELETE ON album_items
WHEN EXISTS (SELECT 1 FROM shares s JOIN items i ON i.id=OLD.item_id WHERE s.id=OLD.album_id AND s.kind='album' AND i.user_id=s.owner_id)
BEGIN DELETE FROM share_items WHERE share_id=OLD.album_id AND item_id=OLD.item_id; END`,
	// someone lost access (left, removed, account deleted, album link revoked or expired): a new epoch is due (§3.8)
	`CREATE TRIGGER share_members_rot AFTER DELETE ON share_members BEGIN UPDATE shares SET needs_rotation=1 WHERE id=OLD.share_id; END`,
	`CREATE TRIGGER share_links_rot AFTER DELETE ON share_links BEGIN UPDATE shares SET needs_rotation=1 WHERE id=OLD.share_id AND kind='album'; END`,
	`CREATE TRIGGER shares_tomb_del AFTER DELETE ON shares BEGIN DELETE FROM share_tombstones WHERE share_id=OLD.id; END`,
	`CREATE TRIGGER share_tomb_user AFTER DELETE ON users BEGIN DELETE FROM share_tombstones WHERE share_id NOT IN (SELECT id FROM shares); END`,
}

// migrateSharing adds the sharing tables and columns (§6.1); every step can run again. Run from openDB, after migrate().
func migrateSharing(db *sql.DB) error {
	if err := ensureCols(db, "users",
		colDef{"sig_pubkey", "TEXT NOT NULL DEFAULT ''"},
		colDef{"identity_sig", "TEXT NOT NULL DEFAULT ''"},
		// the administrator turned sharing off for this account (§16 decision 4)
		colDef{"sharing_off", "INTEGER NOT NULL DEFAULT 0"},
	); err != nil {
		return err
	}
	// what the item's rows in shares take (share_items_bytes_*), counted toward its owner
	if err := ensureCols(db, "items", colDef{"share_bytes", "INTEGER NOT NULL DEFAULT 0"}); err != nil {
		return err
	}
	// the other person's e-mail, for share notices
	if err := ensureCols(db, "notices", colDef{"actor", "TEXT NOT NULL DEFAULT ''"}); err != nil {
		return err
	}
	if _, err := db.Exec(sharingSchema); err != nil {
		return err
	}
	// the one new epoch under way, from its start; another start replaces it (§3.8)
	if err := ensureCols(db, "shares", colDef{"rotation_id", "TEXT"}); err != nil {
		return err
	}
	if err := migratePartnerKind(db); err != nil { // shares.kind takes 'partner' (§19)
		return err
	}
	if err := migrateSafety(db); err != nil { // blocks and reports (safety.go)
		return err
	}
	if err := migrateComments(db); err != nil { // comments and hearts in shared albums (comments.go)
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range sharingTriggers {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// migratePartnerKind lets shares.kind take 'partner' in a database made before partner sharing (§19). SQLite can't
// change a CHECK in place, so the table is made anew and its rows copied. The other sharing tables refer to it by
// name with ON DELETE CASCADE: dropping the old table with foreign keys on would delete every member, row and link,
// so this runs on a connection of its own with foreign keys off (a pragma that can't change inside a transaction),
// and checks the keys before it commits. The sharing and comment triggers are dropped first (they name the table; they are
// made anew right after).
func migratePartnerKind(db *sql.DB) error {
	var def string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='shares'`).Scan(&def); err != nil {
		return err
	}
	if strings.Contains(def, "'partner'") {
		return nil
	}
	old, err := tableCols(db, "shares")
	if err != nil {
		return err
	}
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys=OFF`); err != nil {
		return err
	}
	defer conn.ExecContext(ctx, `PRAGMA foreign_keys=ON`)
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// the comments' triggers name the table too (comments.go); migrateComments makes them anew right after
	for _, q := range append(append([]string{}, sharingTriggers...), commentTriggers...) {
		if strings.HasPrefix(q, "DROP ") {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	// the table as sharingSchema makes it (rotation_id included), under another name
	start := strings.Index(sharingSchema, "CREATE TABLE IF NOT EXISTS shares (")
	end := strings.Index(sharingSchema[start:], ");")
	create := strings.Replace(sharingSchema[start:start+end+2], "CREATE TABLE IF NOT EXISTS shares (", "CREATE TABLE shares_new (", 1)
	cols := `id,owner_id,kind,epoch,next_epoch,needs_rotation,rotation_id,name_enc,owner_wrap,roster,roster_sig,seq,rev,tomb_floor,created_at`
	steps := []string{`DROP TABLE IF EXISTS shares_new`, create}
	// a database that has the comments' columns already (migrateComments adds them) keeps their numbers
	for _, col := range []string{"crev", "ctomb_floor"} {
		if old[col] {
			steps = append(steps, `ALTER TABLE shares_new ADD COLUMN `+col+` INTEGER NOT NULL DEFAULT 0`)
			cols += "," + col
		}
	}
	for _, q := range append(steps,
		`INSERT INTO shares_new(`+cols+`) SELECT `+cols+` FROM shares`,
		`DROP TABLE shares`,
		`ALTER TABLE shares_new RENAME TO shares`,
		`CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner_id)`,
	) {
		if _, err := tx.Exec(q); err != nil {
			return fmt.Errorf("partner kind: %w", err)
		}
	}
	rows, err := tx.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	bad := rows.Next()
	rows.Close()
	if bad {
		return errors.New("partner kind: foreign keys don't hold after the copy")
	}
	return tx.Commit()
}
