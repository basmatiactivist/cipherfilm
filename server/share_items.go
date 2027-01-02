package main

import (
	"bytes"
	"database/sql"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ---- the share's photos ----

// shareCursorRe: "<sync epoch>.<share epoch>.<rev>". A cursor of another share epoch answers "reset": after a new key
// every row's wrap is new.
var shareCursorRe = regexp.MustCompile(`^([0-9a-f]{16})\.([0-9]{1,10})\.([0-9]{1,19})$`)

func (a *App) shareCursor(sh *shareRow, rev int64) string {
	return fmt.Sprintf("%s.%d.%d", a.setting("sync_epoch"), sh.Epoch, rev)
}

const shareItemCols = `si.item_id,i.kind,i.size_bytes,i.segment_count,i.has_thumb,i.has_preview,i.created_at,i.user_id,si.added_at,si.key_wrap,si.meta_enc,si.orig`

func scanShareItem(rows *sql.Rows, extra ...any) (map[string]any, int, error) {
	var id, kind, owner, key, meta string
	var size, count, created, added int64
	var th, pv, orig bool
	if err := rows.Scan(append([]any{&id, &kind, &size, &count, &th, &pv, &created, &owner, &added, &key, &meta, &orig}, extra...)...); err != nil {
		return nil, 0, err
	}
	return map[string]any{"id": id, "kind": kind, "size": size, "segment_count": count, "has_thumb": th, "has_preview": pv, "created_at": created,
		"added_by": owner, "added_at": added, "key_wrap": key, "meta_enc": meta, "orig": orig}, len(key) + len(meta), nil
}

// listShareItems lists the share's photos for the owner and joined members: paged (?after=<added_at>.<id>), or what
// changed after a cursor (?since). Only finished photos not in the trash, as albums.
func (a *App) listShareItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	if r.URL.Query().Has("since") {
		a.shareItemsSince(w, r, sh)
		return
	}
	ts, after, has, ok := pageAfter(r)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	q, args := `SELECT `+shareItemCols+` FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND i.state='ready' AND i.trashed_at IS NULL`, []any{sh.ID}
	if has {
		q, args = q+` AND (si.added_at > ? OR (si.added_at = ? AND si.item_id > ?))`, append(args, ts, ts, after)
	}
	rows, err := a.db.QueryContext(r.Context(), q+` ORDER BY si.added_at, si.item_id LIMIT ?`, append(args, listPage)...)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	next, sent := "", 0
	for sent < pageBytes && rows.Next() {
		it, n, err := scanShareItem(rows)
		if err != nil {
			continue
		}
		out = append(out, it)
		next = fmt.Sprintf("%d.%s", it["added_at"], it["id"])
		sent += n
	}
	if !donePage(w, rows) {
		return
	}
	if len(out) < listPage && sent < pageBytes {
		next = ""
	}
	writeJSON(w, 200, map[string]any{"items": out, "removed": []string{}, "next": next, "cursor": a.shareCursor(sh, sh.Rev), "reset": false, "more": false})
}

// shareItemsSince answers ?since: the rows changed after the cursor (a row whose photo is no longer shown comes as
// removed) and the tombstones, in number order, a page at a time ("more"). "reset" for a cursor of another sync or
// share epoch, ahead of the share, below its tombstone floor, or with more than maxShareRemovals removals.
func (a *App) shareItemsSince(w http.ResponseWriter, r *http.Request, sh *shareRow) {
	m := shareCursorRe.FindStringSubmatch(r.URL.Query().Get("since"))
	if m == nil {
		fail(w, 400, "invalid request")
		return
	}
	ep, err1 := strconv.ParseInt(m[2], 10, 64)
	since, err2 := strconv.ParseInt(m[3], 10, 64)
	if err1 != nil || err2 != nil {
		fail(w, 400, "invalid request")
		return
	}
	out := map[string]any{"items": []map[string]any{}, "removed": []string{}, "cursor": a.shareCursor(sh, sh.Rev), "next": "", "more": false, "reset": false}
	if m[1] != a.setting("sync_epoch") || ep != sh.Epoch || since > sh.Rev || since < sh.TombFloor {
		out["reset"] = true
		writeJSON(w, 200, out)
		return
	}
	var nt int
	if err := a.db.QueryRow(`SELECT COUNT(*) FROM (SELECT 1 FROM share_tombstones WHERE share_id=? AND rev>? AND rev<=? LIMIT ?)`,
		sh.ID, since, sh.Rev, maxShareRemovals+1).Scan(&nt); err != nil {
		serverError(w, err)
		return
	}
	if nt > maxShareRemovals {
		out["reset"] = true
		writeJSON(w, 200, out)
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT `+shareItemCols+`, si.rev, (i.state='ready' AND i.trashed_at IS NULL) FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND si.rev>? AND si.rev<=? ORDER BY si.rev LIMIT ?`, sh.ID, since, sh.Rev, listPage)
	if err != nil {
		serverError(w, err)
		return
	}
	items, removed := []map[string]any{}, []string{}
	upto, held, n := sh.Rev, 0, 0
	for rows.Next() {
		var rev int64
		var shown bool
		it, size, err := scanShareItem(rows, &rev, &shown)
		if err != nil {
			continue
		}
		if shown {
			items = append(items, it)
			held += size
		} else {
			removed = append(removed, it["id"].(string))
		}
		n++
		if n >= listPage || held >= pageBytes {
			upto = rev // the rest, rows and tombstones after this number, come with the next page
			break
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, err)
		return
	}
	trows, err := a.db.QueryContext(r.Context(), `SELECT DISTINCT item_id FROM share_tombstones WHERE share_id=? AND rev>? AND rev<=?`, sh.ID, since, upto)
	if err != nil {
		serverError(w, err)
		return
	}
	for trows.Next() {
		var id string
		if trows.Scan(&id) == nil {
			removed = append(removed, id)
		}
	}
	trows.Close()
	if err := trows.Err(); err != nil {
		serverError(w, err)
		return
	}
	out["items"], out["removed"] = items, removed
	if upto < sh.Rev {
		out["more"] = true
		out["cursor"] = a.shareCursor(sh, upto)
	}
	writeJSON(w, 200, out)
}

type shareItemIn struct {
	ID      string `json:"id"`
	KeyWrap string `json:"key_wrap"`
	MetaEnc string `json:"meta_enc"`
	Orig    *int   `json:"orig"`
}

type addShareReq struct {
	Epoch int64         `json:"epoch"`
	Items []shareItemIn `json:"items"`
}

// addShareItems adds the caller's own photos: finished, not in the trash, by the owner or a joined member who may add,
// while the share may grow and only under the current epoch (409 epoch_changed). The rows count toward the caller's
// storage (they own the photos). A photo added again replaces its row (a repair, a new wrap).
func (a *App) addShareItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req addShareReq
	if !readJSONMax(w, r, &req, 4<<20) {
		return
	}
	if len(req.Items) == 0 || len(req.Items) > shareAddBatch {
		fail(w, 400, "invalid request")
		return
	}
	seen := map[string]bool{}
	var charge int64
	for _, it := range req.Items {
		if !idRe.MatchString(it.ID) || seen[it.ID] || checkLen(it.KeyWrap, wrappedLen) != nil || !blobOK(it.MetaEnc, maxMetaBytes) || it.Orig == nil || (*it.Orig != 0 && *it.Orig != 1) {
			fail(w, 400, "invalid request")
			return
		}
		seen[it.ID] = true
		charge += int64(len(it.KeyWrap) + len(it.MetaEnc))
	}
	sh, state, role, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	if role != roleAdd {
		writeJSON(w, 403, map[string]string{"error": "you can view this album but not add to it", "code": "view_only"})
		return
	}
	if !a.shareOpen(sh) || !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	// what rows being replaced already count is given back first (a bound: settled exactly by the triggers)
	release, ok := a.reserveBytes(u.ID, charge)
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	a.expireAlbumLinks(sh.ID)
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	// again inside the transaction: a removal, a role change or a new epoch committed meanwhile wins
	cur, state, role, ok := a.shareAccessIn(w, tx, sh.ID, u)
	if !ok {
		return
	}
	if !seesItems(state) || role != roleAdd {
		fail(w, 404, "not found")
		return
	}
	if req.Epoch != cur.Epoch {
		writeJSON(w, 409, map[string]any{"error": "the album's key changed; load it again", "code": "epoch_changed", "epoch": cur.Epoch})
		return
	}
	// someone lost access and still holds the current key: nothing new goes in under it until the owner's new epoch
	// (as for invitations and links)
	if cur.NeedsRot || a.expiredLinkIn(tx, cur) {
		writeJSON(w, 409, map[string]string{"error": "the album's key is being renewed; try again after", "code": "needs_rotation"})
		return
	}
	var inShare, mine int64
	scanned(tx.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=?`, sh.ID).Scan(&inShare))
	scanned(tx.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE i.user_id=?`, u.ID).Scan(&mine))
	var fresh int64
	for _, it := range req.Items {
		var n int
		scanned(tx.QueryRow(`SELECT COUNT(*) FROM items WHERE id=? AND user_id=? AND state='ready' AND trashed_at IS NULL`, it.ID, u.ID).Scan(&n))
		if n != 1 {
			fail(w, 404, "not found")
			return
		}
		scanned(tx.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=? AND item_id=?`, sh.ID, it.ID).Scan(&n))
		if n == 0 {
			fresh++
		}
	}
	// a partner share holds the whole library: only the account's cap on share rows bounds it (§19)
	if (cur.Kind != "partner" && inShare+fresh > maxShareItems) || mine+fresh > maxShareRowsOwned {
		fail(w, 400, "too many photos in shared albums")
		return
	}
	now := a.now().Unix()
	for _, it := range req.Items {
		if _, err := tx.Exec(`INSERT INTO share_items(share_id,item_id,key_wrap,meta_enc,orig,added_at) VALUES (?,?,?,?,?,?)
			ON CONFLICT(share_id,item_id) DO UPDATE SET key_wrap=excluded.key_wrap, meta_enc=excluded.meta_enc, orig=excluded.orig`,
			sh.ID, it.ID, it.KeyWrap, it.MetaEnc, *it.Orig, now); err != nil {
			serverError(w, err)
			return
		}
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	a.pingPeople(people)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// putShareMeta replaces the shared copy of a photo's metadata, by the photo's owner after an edit (§3.6); base as for
// PUT /api/items/{id}/meta.
func (a *App) putShareMeta(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		MetaEnc string  `json:"meta_enc"`
		Base    *string `json:"base"`
		// Orig 0: members no longer get the original (the place or date was changed after sharing, §3.6). Only ever
		// lowered here: an original is given out again only by adding the photo again.
		Orig *int `json:"orig"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if !blobOK(req.MetaEnc, maxMetaBytes) || (req.Base != nil && !sha256Hex.MatchString(*req.Base)) || (req.Orig != nil && *req.Orig != 0) {
		fail(w, 400, "invalid request")
		return
	}
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	iid := r.PathValue("item")
	var old string
	if !seesItems(state) || !idRe.MatchString(iid) || a.db.QueryRow(`SELECT si.meta_enc FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND si.item_id=? AND i.user_id=?`, sh.ID, iid, u.ID).Scan(&old) != nil {
		fail(w, 404, "not found")
		return
	}
	if req.Base != nil && metaDigest(old) != *req.Base {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	release, ok := a.reserveBytes(u.ID, int64(len(req.MetaEnc)-len(old)))
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	res, err := a.db.Exec(`UPDATE share_items SET meta_enc=?, orig=CASE WHEN ? THEN 0 ELSE orig END WHERE share_id=? AND item_id=? AND meta_enc=?`,
		req.MetaEnc, req.Orig != nil, sh.ID, iid, old)
	if rowsAffected(res, err) != 1 {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	a.pingShares(sh.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// removeShareItem takes a photo out of the share (never deletes it): the share's owner any, a member only their own.
func (a *App) removeShareItem(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	iid := r.PathValue("item")
	if !idRe.MatchString(iid) || !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	q, args := `DELETE FROM share_items WHERE share_id=? AND item_id=?`, []any{sh.ID, iid}
	if state != asOwner {
		q, args = q+` AND item_id IN (SELECT id FROM items WHERE user_id=?)`, append(args, u.ID)
	}
	res, err := a.db.Exec(q, args...)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.pingShares(sh.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// shareItemFile finds a shared photo's file for someone allowed to see the share's photos: the photo is in the share,
// finished and not in the trash; the original's segments only where its row allows (orig = 1), or for its owner.
func (a *App) shareItemFile(shareID, iid, kind, nStr, viewer string) (string, bool) {
	if !idRe.MatchString(iid) {
		return "", false
	}
	var count int64
	var orig bool
	var owner string
	if a.db.QueryRow(`SELECT i.segment_count, si.orig, i.user_id FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND si.item_id=? AND i.state='ready' AND i.trashed_at IS NULL`, shareID, iid).Scan(&count, &orig, &owner) != nil {
		return "", false
	}
	name := kind
	if kind == "seg" {
		if !orig && owner != viewer {
			return "", false
		}
		n, ok := parseSeg(nStr, count)
		if !ok {
			return "", false
		}
		name = segName(n)
	}
	dir, err := a.itemDir(iid)
	if err != nil {
		return "", false
	}
	return filepath.Join(dir, name), true
}

func serveFile(w http.ResponseWriter, r *http.Request, path string) {
	f, err := os.Open(path)
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", time.Time{}, f)
}

func (a *App) shareBlob(kind string) func(http.ResponseWriter, *http.Request, *user, *session) {
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		sh, state, _, ok := a.shareAccess(w, r, u)
		if !ok {
			return
		}
		path, ok := a.shareItemFile(sh.ID, r.PathValue("item"), kind, r.PathValue("n"), u.ID)
		if !seesItems(state) || !ok {
			fail(w, 404, "not found")
			return
		}
		serveFile(w, r, path)
	}
}

// writeThumbs answers a batch of thumbnails as POST /api/items/thumbs does, for the ids in have.
func (a *App) writeThumbs(w http.ResponseWriter, ids []string, have map[string]bool) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	var buf bytes.Buffer
	for _, id := range ids {
		var b []byte
		if dir, err := a.itemDir(id); err == nil && have[id] {
			b = readSmall(filepath.Join(dir, "thumb"), maxThumbBytes)
		}
		if b == nil {
			buf.Write([]byte{0xFF, 0xFF, 0xFF, 0xFF})
		} else {
			n := len(b)
			buf.Write([]byte{byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)})
			buf.Write(b)
		}
		if buf.Len() > 256<<10 {
			w.Write(buf.Bytes())
			buf.Reset()
		}
	}
	w.Write(buf.Bytes())
}

// thumbIDs reads and checks a thumbnail batch's ids.
func thumbIDs(w http.ResponseWriter, r *http.Request) ([]string, bool) {
	var req idsReq
	if !readJSON(w, r, &req) {
		return nil, false
	}
	if len(req.ItemIDs) == 0 || len(req.ItemIDs) > thumbBatch {
		fail(w, 400, "invalid request")
		return nil, false
	}
	for _, id := range req.ItemIDs {
		if !idRe.MatchString(id) {
			fail(w, 400, "invalid request")
			return nil, false
		}
	}
	return req.ItemIDs, true
}

// sharedWithThumb is which of the ids are photos of the share that are shown and have a thumbnail.
func (a *App) sharedWithThumb(shareID string, ids []string) (map[string]bool, error) {
	args := []any{shareID}
	for _, id := range ids {
		args = append(args, id)
	}
	rows, err := a.db.Query(`SELECT si.item_id FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.has_thumb=1
		AND i.state='ready' AND i.trashed_at IS NULL AND si.item_id IN (?`+strings.Repeat(",?", len(ids)-1)+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	have := map[string]bool{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			have[id] = true
		}
	}
	return have, rows.Err()
}

func (a *App) shareThumbs(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	ids, ok := thumbIDs(w, r)
	if !ok {
		return
	}
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	have, err := a.sharedWithThumb(sh.ID, ids)
	if err != nil {
		serverError(w, err)
		return
	}
	a.writeThumbs(w, ids, have)
}
