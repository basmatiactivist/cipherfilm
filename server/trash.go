package main

import (
	"database/sql"
	"fmt"
	"log"
	"net/http"
)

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
