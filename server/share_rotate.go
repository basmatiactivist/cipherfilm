package main

import (
	"errors"
	"net/http"
)

// ---- a new epoch (§3.8) ----

// ownedShare loads the share of the path for its owner only (404 for everyone else).
func (a *App) ownedShare(w http.ResponseWriter, q dbtx, r *http.Request, u *user) (*shareRow, bool) {
	sh, state, _, ok := a.shareAccessIn(w, q, r.PathValue("id"), u)
	if !ok {
		return nil, false
	}
	if state != asOwner {
		fail(w, 404, "not found")
		return nil, false
	}
	return sh, true
}

// rotateStart begins epoch n+1: the rows' wraps under the new key are collected in next_wrap until the commit.
// Starting again (an interrupted rotation, or another of the owner's devices) clears what was collected before and
// gives a new rotation id: the batches and the commit carry it, so a device whose rotation was replaced meanwhile gets
// 409 rotation_replaced and can't mix its wraps (under its own new key) with the other device's.
func (a *App) rotateStart(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Epoch int64 `json:"epoch"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	sh, ok := a.ownedShare(w, tx, r, u)
	if !ok {
		return
	}
	if req.Epoch != sh.Epoch+1 {
		writeJSON(w, 409, map[string]any{"error": "the epoch must be the next one", "code": "epoch_changed", "epoch": sh.Epoch})
		return
	}
	if _, err := tx.Exec(`UPDATE share_items SET next_wrap=NULL WHERE share_id=? AND next_wrap IS NOT NULL`, sh.ID); err != nil {
		serverError(w, err)
		return
	}
	rot := randID()
	if _, err := tx.Exec(`UPDATE shares SET next_epoch=?, rotation_id=? WHERE id=?`, req.Epoch, rot, sh.ID); err != nil {
		serverError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "rotation": rot})
}

// rotationUnderWay answers 409 unless the request's epoch and rotation id are the ones the last start set: no new epoch
// under way (epoch_changed), or another start replaced this one (rotation_replaced).
func rotationUnderWay(w http.ResponseWriter, sh *shareRow, epoch int64, rotation string) bool {
	if !sh.NextEpoch.Valid || sh.NextEpoch.Int64 != epoch {
		writeJSON(w, 409, map[string]any{"error": "no such new epoch under way", "code": "epoch_changed", "epoch": sh.Epoch})
		return false
	}
	if !sh.RotationID.Valid || !ctEqual(sh.RotationID.String, rotation) {
		writeJSON(w, 409, map[string]any{"error": "another device started the album's new key", "code": "rotation_replaced"})
		return false
	}
	return true
}

// rotateRows lists every row of the share with its wrap, for the owner's new epoch, paged by item id (?after=<id>):
// photos in the trash and unfinished ones too, which the album's list leaves out but whose rows the commit needs a new
// wrap for (a photo restored from the trash must open under the new key). Only ids and wraps: nothing the owner's
// device doesn't already hold for the rows it can see.
func (a *App) rotateRows(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, ok := a.ownedShare(w, a.db, r, u)
	if !ok {
		return
	}
	after := r.URL.Query().Get("after")
	if after != "" && !idRe.MatchString(after) {
		fail(w, 400, "invalid request")
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT item_id, key_wrap FROM share_items WHERE share_id=? AND item_id > ? ORDER BY item_id LIMIT ?`, sh.ID, after, rotateListPage)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]string{}
	for rows.Next() {
		var id, wrap string
		if rows.Scan(&id, &wrap) == nil {
			out = append(out, map[string]string{"id": id, "key_wrap": wrap})
		}
	}
	if !donePage(w, rows) {
		return
	}
	next := ""
	if len(out) == rotateListPage {
		next = out[len(out)-1]["id"]
	}
	writeJSON(w, 200, map[string]any{"items": out, "next": next})
}

// rotateItems stores rows' wraps under the new key. They count toward the photos' owners' storage like the rest of the
// rows, but aren't refused at the limit: a member at their limit must not be able to hold up the owner's new key.
func (a *App) rotateItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Epoch    int64  `json:"epoch"`
		Rotation string `json:"rotation"`
		Items    []struct {
			ID      string `json:"id"`
			KeyWrap string `json:"key_wrap"`
		} `json:"items"`
	}
	if !readJSONMax(w, r, &req, 1<<20) {
		return
	}
	if len(req.Items) == 0 || len(req.Items) > rotateBatch || !idRe.MatchString(req.Rotation) {
		fail(w, 400, "invalid request")
		return
	}
	for _, it := range req.Items {
		if !idRe.MatchString(it.ID) || checkLen(it.KeyWrap, wrappedLen) != nil {
			fail(w, 400, "invalid request")
			return
		}
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	sh, ok := a.ownedShare(w, tx, r, u)
	if !ok {
		return
	}
	if !rotationUnderWay(w, sh, req.Epoch, req.Rotation) {
		return
	}
	updated := 0
	for _, it := range req.Items {
		// a row taken out meanwhile (its owner left) is simply not there any more
		res, err := tx.Exec(`UPDATE share_items SET next_wrap=? WHERE share_id=? AND item_id=?`, it.KeyWrap, sh.ID, it.ID)
		if err != nil {
			serverError(w, err)
			return
		}
		updated += int(rowsAffected(res, nil))
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	writeJSON(w, 200, map[string]int{"updated": updated})
}

type commitReq struct {
	Epoch     int64             `json:"epoch"`
	Rotation  string            `json:"rotation"`
	NameEnc   string            `json:"name_enc"`
	OwnerWrap string            `json:"owner_wrap"`
	Grants    map[string]string `json:"grants"`
	Links     map[string]string `json:"links"`
	Roster    string            `json:"roster"`
	RosterSig string            `json:"roster_sig"`
	// the old epoch's comment key wrapped under the new one (comments.go); absent from apps before comments
	PrevWrap *string `json:"prev_wrap"`
}

// rotateCommit swaps everything to the new epoch in one transaction: every row's wrap, every remaining member's grant,
// every link's key, the name, the owner's copy, the roster. 409 {missing} when a row has no new wrap yet (added under the
// old epoch meanwhile); 409 when the grants or links don't name exactly the current members and links.
func (a *App) rotateCommit(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req commitReq
	if !readJSONMax(w, r, &req, 1<<20) {
		return
	}
	if !nameOK(req.NameEnc) || checkLen(req.OwnerWrap, wrappedLen) != nil || !idRe.MatchString(req.Rotation) ||
		(req.PrevWrap != nil && checkLen(*req.PrevWrap, wrappedLen) != nil) {
		fail(w, 400, "invalid request")
		return
	}
	for uid, g := range req.Grants {
		if !idRe.MatchString(uid) || !validGrant(g) {
			fail(w, 400, "invalid request")
			return
		}
	}
	for lid, k := range req.Links {
		if !idRe.MatchString(lid) || checkLen(k, wrappedLen) != nil {
			fail(w, 400, "invalid request")
			return
		}
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	sh, ok := a.ownedShare(w, tx, r, u)
	if !ok {
		return
	}
	if !rotationUnderWay(w, sh, req.Epoch, req.Rotation) {
		return
	}
	missing, err := queryCol[string](tx, `SELECT item_id FROM share_items WHERE share_id=? AND next_wrap IS NULL ORDER BY item_id LIMIT ?`, sh.ID, rotateBatch)
	if err != nil {
		serverError(w, err)
		return
	}
	if len(missing) > 0 {
		writeJSON(w, 409, map[string]any{"error": "some photos have no new key yet", "code": "missing", "missing": missing})
		return
	}
	members, err1 := currentMembers(tx, sh.ID)
	links, err2 := currentLinks(tx, sh.ID)
	if err1 != nil || err2 != nil {
		serverError(w, errors.Join(err1, err2))
		return
	}
	if len(members) != len(req.Grants) || len(links) != len(req.Links) {
		writeJSON(w, 409, map[string]string{"error": "the members or links changed meanwhile; load the album again", "code": "members_changed"})
		return
	}
	for i, m := range members {
		g, ok := req.Grants[m.userID]
		if !ok {
			writeJSON(w, 409, map[string]string{"error": "the members or links changed meanwhile; load the album again", "code": "members_changed"})
			return
		}
		members[i].grant = g
	}
	for i, l := range links {
		k, ok := req.Links[l.id]
		if !ok {
			writeJSON(w, 409, map[string]string{"error": "the members or links changed meanwhile; load the album again", "code": "members_changed"})
			return
		}
		links[i].wrapped = k
	}
	want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: req.Epoch, seq: sh.Seq + 1, nameEnc: req.NameEnc, members: members, links: links, prev: storedRoster(sh)}
	ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
	if err != nil {
		failRoster(w, err)
		return
	}
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE share_items SET key_wrap=next_wrap, next_wrap=NULL WHERE share_id=?`, []any{sh.ID}},
		{`UPDATE shares SET epoch=?, next_epoch=NULL, rotation_id=NULL, needs_rotation=0, name_enc=?, owner_wrap=? WHERE id=?`, []any{req.Epoch, req.NameEnc, req.OwnerWrap, sh.ID}},
	} {
		if _, err := tx.Exec(q.sql, q.args...); err != nil {
			serverError(w, err)
			return
		}
	}
	for uid, g := range req.Grants {
		if _, err := tx.Exec(`UPDATE share_members SET grant_enc=? WHERE share_id=? AND user_id=?`, g, sh.ID, uid); err != nil {
			serverError(w, err)
			return
		}
	}
	for lid, k := range req.Links {
		if _, err := tx.Exec(`UPDATE share_links SET wrapped_key=? WHERE share_id=? AND id=?`, k, sh.ID, lid); err != nil {
			serverError(w, err)
			return
		}
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	// the chain to the old epoch's comments: its comment key under the new epoch's (comments.go)
	if req.PrevWrap != nil {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO share_ckeys(share_id,epoch,wrap) VALUES (?,?,?)`, sh.ID, sh.Epoch, *req.PrevWrap); err != nil {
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
	writeJSON(w, 200, map[string]any{"ok": true, "epoch": req.Epoch})
}

// ---- upkeep ----

// pruneShareTombstones drops share tombstones older than tombRetention (and a share's beyond maxShareRemovals): a
// cursor from before them answers "reset".
func (a *App) pruneShareTombstones() {
	cutoff := a.now().Add(-tombRetention).Unix()
	tx, err := a.db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`UPDATE shares SET tomb_floor=MAX(tomb_floor, (SELECT MAX(rev) FROM share_tombstones t WHERE t.share_id=shares.id AND t.at<?))
		WHERE id IN (SELECT share_id FROM share_tombstones WHERE at<?)`, cutoff, cutoff); err != nil {
		return
	}
	if _, err := tx.Exec(`DELETE FROM share_tombstones WHERE at<?`, cutoff); err != nil {
		return
	}
	if _, err := tx.Exec(`UPDATE shares SET tomb_floor=MAX(tomb_floor,
			(SELECT rev FROM share_tombstones t WHERE t.share_id=shares.id ORDER BY rev DESC LIMIT 1 OFFSET ?))
		WHERE id IN (SELECT share_id FROM share_tombstones GROUP BY share_id HAVING COUNT(*) > ?)`, maxShareRemovals, maxShareRemovals); err != nil {
		return
	}
	if _, err := tx.Exec(`DELETE FROM share_tombstones WHERE rev<=(SELECT tomb_floor FROM shares WHERE id=share_tombstones.share_id)`); err != nil {
		return
	}
	tx.Commit()
}
