package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Segment format constants; must match web/src/crypto/file.ts.
const (
	segPlain         = 4 << 20
	chunkPlain       = 64 << 10
	cipherHeader     = 24
	cipherChunkExtra = 17
	maxFileBytes     = 8 << 30
	maxThumbBytes    = 256 << 10
	maxPreviewBytes  = 3 << 20
	maxMetaBytes     = 16 << 10
	defaultUserQuota = 20 << 30
	staleUpload      = 48 * time.Hour
	maxOpenUploads   = 50
	orphanGrace      = 10 * time.Minute
	trashRetention   = 30 * 24 * time.Hour
	itemOverhead     = 4 << 10 // what a finished item costs beyond its files (database row, directory), on the quota
	diskBlock        = 4 << 10 // files take whole blocks on disk: the unused rest of each file's last block is charged
)

// blockSlack is what a file of n bytes takes on disk beyond n.
func blockSlack(n int64) int64 {
	return (diskBlock - n%diskBlock) % diskBlock
}

var idRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

func segCount(total int64) int64 {
	if total <= 0 {
		return 1
	}
	return (total + segPlain - 1) / segPlain
}

func cipherLen(p int64) int64 {
	chunks := (p + chunkPlain - 1) / chunkPlain
	if chunks < 1 {
		chunks = 1
	}
	return cipherHeader + p + chunks*cipherChunkExtra
}

// expectedSegmentLen is the exact ciphertext size the server accepts for segment n.
func expectedSegmentLen(total, n int64) int64 {
	p := int64(segPlain)
	if n == segCount(total)-1 {
		p = total - n*segPlain
	}
	return cipherLen(p)
}

func (a *App) itemRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/items", a.auth(false, a.createItem))
	m.HandleFunc("GET /api/items", a.auth(false, a.listing(a.listItems)))
	m.HandleFunc("GET /api/items/{id}/upload", a.auth(false, a.uploadState))
	m.HandleFunc("PUT /api/items/{id}/segments/{n}", a.auth(false, a.putSegment))
	m.HandleFunc("PUT /api/items/{id}/thumb", a.auth(false, a.putAux("thumb", maxThumbBytes, "has_thumb")))
	m.HandleFunc("PUT /api/items/{id}/preview", a.auth(false, a.putAux("preview", maxPreviewBytes, "has_preview")))
	m.HandleFunc("PUT /api/items/{id}/replace/thumb", a.auth(false, a.replaceAux("thumb", maxThumbBytes, "has_thumb")))
	m.HandleFunc("PUT /api/items/{id}/replace/preview", a.auth(false, a.replaceAux("preview", maxPreviewBytes, "has_preview")))
	m.HandleFunc("POST /api/items/{id}/finalize", a.auth(false, a.finalizeItem))
	m.HandleFunc("PUT /api/items/{id}/meta", a.auth(false, a.putMeta))
	m.HandleFunc("POST /api/items/{id}/rewrap", a.auth(false, a.rewrapItemKey))
	m.HandleFunc("GET /api/items/{id}/segments/{n}", a.auth(false, a.getBlob("seg")))
	m.HandleFunc("GET /api/items/{id}/thumb", a.auth(false, a.getBlob("thumb")))
	m.HandleFunc("GET /api/items/{id}/preview", a.auth(false, a.getBlob("preview")))
	m.HandleFunc("DELETE /api/items/{id}", a.auth(false, a.abortItem))
	m.HandleFunc("POST /api/items/trash", a.auth(false, a.trashItems(true)))
	m.HandleFunc("POST /api/items/restore", a.auth(false, a.trashItems(false)))
	m.HandleFunc("GET /api/trash", a.auth(false, a.listing(a.listTrash)))
	m.HandleFunc("POST /api/trash/purge", a.auth(false, a.purgeTrash))
}

// ---- blob files ----

func (a *App) itemDir(id string) (string, error) {
	return blobDir(a.dataDir, id)
}

// errItemID: an item id that isn't one (idRe); no path is built from it.
var errItemID = errors.New("invalid item id")

// blobDir is where an item's files are kept under the data directory: blobs/<first two characters of the id>/<id>.
// Callers check the id first; one that still isn't valid gets errItemID, never a path built from unchecked input.
func blobDir(dataDir, id string) (string, error) {
	if !idRe.MatchString(id) {
		return "", errItemID
	}
	return filepath.Join(dataDir, "blobs", id[:2], id), nil
}

// segName is the file name of an item's segment n.
func segName(n int64) string {
	return fmt.Sprintf("seg%06d", n)
}

// parseSeg reads a segment number from a path: a whole number from 0 to count-1.
func parseSeg(s string, count int64) (int64, bool) {
	n, err := strconv.ParseInt(s, 10, 64)
	return n, err == nil && n >= 0 && n < count
}

func (a *App) removeBlobs(id string) {
	if dir, err := a.itemDir(id); err == nil {
		os.RemoveAll(dir)
	}
}

// errBadSize: the body arrived complete but valid() rejected its length. Nothing was written.
var errBadSize = errors.New("wrong size")

// writeAtomic stores r as dir/name only if it arrives complete and valid accepts its length. It writes a temporary
// file and renames it into place, so a broken or rejected upload never replaces or removes what is already there.
func writeAtomic(dir, name string, r io.Reader, valid func(int64) bool) (int64, error) {
	tmp, n, err := writeStaged(dir, r, valid)
	if err != nil {
		return n, err
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		os.Remove(tmp)
		return 0, err
	}
	return n, nil
}

// writeStaged is writeAtomic without the rename: the caller gets the complete, valid temporary file and moves it into
// place itself (or removes it).
func writeStaged(dir string, r io.Reader, valid func(int64) bool) (string, int64, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", 0, err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return "", 0, err
	}
	n, err := io.Copy(tmp, r)
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil && !valid(n) {
		err = errBadSize
	}
	if err != nil {
		os.Remove(tmp.Name())
		return "", n, err
	}
	return tmp.Name(), n, nil
}

func (a *App) itemIDs(userID string) []string {
	out, err := queryCol[string](a.db, `SELECT id FROM items WHERE user_id=?`, userID)
	if err != nil {
		return nil
	}
	return out
}

// ---- handlers ----

type ownedItem struct {
	ID, State   string
	Size, Count int64
	Stored      int64
}

// owned loads an item only if it belongs to the signed-in user; everything else is a plain 404.
func (a *App) owned(w http.ResponseWriter, r *http.Request, u *user) (*ownedItem, bool) {
	id := r.PathValue("id")
	if !idRe.MatchString(id) {
		fail(w, 404, "not found")
		return nil, false
	}
	it := ownedItem{ID: id}
	err := a.db.QueryRow(`SELECT state,size_bytes,segment_count,stored_bytes FROM items WHERE id=? AND user_id=?`, id, u.ID).
		Scan(&it.State, &it.Size, &it.Count, &it.Stored)
	if err != nil {
		fail(w, 404, "not found")
		return nil, false
	}
	return &it, true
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

// cleanupIfGone removes blobs of an item whose row no longer exists (a write that raced with a delete).
func (a *App) cleanupIfGone(id string) {
	if a.itemGone(id) {
		a.removeBlobs(id)
	}
}

// itemGone is true only when the database positively says the item has no row. A failed query (database busy,
// I/O error) counts as "still there": deleting files of a live item can't be undone, leaving an orphan for the
// next sweep costs nothing.
func (a *App) itemGone(id string) bool {
	var n int
	if err := a.db.QueryRow(`SELECT COUNT(*) FROM items WHERE id=?`, id).Scan(&n); err != nil {
		return false
	}
	return n == 0
}

type createReq struct {
	Kind         string `json:"kind"`
	Size         int64  `json:"size"`
	SegmentCount int64  `json:"segment_count"`
}

func (a *App) createItem(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req createReq
	if !readJSON(w, r, &req) {
		return
	}
	if (req.Kind != "image" && req.Kind != "video" && req.Kind != "other") || req.Size < 0 || req.Size > maxFileBytes || req.SegmentCount != segCount(req.Size) {
		fail(w, 400, "invalid request")
		return
	}
	if a.roomLeft(u.ID) < cipherLen(req.Size) { // what in-flight uploads have reserved counts too
		fail(w, 413, "this would go over your storage limit")
		return
	}
	// the count of unfinished uploads and the new row in one statement, so a burst of creates can't all pass the count
	// before any of them is stored
	id := randID()
	res, err := a.db.Exec(`INSERT INTO items(id,user_id,kind,size_bytes,segment_count,created_at) SELECT ?,?,?,?,?,?
		WHERE (SELECT COUNT(*) FROM items WHERE user_id=? AND state='uploading') < ?`,
		id, u.ID, req.Kind, req.Size, req.SegmentCount, a.now().Unix(), u.ID, maxOpenUploads)
	if err != nil {
		serverError(w, err)
		return
	}
	if rowsAffected(res, nil) != 1 {
		fail(w, 429, "too many unfinished uploads; finish or cancel some first")
		return
	}
	writeJSON(w, 201, map[string]any{"id": id})
}

func (a *App) uploadState(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	it, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	received := []int64{}
	if got, err := queryCol[int64](a.db, `SELECT n FROM segments WHERE item_id=? ORDER BY n`, it.ID); err == nil {
		received = got
	}
	var hasThumb, hasPreview bool
	scanned(a.db.QueryRow(`SELECT has_thumb,has_preview FROM items WHERE id=?`, it.ID).Scan(&hasThumb, &hasPreview))
	writeJSON(w, 200, map[string]any{"state": it.State, "size": it.Size, "segment_count": it.Count, "received": received, "has_thumb": hasThumb, "has_preview": hasPreview})
}

func (a *App) putSegment(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	it, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	n, ok := parseSeg(r.PathValue("n"), it.Count)
	if !ok || it.State != "uploading" {
		fail(w, 400, "invalid request")
		return
	}
	want := expectedSegmentLen(it.Size, n)
	var prev int64
	scanned(a.db.QueryRow(`SELECT bytes FROM segments WHERE item_id=? AND n=?`, it.ID, n).Scan(&prev))
	// the body is staged in full next to the stored copy until it replaces it, so the whole part is reserved for
	// that time, not only what it adds: otherwise re-sends of a stored part would put files on disk beyond the quota
	release, ok := a.reserveBytes(u.ID, want)
	if !ok {
		if prev == want {
			// already stored in full (a retry after a lost answer): keep that copy, no room needed
			writeJSON(w, 200, map[string]bool{"ok": true})
			return
		}
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	bodyDeadline(w, uploadReadTime)
	r.Body = http.MaxBytesReader(w, r.Body, want+1)
	dir, err := a.itemDir(it.ID)
	if err != nil {
		serverError(w, err)
		return
	}
	got, err := writeAtomic(dir, segName(n), r.Body, func(n int64) bool { return n == want })
	if err != nil {
		// nothing was written: a copy of this segment stored by an earlier attempt stays as it is, and so does its row
		a.cleanupIfGone(it.ID)
		if errors.Is(err, errBadSize) {
			fail(w, 400, "a part has the wrong size")
		} else {
			fail(w, 400, "couldn't save the upload")
		}
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		a.cleanupIfGone(it.ID)
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	// on failure the transaction is rolled back before cleanupIfGone asks the pool for another connection: while it
	// is open it holds one connection and SQLite's write lock, and enough such waits at once would stall every request
	// the charge is the difference to what is recorded now: two uploads of the same part at once count it once
	prev = 0
	scanned(tx.QueryRow(`SELECT bytes FROM segments WHERE item_id=? AND n=?`, it.ID, n).Scan(&prev))
	if _, err := tx.Exec(`INSERT INTO segments(item_id,n,bytes) VALUES (?,?,?) ON CONFLICT(item_id,n) DO UPDATE SET bytes=excluded.bytes`, it.ID, n, got); err != nil {
		tx.Rollback()
		a.cleanupIfGone(it.ID) // the item was deleted while the body was streaming: do not leave the file behind
		serverError(w, err)
		return
	}
	res, err := tx.Exec(`UPDATE items SET stored_bytes = stored_bytes + ? WHERE id=? AND state='uploading'`, got-prev, it.ID)
	if rowsAffected(res, err) != 1 {
		tx.Rollback()
		a.cleanupIfGone(it.ID)
		fail(w, 409, "this upload is no longer open")
		return
	}
	if err := tx.Commit(); err != nil {
		a.cleanupIfGone(it.ID)
		serverError(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) putAux(name string, max int64, col string) func(http.ResponseWriter, *http.Request, *user, *session) {
	bytesCol := strings.TrimPrefix(col, "has_") + "_bytes"
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		it, ok := a.owned(w, r, u)
		if !ok {
			return
		}
		dir, err := a.itemDir(it.ID)
		if err != nil {
			serverError(w, err)
			return
		}
		if it.State != "uploading" {
			fail(w, 409, "this upload is already finished")
			return
		}
		// thumbnails and previews count toward the quota like everything else; reserve the full maximum (a
		// replacement is settled atomically below, so concurrent PUTs cannot drive the counter off)
		release, ok := a.reserveBytes(u.ID, max)
		if !ok {
			fail(w, 413, "this would go over your storage limit")
			return
		}
		defer release()
		bodyDeadline(w, uploadReadTime)
		r.Body = http.MaxBytesReader(w, r.Body, max+1)
		tmp, got, err := writeStaged(dir, r.Body, func(n int64) bool { return n >= 1+24+16 && n <= max })
		if err != nil { // nothing was written; an earlier thumbnail or preview stays
			a.cleanupIfGone(it.ID)
			fail(w, 400, "invalid upload")
			return
		}
		defer os.Remove(tmp) // a no-op once it has been renamed
		// counted first, moved into place only if the count went through: once the upload is finalized (or gone), the
		// body must not land on disk without being charged. auxMu keeps each count paired with its own file.
		a.auxMu.Lock()
		defer a.auxMu.Unlock()
		res, err := a.db.Exec(`UPDATE items SET `+col+`=1, stored_bytes=MAX(0, stored_bytes-`+bytesCol+`+?), `+bytesCol+`=? WHERE id=? AND state='uploading'`, got, got, it.ID)
		if rowsAffected(res, err) != 1 {
			a.cleanupIfGone(it.ID)
			fail(w, 409, "this upload is no longer open")
			return
		}
		if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
			serverError(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}
}

// auxBytes is the size the item's thumbnail or preview counts with now. An item finished before the column existed
// has 0 there, but its file is on disk and in stored_bytes.
func (a *App) auxBytes(itemID, userID, name, bytesCol string) (int64, error) {
	var counted int64
	if err := a.db.QueryRow(`SELECT `+bytesCol+` FROM items WHERE id=? AND user_id=?`, itemID, userID).Scan(&counted); err != nil {
		return 0, err
	}
	if counted == 0 {
		dir, err := a.itemDir(itemID)
		if err != nil {
			return 0, err
		}
		if fi, err := os.Stat(filepath.Join(dir, name)); err == nil && fi.Mode().IsRegular() {
			return fi.Size(), nil
		}
	}
	return counted, nil
}

// replaceAux replaces the thumbnail or preview of a finished item: an app made new ones after the person turned or
// cropped the photo (docs/EDITING.md). The encrypted original is never touched. Only the owner's own items that are
// not in the trash; the same size checks as at upload, and the difference counts toward the storage limit (with the
// disk blocks the file takes, as finalize charged them). The other devices see the change in the change list.
func (a *App) replaceAux(name string, max int64, col string) func(http.ResponseWriter, *http.Request, *user, *session) {
	bytesCol := strings.TrimPrefix(col, "has_") + "_bytes"
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		it, ok := a.owned(w, r, u)
		if !ok {
			return
		}
		dir, err := a.itemDir(it.ID)
		if err != nil {
			serverError(w, err)
			return
		}
		if it.State != "ready" {
			fail(w, 409, "this upload isn't finished")
			return
		}
		// Room is reserved before a byte reaches the disk: the whole body, as it is staged next to the picture it
		// replaces until it takes its place (and so also whatever the new picture adds). Someone near their limit can
		// still replace a picture with one that fits in the old one's disk blocks plus what room is left; that body is
		// held in memory and written only after its growth has been reserved below, one such replacement per account
		// at a time, so neither memory nor unreserved disk grows with the number of requests.
		pre, err := a.auxBytes(it.ID, u.ID, name, bytesCol)
		if err != nil {
			fail(w, 404, "not found")
			return
		}
		reservedAmt := max + blockSlack(max)
		release, ok := a.reserveBytes(u.ID, reservedAmt)
		if !ok {
			done, free := atLimitTurn(r.Context(), u.ID)
			if !free {
				w.Header().Set("Connection", "close") // answer now, without reading the body that was not wanted
				fail(w, 429, "another replacement is still in progress")
				return
			}
			defer done()
		}
		bodyDeadline(w, uploadReadTime)
		r.Body = http.MaxBytesReader(w, r.Body, max+1)
		valid := func(n int64) bool { return n >= 1+24+16 && n <= max }
		var tmp string
		var got int64
		if ok {
			defer release()
			tmp, got, err = writeStaged(dir, r.Body, valid)
			if err != nil { // nothing was written; the earlier one stays
				a.cleanupIfGone(it.ID)
				fail(w, 400, "invalid upload")
				return
			}
		} else {
			reservedAmt = 0
			fits := min(max, pre+blockSlack(pre)+a.roomLeft(u.ID))
			body, rerr := io.ReadAll(io.LimitReader(r.Body, fits+1))
			if rerr == nil && int64(len(body)) > fits {
				fail(w, 413, "this would go over your storage limit")
				return
			}
			if rerr != nil || !valid(int64(len(body))) {
				fail(w, 400, "invalid upload")
				return
			}
			got = int64(len(body))
			if tmp, _, err = writeStaged(dir, bytes.NewReader(body), valid); err != nil {
				a.cleanupIfGone(it.ID)
				serverError(w, err)
				return
			}
		}
		defer os.Remove(tmp) // a no-op once it has been renamed
		a.auxMu.Lock()
		defer a.auxMu.Unlock()
		var counted int64
		if err := a.db.QueryRow(`SELECT `+bytesCol+` FROM items WHERE id=? AND user_id=?`, it.ID, u.ID).Scan(&counted); err != nil {
			a.cleanupIfGone(it.ID)
			fail(w, 404, "not found")
			return
		}
		// an item finished before the column existed has 0 there, but its file is on disk and in stored_bytes
		old := counted
		if old == 0 {
			if fi, err := os.Stat(filepath.Join(dir, name)); err == nil && fi.Mode().IsRegular() {
				old = fi.Size()
			}
		}
		grow := got + blockSlack(got) - old - blockSlack(old)
		if grow > reservedAmt { // the old picture changed meanwhile: reserve the rest
			more, ok := a.reserveBytes(u.ID, grow-reservedAmt)
			if !ok {
				fail(w, 413, "this would go over your storage limit")
				return
			}
			defer more()
		}
		// aux_ver moves on, so the item is in the change list even when has_thumb/has_preview were 1 already (since.go)
		res, err := a.db.Exec(`UPDATE items SET `+col+`=1, aux_ver=aux_ver+1, stored_bytes=MAX(0, stored_bytes+?), `+bytesCol+`=? WHERE id=? AND user_id=? AND state='ready' AND trashed_at IS NULL AND `+bytesCol+`=?`,
			grow, got, it.ID, u.ID, counted)
		if rowsAffected(res, err) != 1 {
			a.cleanupIfGone(it.ID)
			fail(w, 409, "the item changed meanwhile")
			return
		}
		if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
			serverError(w, err)
			return
		}
		a.changed(u.ID, tItems)
		a.pingShares(a.sharesOfItems([]string{it.ID})...) // members see the new thumbnail or preview
		writeJSON(w, 200, map[string]bool{"ok": true})
	}
}

// atLimitTurns: per account, the one replacement at a time whose body is held in memory because there wasn't room to
// reserve it (replaceAux).
var atLimitTurns sync.Map // user id -> chan struct{} (capacity 1)

// atLimitWait is how long a second such replacement waits for the first before it is turned away.
var atLimitWait = 15 * time.Second

func atLimitTurn(ctx context.Context, userID string) (done func(), ok bool) {
	v, _ := atLimitTurns.LoadOrStore(userID, make(chan struct{}, 1))
	turn := v.(chan struct{})
	t := time.NewTimer(atLimitWait)
	defer t.Stop()
	select {
	case turn <- struct{}{}:
		return func() { <-turn }, true
	case <-ctx.Done():
	case <-t.C:
	}
	return nil, false
}

// segmentsOnDisk checks every segment file of an upload before it is marked ready: a row says a part arrived, the file
// must agree. A part whose file is missing or has the wrong length loses its row (and its bytes), so the client's
// resume uploads it again instead of the app reporting a damaged file as done.
func (a *App) segmentsOnDisk(it *ownedItem) bool {
	dir, err := a.itemDir(it.ID)
	if err != nil {
		return false // not ready, and no row is touched
	}
	complete := true
	for n := int64(0); n < it.Count; n++ {
		fi, err := os.Stat(filepath.Join(dir, segName(n)))
		if err == nil && fi.Mode().IsRegular() && fi.Size() == expectedSegmentLen(it.Size, n) {
			continue
		}
		complete = false
		var bytes int64
		if a.db.QueryRow(`SELECT bytes FROM segments WHERE item_id=? AND n=?`, it.ID, n).Scan(&bytes) == nil {
			if tx, err := a.db.Begin(); err == nil {
				tx.Exec(`DELETE FROM segments WHERE item_id=? AND n=?`, it.ID, n)
				tx.Exec(`UPDATE items SET stored_bytes = MAX(0, stored_bytes - ?) WHERE id=?`, bytes, it.ID)
				tx.Commit()
			}
		}
	}
	return complete
}

type finalizeReq struct {
	WrappedItemKey string `json:"wrapped_item_key"`
	MetaEnc        string `json:"meta_enc"`
}

func (a *App) finalizeItem(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	it, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	var req finalizeReq
	if !readJSON(w, r, &req) {
		return
	}
	meta, err := b64.DecodeString(req.MetaEnc)
	if sealedV2(req.WrappedItemKey) {
		sealedV2Retired(w)
		return
	}
	badKey := !itemKeyOK(req.WrappedItemKey)
	if badKey || err != nil || len(meta) < 1+24+16 || len(meta) > maxMetaBytes {
		fail(w, 400, "invalid request")
		return
	}
	var have int64
	if err := a.db.QueryRow(`SELECT COUNT(*) FROM segments WHERE item_id=?`, it.ID).Scan(&have); err != nil {
		serverError(w, err)
		return
	}
	if have != it.Count || !a.segmentsOnDisk(it) {
		fail(w, 409, "some parts are still missing")
		return
	}
	// the encrypted metadata, the item's own overhead and the blocks its files take count toward the quota too, so
	// many tiny items cost what they take on disk
	extra := int64(len(req.MetaEnc)+len(req.WrappedItemKey)) + itemOverhead
	var thumb, preview int64
	scanned(a.db.QueryRow(`SELECT thumb_bytes,preview_bytes FROM items WHERE id=?`, it.ID).Scan(&thumb, &preview))
	extra += blockSlack(thumb) + blockSlack(preview)
	if rows, err := a.db.Query(`SELECT bytes FROM segments WHERE item_id=?`, it.ID); err == nil {
		for rows.Next() {
			var n int64
			if rows.Scan(&n) == nil {
				extra += blockSlack(n)
			}
		}
		rows.Close()
	}
	release, ok := a.reserveBytes(u.ID, extra)
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	res, err := a.db.Exec(`UPDATE items SET state='ready', wrapped_item_key=?, meta_enc=?, stored_bytes=stored_bytes+? WHERE id=? AND user_id=? AND state='uploading'`, req.WrappedItemKey, req.MetaEnc, extra, it.ID, u.ID)
	if rowsAffected(res, err) != 1 {
		fail(w, 409, "this upload is already finished")
		return
	}
	a.markUploaded(s)
	a.changed(u.ID, tItems)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// putMeta replaces a finished item's encrypted metadata: an app adds what it could only read later, such as where a
// photo was taken (docs/MAP.md). The server can't read it, as at finalize; the change reaches the other devices like
// any other (items_rev_upd). Its size counts toward the storage limit like the rest of the item.
//
// base names the metadata the change was made from: the SHA-256 (hex) of the meta_enc the app decrypted. When the
// item's metadata is no longer that one (another device changed it meanwhile), the change is refused with 409 and
// the app loads the item again, instead of writing over a change it never saw. Apps from before send no base.
func (a *App) putMeta(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	it, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	var req struct {
		MetaEnc string  `json:"meta_enc"`
		Base    *string `json:"base"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	meta, err := b64.DecodeString(req.MetaEnc)
	if err != nil || len(meta) < 1+24+16 || len(meta) > maxMetaBytes {
		fail(w, 400, "invalid request")
		return
	}
	if req.Base != nil && !sha256Hex.MatchString(*req.Base) {
		fail(w, 400, "invalid request")
		return
	}
	if it.State != "ready" {
		fail(w, 409, "this upload isn't finished")
		return
	}
	var old string
	if err := a.db.QueryRow(`SELECT COALESCE(meta_enc,'') FROM items WHERE id=? AND user_id=?`, it.ID, u.ID).Scan(&old); err != nil {
		fail(w, 404, "not found")
		return
	}
	if req.Base != nil && metaDigest(old) != *req.Base {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	grow := int64(len(req.MetaEnc) - len(old))
	release, ok := a.reserveBytes(u.ID, grow)
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	// never below 0: an item finished by a server before 2.0 has no metadata charge in stored_bytes to give back
	res, err := a.db.Exec(`UPDATE items SET meta_enc=?, stored_bytes=MAX(0, stored_bytes+?) WHERE id=? AND user_id=? AND state='ready' AND COALESCE(meta_enc,'')=?`,
		req.MetaEnc, grow, it.ID, u.ID, old)
	if rowsAffected(res, err) != 1 {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	a.changed(u.ID, tItems)
	// the owner's other devices rewrite the shared copies (docs/SHARING.md §3.6); the members' only learn of it then
	a.pingShares(a.sharesOfItems([]string{it.ID})...)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// rewrapRead runs between reading the stored key and replacing it: the tests change the key there.
var rewrapRead = func() {}

// rewrapItemKey replaces an item key sealed to a public key by the same key in another form (docs/CRYPTO.md, sealed
// blobs version 3): one sealed with version 2 (X25519 alone) by the same key wrapped again under the master key
// (version 1), which the uploading phone sends for its own uploads, or sealed again to the account's X-Wing key
// (version 3), which any unlocked client of the owner sends for the rest; one sealed with version 3 (the phone's
// background backup) only by version 1, which the uploading phone sends for its own uploads, so they don't stay
// sealed ones. The client checked that the new key opens to the same item key; the server can't, and so only ever
// lets a version-2 key be replaced by a version-1 or a version-3 key, and a version-3 key by a version-1 key: never a
// version-1 key, never anything by version 2, never version 3 by version 3. The change is made only if the key is still the one read here (a concurrent change, such as another
// device moving the same key first, answers 409), and reaches the other devices like any other (items_rev_upd). A
// version-3 key is larger: it counts toward the storage limit as at finalize (413 when it would go over).
func (a *App) rewrapItemKey(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	it, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	var req struct {
		WrappedItemKey string `json:"wrapped_item_key"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	nk, err := b64.DecodeString(req.WrappedItemKey)
	if err != nil || !((len(nk) == wrappedLen && nk[0] == 0x01) || (len(nk) == sealedV3ItemKeyLen && nk[0] == 0x03)) {
		fail(w, 400, "invalid request")
		return
	}
	if it.State != "ready" {
		fail(w, 409, "this upload isn't finished")
		return
	}
	var old string
	if err := a.db.QueryRow(`SELECT COALESCE(wrapped_item_key,'') FROM items WHERE id=? AND user_id=?`, it.ID, u.ID).Scan(&old); err != nil {
		fail(w, 404, "not found")
		return
	}
	rewrapRead()
	if cur, err := b64.DecodeString(old); err != nil || len(cur) == 0 || !(cur[0] == 0x02 || (cur[0] == 0x03 && nk[0] == 0x01)) {
		writeJSON(w, 409, map[string]string{"error": "not_sealed", "code": "not_sealed"})
		return
	}
	// a version-3 key can't be opened by Android apps before 2.15.0: while one of the account's is signed in (or one
	// that never said its version), the server refuses, whatever the client believes (docs/CRYPTO.md §3)
	if nk[0] == 0x03 && a.oldAndroidApps(u.ID) {
		writeJSON(w, 409, map[string]string{"error": "an older Android app is signed in", "code": "old_android_apps"})
		return
	}
	// the key counts toward the storage limit as at finalize: a version-1 key is smaller (nothing reserved), a
	// version-3 one larger
	grow := int64(len(req.WrappedItemKey) - len(old))
	release, ok := a.reserveBytes(u.ID, grow)
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	res, err := a.db.Exec(`UPDATE items SET wrapped_item_key=?, stored_bytes=MAX(0, stored_bytes+?) WHERE id=? AND user_id=? AND state='ready' AND wrapped_item_key=?`,
		req.WrappedItemKey, grow, it.ID, u.ID, old)
	if rowsAffected(res, err) != 1 {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	a.changed(u.ID, tItems)
	noContent(w)
}

// sha256Hex is a SHA-256 in lowercase hex, as apps send the base of a metadata change.
var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// metaDigest is how apps name a stored metadata: the SHA-256 (hex) of its meta_enc as listed.
func metaDigest(metaEnc string) string {
	d := sha256.Sum256([]byte(metaEnc))
	return hex.EncodeToString(d[:])
}

// listPage and pageBytes bound one list response, in rows and in the bytes of their encrypted fields: a library is
// fetched page by page (?after=<next of the previous page>), so its size never decides how much memory one request
// takes. listPerUser bounds how many pages of one account are built and sent at a time; more wait their turn.
// listsInAll bounds the pages of all accounts that read the database at a time: fewer than its pooled connections
// (store.go, SetMaxOpenConns(4)), so list pages, however many and however large the libraries, always leave one for
// everything else, starting with each request's session lookup. A page gives its place up when it starts sending.
var (
	// vars for the tests of paging
	listPage  = 2000
	pageBytes = 4 << 20
)

const (
	listPerUser   = 2
	listWriteTime = 5 * time.Minute
)

// listing runs a list handler in its turn (see listPerUser). A client that stops reading is cut off after
// listWriteTime, so it cannot hold its turn and its page for ever.
func (a *App) listing(h func(http.ResponseWriter, *http.Request, *user, *session)) func(http.ResponseWriter, *http.Request, *user, *session) {
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		key := u.ID
		a.listMu.Lock()
		turn := a.lists[key]
		if turn == nil {
			turn = make(chan struct{}, listPerUser)
			a.lists[key] = turn
		}
		a.listMu.Unlock()
		select {
		case turn <- struct{}{}:
			defer func() { <-turn }()
		case <-r.Context().Done():
			fail(w, 503, "busy, try again")
			return
		}
		select {
		case listsInAll <- struct{}{}:
		case <-r.Context().Done():
			fail(w, 503, "busy, try again")
			return
		}
		var once sync.Once
		free := func() { once.Do(func() { <-listsInAll }) }
		defer free()
		http.NewResponseController(w).SetWriteDeadline(time.Now().Add(listWriteTime))
		h(&freeOnWrite{ResponseWriter: w, free: free}, r, u, s)
	}
}

var listsInAll = make(chan struct{}, 3)

// freeOnWrite gives the page's place among listsInAll up when the answer starts: its database work is done then, and a
// slow reader must not keep other accounts' pages waiting.
type freeOnWrite struct {
	http.ResponseWriter
	free func()
}

func (f *freeOnWrite) WriteHeader(code int) {
	f.free()
	f.ResponseWriter.WriteHeader(code)
}

func (f *freeOnWrite) Write(b []byte) (int, error) {
	f.free()
	return f.ResponseWriter.Write(b)
}

func (f *freeOnWrite) Unwrap() http.ResponseWriter { return f.ResponseWriter }

// pageAfter reads the ?after cursor: "<timestamp>.<id>" of the last item on the previous page.
func pageAfter(r *http.Request) (ts int64, id string, has, ok bool) {
	v := r.URL.Query().Get("after")
	if v == "" {
		return 0, "", false, true
	}
	t, i, found := strings.Cut(v, ".")
	n, err := strconv.ParseInt(t, 10, 64)
	if !found || err != nil || !idRe.MatchString(i) {
		return 0, "", false, false
	}
	return n, i, true, true
}

func (a *App) listItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if r.URL.Query().Has("since") {
		left, unlimited := a.quotaLeft(u.ID)
		a.listSince(w, r, u, false, map[string]any{"quota_left": left, "unlimited": unlimited})
		return
	}
	ts, after, has, ok := pageAfter(r)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	// read before the rows: whatever changes while the pages load comes with the client's first ?since
	st, err := a.syncState(u.ID)
	if err != nil {
		serverError(w, err)
		return
	}
	// items_lib holds only the library's rows in its order, and the cursor is a range of it: a page reads its own
	// rows, not the trash or the pages before it
	q, args := `SELECT id,kind,size_bytes,segment_count,wrapped_item_key,meta_enc,has_thumb,has_preview,created_at,favorite FROM items INDEXED BY items_lib
		WHERE user_id=? AND state='ready' AND trashed_at IS NULL`, []any{u.ID}
	if has {
		q, args = q+` AND created_at <= ? AND (created_at < ? OR id > ?)`, append(args, ts, ts, after)
	}
	rows, err := a.db.QueryContext(r.Context(), q+` ORDER BY created_at DESC, id LIMIT ?`, append(args, listPage)...)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	next := ""
	sent := 0 // bytes of encrypted fields on this page
	for sent < pageBytes && rows.Next() {
		var id, kind, key, meta string
		var size, count, created int64
		var th, pv, fav bool
		if rows.Scan(&id, &kind, &size, &count, &key, &meta, &th, &pv, &created, &fav) == nil {
			out = append(out, map[string]any{"id": id, "kind": kind, "size": size, "segment_count": count, "wrapped_item_key": key, "meta_enc": meta, "has_thumb": th, "has_preview": pv, "created_at": created, "favorite": fav})
			next = fmt.Sprintf("%d.%s", created, id)
			sent += len(key) + len(meta)
		}
	}
	if !donePage(w, rows) {
		return
	}
	if len(out) < listPage && sent < pageBytes {
		next = ""
	}
	var left int64
	var unlimited bool
	left, unlimited = a.quotaLeft(u.ID)
	writeJSON(w, 200, map[string]any{"items": out, "next": next, "quota_left": left, "unlimited": unlimited, "cursor": st.cursor(st.rev)})
}

// donePage ends the reading of a list page. A page cut at pageBytes leaves rows unread, and open rows keep one of
// the few pooled database connections: it goes back before any further query and before the (possibly slow) write.
func donePage(w http.ResponseWriter, rows *sql.Rows) bool {
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, err)
		return false
	}
	return true
}

func (a *App) getBlob(kind string) func(http.ResponseWriter, *http.Request, *user, *session) {
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		it, ok := a.owned(w, r, u)
		if !ok {
			return
		}
		dir, err := a.itemDir(it.ID)
		if err != nil {
			serverError(w, err)
			return
		}
		name := kind
		if kind == "seg" {
			n, ok := parseSeg(r.PathValue("n"), it.Count)
			if !ok {
				fail(w, 404, "not found")
				return
			}
			name = segName(n)
		}
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			fail(w, 404, "not found")
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Cache-Control", "no-store")
		http.ServeContent(w, r, "", time.Time{}, f)
	}
}

// abortItem discards an unfinished upload. (Finished items are removed through the trash, from M6.)
func (a *App) abortItem(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	it, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	if it.State != "uploading" {
		fail(w, 409, "only unfinished uploads can be discarded")
		return
	}
	// only while still unfinished: an upload finalized meanwhile goes through the trash like any other item
	res, err := a.db.Exec(`DELETE FROM items WHERE id=? AND user_id=? AND state='uploading'`, it.ID, u.ID)
	if rowsAffected(res, err) != 1 {
		fail(w, 409, "only unfinished uploads can be discarded")
		return
	}
	a.removeBlobs(it.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// janitor removes abandoned uploads and other leftovers past their time (expired trash, tombstones, old notices).
func (a *App) janitor() {
	a.sweepTemps(a.now())
	for {
		a.sweepStale()
		a.purgeExpiredTrash()
		a.pruneTombstones()
		a.pruneAlbumTombstones()
		a.sweepOrphans()
		a.pruneNotices()
		a.pruneLinks()
		a.pruneShareTombstones()
		a.pruneCommentTombs()
		time.Sleep(time.Hour)
	}
}

func (a *App) sweepStale() {
	cutoff := a.now().Add(-staleUpload).Unix()
	ids, err := queryCol[string](a.db, `SELECT id FROM items WHERE state='uploading' AND created_at < ?`, cutoff)
	if err != nil {
		return
	}
	for _, id := range ids {
		// the condition again, in the delete itself: the upload may have been finalized since the select
		res, err := a.db.Exec(`DELETE FROM items WHERE id=? AND state='uploading' AND created_at < ?`, id, cutoff)
		if rowsAffected(res, err) == 1 {
			a.removeBlobs(id)
		}
	}
	if len(ids) > 0 {
		log.Printf("removed %d abandoned uploads", len(ids))
	}
}

// ---- trash ----

type idsReq struct {
	ItemIDs []string `json:"item_ids"`
}

func validIDs(ids []string) bool {
	if len(ids) == 0 || len(ids) > maxAlbumBatch {
		return false
	}
	for _, id := range ids {
		if !idRe.MatchString(id) {
			return false
		}
	}
	return true
}

// trashItems moves the caller's items into the trash (or restores them). Trashed items keep counting toward the quota.
func (a *App) trashItems(toTrash bool) func(http.ResponseWriter, *http.Request, *user, *session) {
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		var req idsReq
		if !readJSON(w, r, &req) || !validIDs(req.ItemIDs) {
			fail(w, 400, "invalid request")
			return
		}
		tx, err := a.db.BeginTx(r.Context(), nil)
		if err != nil {
			serverError(w, err)
			return
		}
		defer tx.Rollback()
		for _, id := range req.ItemIDs {
			var res sql.Result
			if toTrash {
				res, err = tx.Exec(`UPDATE items SET trashed_at=? WHERE id=? AND user_id=? AND state='ready' AND trashed_at IS NULL`, a.now().Unix(), id, u.ID)
			} else {
				res, err = tx.Exec(`UPDATE items SET trashed_at=NULL WHERE id=? AND user_id=? AND state='ready' AND trashed_at IS NOT NULL`, id, u.ID)
			}
			if rowsAffected(res, err) != 1 {
				fail(w, 404, "not found")
				return
			}
		}
		if err := tx.Commit(); err != nil {
			serverError(w, err)
			return
		}
		// albums list only what is not in the trash; nor do shares (docs/SHARING.md §3.5)
		a.changed(u.ID, tItems|tTrash|tAlbums)
		a.pingShares(a.sharesOfItems(req.ItemIDs)...)
		writeJSON(w, 200, map[string]bool{"ok": true})
	}
}

func (a *App) listTrash(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	days := int(trashRetention.Hours() / 24)
	if r.URL.Query().Has("since") {
		a.listSince(w, r, u, true, map[string]any{"retention_days": days})
		return
	}
	ts, after, has, ok := pageAfter(r)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	st, err := a.syncState(u.ID)
	if err != nil {
		serverError(w, err)
		return
	}
	q, args := `SELECT id,kind,size_bytes,segment_count,wrapped_item_key,meta_enc,has_thumb,has_preview,created_at,trashed_at FROM items WHERE user_id=? AND state='ready' AND trashed_at IS NOT NULL`, []any{u.ID}
	if has {
		q, args = q+` AND (trashed_at < ? OR (trashed_at = ? AND id > ?))`, append(args, ts, ts, after)
	}
	rows, err := a.db.QueryContext(r.Context(), q+` ORDER BY trashed_at DESC, id LIMIT ?`, append(args, listPage)...)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	next := ""
	sent := 0 // bytes of encrypted fields on this page
	for sent < pageBytes && rows.Next() {
		var id, kind, key, meta string
		var size, count, created, trashed int64
		var th, pv bool
		if rows.Scan(&id, &kind, &size, &count, &key, &meta, &th, &pv, &created, &trashed) == nil {
			out = append(out, map[string]any{"id": id, "kind": kind, "size": size, "segment_count": count, "wrapped_item_key": key, "meta_enc": meta, "has_thumb": th, "has_preview": pv, "created_at": created, "trashed_at": trashed, "purge_at": trashed + int64(trashRetention.Seconds())})
			next = fmt.Sprintf("%d.%s", trashed, id)
			sent += len(key) + len(meta)
		}
	}
	if !donePage(w, rows) {
		return
	}
	if len(out) < listPage && sent < pageBytes {
		next = ""
	}
	writeJSON(w, 200, map[string]any{"items": out, "next": next, "retention_days": days, "cursor": st.cursor(st.rev)})
}

// purgeTrash permanently deletes the given trashed items, blobs included. There is no "everything" form: the client
// names what it showed, so an empty or stale selection can never turn into emptying the whole trash.
func (a *App) purgeTrash(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req idsReq
	if !readJSON(w, r, &req) {
		return
	}
	if !validIDs(req.ItemIDs) { // also rejects an empty list
		fail(w, 400, "invalid request")
		return
	}
	ids := req.ItemIDs
	shares := a.sharesOfItems(ids) // before the rows go with the items
	removed := 0
	for _, id := range ids {
		res, err := a.db.Exec(`DELETE FROM items WHERE id=? AND user_id=? AND trashed_at IS NOT NULL`, id, u.ID)
		if rowsAffected(res, err) == 1 {
			a.removeBlobs(id)
			removed++
		}
	}
	if removed > 0 {
		a.changed(u.ID, tTrash)
		a.pingShares(shares...)
	}
	writeJSON(w, 200, map[string]int{"removed": removed})
}

func (a *App) purgeExpiredTrash() {
	cutoff := a.now().Add(-trashRetention).Unix()
	rows, err := a.db.Query(`SELECT id,user_id FROM items WHERE trashed_at IS NOT NULL AND trashed_at < ?`, cutoff)
	if err != nil {
		return
	}
	var ids, users []string
	for rows.Next() {
		var id, user string
		if rows.Scan(&id, &user) == nil {
			ids, users = append(ids, id), append(users, user)
		}
	}
	rows.Close()
	for i, id := range ids {
		// the condition again: the item may have been restored from the trash since the select
		shares := a.sharesOfItems([]string{id})
		res, err := a.db.Exec(`DELETE FROM items WHERE id=? AND trashed_at IS NOT NULL AND trashed_at < ?`, id, cutoff)
		if rowsAffected(res, err) == 1 {
			a.removeBlobs(id)
			a.changed(users[i], tTrash)
			a.pingShares(shares...)
		}
	}
	if len(ids) > 0 {
		log.Printf("purged %d items from the trash after %d days", len(ids), int(trashRetention.Hours()/24))
	}
}

// sweepOrphans removes blob directories that no items row refers to (left behind by a write that raced with a
// delete, or by a crash). A grace period spares directories of uploads that are still being written.
// sweepTemps removes the half-written files (.tmp-*) that a crash left in item directories: any made before this
// process started belongs to no upload. Run once at startup.
func (a *App) sweepTemps(started time.Time) {
	tmps, _ := filepath.Glob(filepath.Join(a.dataDir, "blobs", "*", "*", ".tmp-*"))
	for _, p := range tmps {
		if fi, err := os.Lstat(p); err == nil && fi.ModTime().Before(started) {
			os.Remove(p)
		}
	}
}

func (a *App) sweepOrphans() {
	root := filepath.Join(a.dataDir, "blobs")
	shards, err := os.ReadDir(root)
	if err != nil {
		return
	}
	removed := 0
	for _, sh := range shards {
		dirs, err := os.ReadDir(filepath.Join(root, sh.Name()))
		if err != nil {
			continue
		}
		for _, d := range dirs {
			id := d.Name()
			if !d.IsDir() || !idRe.MatchString(id) {
				continue
			}
			info, err := d.Info()
			if err != nil || a.now().Sub(info.ModTime()) < orphanGrace {
				continue
			}
			if a.itemGone(id) {
				os.RemoveAll(filepath.Join(root, sh.Name(), id))
				removed++
			}
		}
	}
	if removed > 0 {
		log.Printf("removed %d orphaned blob directories", removed)
	}
}
