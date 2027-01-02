package main

import (
	"database/sql"
	"fmt"
	"hash/fnv"
	"net/http"
	"sync"
)

// users.used_bytes is the storage an account takes (usedBytesSQL), kept up to date by the triggers below in the same
// statement, and so the same transaction, as every change of items.stored_bytes, item_index.data_enc and
// user_blobs.data_enc, whichever code path makes it (including deletions by a foreign key cascade). A quota check then
// reads one row instead of summing the whole library on every upload request, so one account's large library costs
// other accounts nothing.
//
// The triggers are made anew and the counters recomputed from the full sums at every start: a changed definition
// takes effect with the next version, a table rebuilt by a migration (which drops its triggers) gets them back, and a
// counter can never stay off.
var usageTriggers = []string{
	`DROP TRIGGER IF EXISTS usage_items_ins`,
	`DROP TRIGGER IF EXISTS usage_items_upd`,
	`DROP TRIGGER IF EXISTS usage_items_del`,
	`DROP TRIGGER IF EXISTS usage_index_ins`,
	`DROP TRIGGER IF EXISTS usage_index_upd`,
	`DROP TRIGGER IF EXISTS usage_index_del`,
	`DROP TRIGGER IF EXISTS usage_blobs_ins`,
	`DROP TRIGGER IF EXISTS usage_blobs_upd`,
	`DROP TRIGGER IF EXISTS usage_blobs_del`,
	`DROP TRIGGER IF EXISTS split_items_ins`,
	`DROP TRIGGER IF EXISTS split_items_upd`,
	`DROP TRIGGER IF EXISTS split_items_del`,
	`CREATE TRIGGER split_items_ins AFTER INSERT ON items BEGIN ` + splitChange("NEW", "+") + ` END`,
	`CREATE TRIGGER split_items_upd AFTER UPDATE OF stored_bytes,thumb_bytes,preview_bytes,kind,state,user_id ON items
BEGIN ` + splitChange("OLD", "-") + splitChange("NEW", "+") + ` END`,
	`CREATE TRIGGER split_items_del AFTER DELETE ON items BEGIN ` + splitChange("OLD", "-") + ` END`,
	`CREATE TRIGGER usage_items_ins AFTER INSERT ON items WHEN NEW.stored_bytes<>0
BEGIN UPDATE users SET used_bytes=used_bytes+NEW.stored_bytes WHERE id=NEW.user_id; END`,
	// items.share_bytes is what the item's rows in shares take (share_schema.go keeps it): counted with the item
	`CREATE TRIGGER usage_items_upd AFTER UPDATE OF stored_bytes,user_id,share_bytes ON items
WHEN OLD.stored_bytes IS NOT NEW.stored_bytes OR OLD.user_id IS NOT NEW.user_id OR OLD.share_bytes IS NOT NEW.share_bytes
BEGIN
  UPDATE users SET used_bytes=used_bytes-OLD.stored_bytes-OLD.share_bytes WHERE id=OLD.user_id;
  UPDATE users SET used_bytes=used_bytes+NEW.stored_bytes+NEW.share_bytes WHERE id=NEW.user_id;
END`,
	`CREATE TRIGGER usage_items_del AFTER DELETE ON items WHEN OLD.stored_bytes<>0 OR OLD.share_bytes<>0
BEGIN UPDATE users SET used_bytes=used_bytes-OLD.stored_bytes-OLD.share_bytes WHERE id=OLD.user_id; END`,
	`CREATE TRIGGER usage_index_ins AFTER INSERT ON item_index
BEGIN UPDATE users SET used_bytes=used_bytes+LENGTH(NEW.data_enc) WHERE id=NEW.user_id; END`,
	`CREATE TRIGGER usage_index_upd AFTER UPDATE OF data_enc,user_id ON item_index
BEGIN
  UPDATE users SET used_bytes=used_bytes-LENGTH(OLD.data_enc) WHERE id=OLD.user_id;
  UPDATE users SET used_bytes=used_bytes+LENGTH(NEW.data_enc) WHERE id=NEW.user_id;
END`,
	`CREATE TRIGGER usage_index_del AFTER DELETE ON item_index
BEGIN UPDATE users SET used_bytes=used_bytes-LENGTH(OLD.data_enc) WHERE id=OLD.user_id; END`,
	`CREATE TRIGGER usage_blobs_ins AFTER INSERT ON user_blobs
BEGIN UPDATE users SET used_bytes=used_bytes+LENGTH(NEW.data_enc) WHERE id=NEW.user_id; END`,
	`CREATE TRIGGER usage_blobs_upd AFTER UPDATE OF data_enc,user_id ON user_blobs
BEGIN
  UPDATE users SET used_bytes=used_bytes-LENGTH(OLD.data_enc) WHERE id=OLD.user_id;
  UPDATE users SET used_bytes=used_bytes+LENGTH(NEW.data_enc) WHERE id=NEW.user_id;
END`,
	`CREATE TRIGGER usage_blobs_del AFTER DELETE ON user_blobs
BEGIN UPDATE users SET used_bytes=used_bytes-LENGTH(OLD.data_enc) WHERE id=OLD.user_id; END`,
}

// itemShareBytesSQL is what the share rows of the item row "items" take, summed from the rows.
const itemShareBytesSQL = `(SELECT COALESCE(SUM(LENGTH(si.key_wrap)+LENGTH(si.meta_enc)+COALESCE(LENGTH(si.next_wrap),0)),0) FROM share_items si WHERE si.item_id=items.id)`

// shareRowBytes is what a share row (r: NEW, OLD or an alias) costs its item's owner.
func shareRowBytes(r string) string {
	return `(LENGTH(` + r + `.key_wrap)+LENGTH(` + r + `.meta_enc)+COALESCE(LENGTH(` + r + `.next_wrap),0))`
}

// The storage overview's split (storage.go) is kept the same way, in users.split_*: what an item's files take by its
// kind, its thumbnail and preview apart, and the number of finished items. The overview then reads one row too, so
// asking for it again and again costs the same for a large library as for a small one.
var splitCols = []string{"split_photos", "split_videos", "split_other", "split_aux", "ready_items"}

// itemAuxSQL is what an item's thumbnail and preview take of its stored_bytes, with the disk blocks they fill up
// (blockSlack). Items finished before thumb_bytes/preview_bytes existed have 0 there, so their small files count as
// the original: the split is close, the total exact.
func itemAuxSQL(r string) string {
	return fmt.Sprintf(`MIN(%[1]s.stored_bytes, %[1]s.thumb_bytes+(%[2]d-%[1]s.thumb_bytes%%%[2]d)%%%[2]d + %[1]s.preview_bytes+(%[2]d-%[1]s.preview_bytes%%%[2]d)%%%[2]d)`, r, diskBlock)
}

// splitTerms are one item's share of each splitCols counter, in that order; r is the row (NEW, OLD or a table alias).
func splitTerms(r string) []string {
	orig := `(` + r + `.stored_bytes-` + itemAuxSQL(r) + `)`
	return []string{
		`CASE WHEN ` + r + `.kind='image' THEN ` + orig + ` ELSE 0 END`,
		`CASE WHEN ` + r + `.kind='video' THEN ` + orig + ` ELSE 0 END`,
		`CASE WHEN ` + r + `.kind IN ('image','video') THEN 0 ELSE ` + orig + ` END`,
		itemAuxSQL(r),
		`(` + r + `.state='ready')`,
	}
}

// splitChange adds (sign "+") or takes away ("-") the item row r's share of the account's split counters.
func splitChange(r, sign string) string {
	q := `UPDATE users SET `
	for i, t := range splitTerms(r) {
		if i > 0 {
			q += `, `
		}
		q += splitCols[i] + `=` + splitCols[i] + sign + `(` + t + `)`
	}
	return q + ` WHERE id=` + r + `.user_id;`
}

// migrateUsage adds users.used_bytes and the split counters, (re)makes their triggers and sets every account's counters from the full sums, all
// in one transaction (taken with the write lock, so no change slips in between).
func migrateUsage(db *sql.DB) error {
	var cols []colDef
	for _, col := range append([]string{"used_bytes"}, splitCols...) {
		cols = append(cols, colDef{col, "INTEGER NOT NULL DEFAULT 0"})
	}
	if err := ensureCols(db, "users", cols...); err != nil {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range usageTriggers {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	// each item's share rows (share_schema.go keeps items.share_bytes) from the rows themselves, before the full sums
	if _, err := tx.Exec(`UPDATE items SET share_bytes=` + itemShareBytesSQL + ` WHERE share_bytes IS NOT ` + itemShareBytesSQL); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE users SET used_bytes=` + usedBytesSQL("users.id")); err != nil {
		return err
	}
	set := ``
	for i, t := range splitTerms("it") {
		if i > 0 {
			set += `, `
		}
		set += splitCols[i] + `=(SELECT COALESCE(SUM(` + t + `),0) FROM items it WHERE it.user_id=users.id)`
	}
	if _, err := tx.Exec(`UPDATE users SET ` + set); err != nil {
		return err
	}
	return tx.Commit()
}

// usedBytesSQL is the storage an account takes: its files plus its encrypted index entries and documents, which live
// in app.db. id is the SQL expression for the account's id. It sums the whole library, so requests read the counter
// users.used_bytes instead (usage.go); this full sum sets the counter at start and serves the admin reports.
//
// An item's rows in shares (its key wrap and shared metadata, and a new wrap during a key change, docs/SHARING.md
// §6.1) count toward the item's owner, inside the items sum so the account's id appears there only once.
func usedBytesSQL(id string) string {
	return `(COALESCE((SELECT SUM(stored_bytes + COALESCE((SELECT SUM(` + shareRowBytes("si") + `) FROM share_items si WHERE si.item_id=items.id),0))
		FROM items WHERE user_id=` + id + `),0)
		+ COALESCE((SELECT SUM(LENGTH(data_enc)) FROM item_index WHERE user_id=` + id + `),0)
		+ COALESCE((SELECT SUM(LENGTH(data_enc)) FROM user_blobs WHERE user_id=` + id + `),0))`
}

func (a *App) quotaLeft(userID string) (left int64, unlimited bool) {
	var quota, used sql.NullInt64
	scanned(a.db.QueryRow(`SELECT quota_bytes, used_bytes FROM users WHERE id=?`, userID).Scan(&quota, &used)) // O(1): usage.go
	if quota.Int64 == 0 {
		return 0, true
	}
	return quota.Int64 - used.Int64, false
}

// reserveBytes holds `want` bytes of the user's quota while an upload body is being written, so concurrent
// uploads cannot all pass the quota check before any of them is counted. Call release when the upload is done
// (after stored_bytes has been updated, or on failure).
//
// The check reads the account's counter (usage.go) under a lock of that account only (one of quotaStripes), so a
// check and its reservation are one step for that account; resMu guards just the map.
func (a *App) reserveBytes(userID string, want int64) (release func(), ok bool) {
	if want <= 0 {
		return func() {}, true
	}
	acct := quotaLock(userID)
	acct.Lock()
	defer acct.Unlock()
	left, unlimited := a.quotaLeft(userID)
	a.resMu.Lock()
	defer a.resMu.Unlock()
	if !unlimited && left-a.reserved[userID] < want {
		return nil, false
	}
	a.reserved[userID] += want
	return func() {
		// under the account's lock too, so a check never sees the bytes neither stored nor reserved
		acct.Lock()
		a.resMu.Lock()
		a.reserved[userID] -= want
		if a.reserved[userID] == 0 {
			delete(a.reserved, userID)
		}
		a.resMu.Unlock()
		acct.Unlock()
	}, true
}

// roomLeft is what the account could still reserve now (a bound only: reserveBytes decides).
func (a *App) roomLeft(userID string) int64 {
	left, unlimited := a.quotaLeft(userID)
	if unlimited {
		return 1 << 62
	}
	a.resMu.Lock()
	defer a.resMu.Unlock()
	return max(0, left-a.reserved[userID])
}

// quotaStripes: per-account locks for the quota check. Accounts share a stripe only by hash; that costs nothing but
// a little waiting.
var quotaStripes [64]sync.Mutex

func quotaLock(userID string) *sync.Mutex {
	h := fnv.New32a()
	h.Write([]byte(userID))
	return &quotaStripes[h.Sum32()%uint32(len(quotaStripes))]
}

func (a *App) usage(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var quota, used int64
	scanned(a.db.QueryRow(`SELECT quota_bytes, used_bytes FROM users WHERE id=?`, u.ID).Scan(&quota, &used)) // usage.go
	writeJSON(w, 200, map[string]any{"used_bytes": used, "quota_bytes": quota, "unlimited": quota == 0})
}
