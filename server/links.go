package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"
)

// Share links (docs/SHARING.md §4): a share opened by someone without an account, with the secret f that only the
// link's fragment carries. The server stores SHA-256 of two values derived from f (the lookup, and the access proof,
// which with a password also needs the password), the share key wrapped for the link, and the owner's copy of f under
// their master key. It hands the wrapped key out only to someone who proves both.
//
// The endpoints a link holder calls take no account session: the link session's token goes in X-CF-Link, never in a
// cookie or a URL, so it never meets the account's cookie or CSRF rules, and a person signed in in the same browser
// stays as they are. They answer nothing about accounts: no e-mails, user ids, who added a photo, the roster or quota.
// Anything that isn't a live session of a live link, or a photo shown in its share, is 404.

const (
	linkSessionTTL     = 12 * time.Hour
	linkSessInAll      = 1000
	linkSessPerOwner   = 200 // of all the links of one account's shares
	linkSessPer        = 20
	linkOpenWindow     = 15 * time.Minute
	linkOpensPerSource = 30 // params and open, per source per 15 minutes
	linkWrongShort     = 10 // wrong access proofs per link per 15 minutes
	linkWrongDay       = 50 // and per day
	linkReqsPerMinute  = 600
	linkInFlight       = 8
	maxLinkExpiry      = 400 * 24 * time.Hour
)

// linkLists bounds the list pages of all link sessions built at a time (next to listsInAll, which keeps a pooled
// database connection free for everything else).
var linkLists = make(chan struct{}, 4)

type linkSession struct {
	linkID, shareID, ownerID string
	created                  time.Time
}

// linkHub holds the link sessions, in memory: a restart ends them (the page opens the link again by itself).
type linkHub struct {
	mu sync.Mutex
	m  map[string]*linkSession // by SHA-256 (hex) of the token
}

func newLinkHub() *linkHub { return &linkHub{m: map[string]*linkSession{}} }

// add starts a session and returns its token. Beyond linkSessPer for the link, or linkSessPerOwner for the share's
// owner, the oldest of those goes (expired ones first): a holder reloading the page makes a new session every time.
// Beyond linkSessInAll in all, the oldest of the owner with the most sessions goes: one account's links can't push
// everyone else's out.
func (h *linkHub) add(linkID, shareID, ownerID string, now time.Time) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k, s := range h.m {
		if now.Sub(s.created) > linkSessionTTL {
			delete(h.m, k)
		}
	}
	h.evict(func(s *linkSession) bool { return s.linkID == linkID }, linkSessPer-1)
	h.evict(func(s *linkSession) bool { return s.ownerID == ownerID }, linkSessPerOwner-1)
	for len(h.m) >= linkSessInAll {
		per := map[string]int{}
		top := ownerID
		for _, s := range h.m {
			per[s.ownerID]++
			if per[s.ownerID] > per[top] {
				top = s.ownerID
			}
		}
		h.evict(func(s *linkSession) bool { return s.ownerID == top }, per[top]-1)
	}
	tok := randToken()
	h.m[sha256hex(tok)] = &linkSession{linkID: linkID, shareID: shareID, ownerID: ownerID, created: now}
	return tok
}

// evict drops the oldest sessions that match until at most keep of them are left.
func (h *linkHub) evict(match func(*linkSession) bool, keep int) {
	for {
		n, oldestKey := 0, ""
		var oldest time.Time
		for k, s := range h.m {
			if !match(s) {
				continue
			}
			n++
			if oldestKey == "" || s.created.Before(oldest) {
				oldestKey, oldest = k, s.created
			}
		}
		if n <= keep {
			return
		}
		delete(h.m, oldestKey)
	}
}

func (h *linkHub) get(hash string, now time.Time) *linkSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.m[hash]
	if s == nil {
		return nil
	}
	if now.Sub(s.created) > linkSessionTTL {
		delete(h.m, hash)
		return nil
	}
	return s
}

func (h *linkHub) drop(match func(*linkSession) bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k, s := range h.m {
		if match(s) {
			delete(h.m, k)
		}
	}
}

func (h *linkHub) dropLink(id string)  { h.drop(func(s *linkSession) bool { return s.linkID == id }) }
func (h *linkHub) dropShare(id string) { h.drop(func(s *linkSession) bool { return s.shareID == id }) }

func (h *linkHub) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.m)
}

func (a *App) linkRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/link/params", a.linkParams)
	m.HandleFunc("POST /api/link/open", a.linkOpen)
	m.HandleFunc("GET /api/link/items", a.linkAuth(a.linkItems))
	m.HandleFunc("POST /api/link/thumbs", a.linkAuth(a.linkThumbs))
	m.HandleFunc("GET /api/link/items/{id}/thumb", a.linkAuth(a.linkBlob("thumb")))
	m.HandleFunc("GET /api/link/items/{id}/preview", a.linkAuth(a.linkBlob("preview")))
	m.HandleFunc("GET /api/link/items/{id}/segments/{n}", a.linkAuth(a.linkBlob("seg")))
}

// digest32 is the SHA-256 (hex) of a base64url 32-byte value, or "" when it isn't one.
func digest32(v string) string {
	b, err := b64.DecodeString(v)
	if err != nil || len(b) != 32 {
		return ""
	}
	d := sha256.Sum256(b)
	return hex.EncodeToString(d[:])
}

type linkKDF struct {
	Salt string `json:"salt"`
	Ops  uint32 `json:"ops"`
	Mem  uint32 `json:"mem"`
}

func (k *linkKDF) valid() bool {
	return k.Ops >= minOps && k.Ops <= maxOps && k.Mem >= minMem && k.Mem <= maxMem && checkLen(k.Salt, 16) == nil
}

type linkRow struct {
	ID, ShareID, AccessHash, KDF, Wrapped string
	ExpiresAt                             int64
}

// liveLink finds a link by its lookup's digest, if it exists and hasn't expired.
func (a *App) liveLink(lookupHash string) (*linkRow, bool) {
	var l linkRow
	if lookupHash == "" || a.db.QueryRow(`SELECT id,share_id,access_hash,kdf,wrapped_key,expires_at FROM share_links WHERE lookup_hash=?`, lookupHash).
		Scan(&l.ID, &l.ShareID, &l.AccessHash, &l.KDF, &l.Wrapped, &l.ExpiresAt) != nil {
		return nil, false
	}
	if l.ExpiresAt != 0 && a.now().Unix() >= l.ExpiresAt {
		return nil, false
	}
	return &l, true
}

func (a *App) linkSource(r *http.Request) string { return "link|" + limiterIP(a.clientIP(r)) }

// linkLocked: the link had too many wrong access proofs; it answers 429 to everyone until the window passes.
func (a *App) linkLocked(id string) bool {
	return !a.linkWrong.allowed(id) || !a.linkWrongD.allowed(id)
}

// linkParams answers the link's password settings (null without a password); 404 alike for a link that doesn't exist,
// has expired or was revoked.
func (a *App) linkParams(w http.ResponseWriter, r *http.Request) {
	if !a.linkOpens.take(a.linkSource(r)) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var req struct {
		Lookup string `json:"lookup"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	l, ok := a.liveLink(digest32(req.Lookup))
	if !ok {
		fail(w, 404, "not found")
		return
	}
	if a.linkLocked(l.ID) {
		fail(w, 429, "too many wrong passwords, try later")
		return
	}
	var kdf any
	if l.KDF != "" {
		kdf = json.RawMessage(l.KDF)
	}
	writeJSON(w, 200, map[string]any{"link_id": l.ID, "kdf": kdf})
}

// linkOpen checks the access proof and starts a link session. A wrong one is 403 and counted per link (10 per 15
// minutes, 50 a day, then 429 for everyone); every call counts per source.
func (a *App) linkOpen(w http.ResponseWriter, r *http.Request) {
	if !a.linkOpens.take(a.linkSource(r)) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var req struct {
		Lookup string `json:"lookup"`
		Access string `json:"access"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	l, ok := a.liveLink(digest32(req.Lookup))
	if !ok {
		fail(w, 404, "not found")
		return
	}
	// counted before the check, so parallel guesses can't pass the limit together; a right proof gives it back
	at, ok := reserve(slot{a.linkWrong, l.ID, false}, slot{a.linkWrongD, l.ID, false})
	if !ok {
		fail(w, 429, "too many wrong passwords, try later")
		return
	}
	got := digest32(req.Access)
	if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(l.AccessHash)) != 1 {
		a.db.Exec(`UPDATE share_links SET wrong_recent=wrong_recent+1 WHERE id=?`, l.ID)
		fail(w, 403, "wrong password")
		return
	}
	at.refund()
	sh, err := loadShare(a.db, l.ShareID)
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	now := a.now()
	a.db.Exec(`UPDATE share_links SET opens=opens+1, last_used_at=? WHERE id=?`, now.Unix(), l.ID)
	var count int64
	scanned(a.db.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.state='ready' AND i.trashed_at IS NULL`, sh.ID).Scan(&count))
	tok := a.linkSess.add(l.ID, l.ShareID, sh.Owner, now)
	// the share's id goes with it: the name's and every item key's wrap bind it (docs/CRYPTO.md, Sharing), so the page
	// can't open anything without it; it says nothing about any account
	writeJSON(w, 200, map[string]any{"token": tok, "expires_in": int64(linkSessionTTL.Seconds()), "share": map[string]any{
		"id": sh.ID, "kind": sh.Kind, "epoch": sh.Epoch, "name_enc": sh.NameEnc, "wrapped_key": l.Wrapped, "item_count": count, "expires_at": l.ExpiresAt,
	}})
}

// linkAuth admits a request of a live link session (X-CF-Link): the session is valid and younger than 12 hours, its
// link exists and hasn't expired; at most linkReqsPerMinute requests a minute and linkInFlight at once per session.
func (a *App) linkAuth(next func(http.ResponseWriter, *http.Request, *linkSession)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok := r.Header.Get("X-CF-Link")
		if len(tok) != 43 {
			fail(w, 404, "not found")
			return
		}
		h := sha256hex(tok)
		ls := a.linkSess.get(h, a.now())
		if ls == nil {
			fail(w, 404, "not found")
			return
		}
		if !a.linkReqs.take(h) {
			fail(w, 429, "too many requests, slow down")
			return
		}
		release, ok := a.linkBusy.take(h, linkInFlight)
		if !ok {
			fail(w, 429, "too many requests at once")
			return
		}
		defer release()
		var exp int64
		var shareID string
		if a.db.QueryRow(`SELECT share_id, expires_at FROM share_links WHERE id=?`, ls.linkID).Scan(&shareID, &exp) != nil ||
			shareID != ls.shareID || (exp != 0 && a.now().Unix() >= exp) {
			a.linkSess.dropLink(ls.linkID)
			fail(w, 404, "not found")
			return
		}
		next(w, r, ls)
	}
}

// linkItems lists the share's photos with only what the page needs, paged by id (?after=<id>), which says nothing of
// when each was added.
func (a *App) linkItems(w http.ResponseWriter, r *http.Request, ls *linkSession) {
	after := r.URL.Query().Get("after")
	if after != "" && !idRe.MatchString(after) {
		fail(w, 400, "invalid request")
		return
	}
	select {
	case linkLists <- struct{}{}:
	case <-r.Context().Done():
		fail(w, 503, "busy, try again")
		return
	}
	select {
	case listsInAll <- struct{}{}:
	case <-r.Context().Done():
		<-linkLists
		fail(w, 503, "busy, try again")
		return
	}
	// both places are given up before the answer is written: a client that stops reading must not hold one
	var once sync.Once
	free := func() { once.Do(func() { <-listsInAll; <-linkLists }) }
	defer free()
	var epoch int64
	if a.db.QueryRow(`SELECT epoch FROM shares WHERE id=?`, ls.shareID).Scan(&epoch) != nil {
		fail(w, 404, "not found")
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT si.item_id,i.kind,i.size_bytes,i.segment_count,i.has_thumb,i.has_preview,si.orig,si.key_wrap,si.meta_enc
		FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.state='ready' AND i.trashed_at IS NULL AND si.item_id>?
		ORDER BY si.item_id LIMIT ?`, ls.shareID, after, listPage)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	next, sent := "", 0
	for sent < pageBytes && rows.Next() {
		var id, kind, key, meta string
		var size, count int64
		var th, pv, orig bool
		if rows.Scan(&id, &kind, &size, &count, &th, &pv, &orig, &key, &meta) != nil {
			continue
		}
		out = append(out, map[string]any{"id": id, "kind": kind, "size": size, "segment_count": count, "has_thumb": th, "has_preview": pv,
			"orig": orig, "key_wrap": key, "meta_enc": meta})
		next = id
		sent += len(key) + len(meta)
	}
	if !donePage(w, rows) {
		return
	}
	free()
	if len(out) < listPage && sent < pageBytes {
		next = ""
	}
	// and a slow reader can't hold the connection's writer for ever either (as the account's list pages)
	http.NewResponseController(w).SetWriteDeadline(time.Now().Add(listWriteTime))
	writeJSON(w, 200, map[string]any{"items": out, "next": next, "epoch": epoch})
}

func (a *App) linkThumbs(w http.ResponseWriter, r *http.Request, ls *linkSession) {
	ids, ok := thumbIDs(w, r)
	if !ok {
		return
	}
	have, err := a.sharedWithThumb(ls.shareID, ids)
	if err != nil {
		serverError(w, err)
		return
	}
	a.writeThumbs(w, ids, have)
}

func (a *App) linkBlob(kind string) func(http.ResponseWriter, *http.Request, *linkSession) {
	return func(w http.ResponseWriter, r *http.Request, ls *linkSession) {
		// no viewer: a link holder owns nothing, so segments only for orig = 1
		path, ok := a.shareItemFile(ls.shareID, r.PathValue("id"), kind, r.PathValue("n"), "")
		if !ok {
			fail(w, 404, "not found")
			return
		}
		serveFile(w, r, path)
	}
}

// ---- making and revoking (the owner, with a session) ----

type createLinkReq struct {
	ID         string   `json:"id"`
	Lookup     string   `json:"lookup"`
	Access     string   `json:"access"`
	KDF        *linkKDF `json:"kdf"`
	WrappedKey string   `json:"wrapped_key"`
	OwnerCopy  string   `json:"owner_copy"`
	ExpiresAt  int64    `json:"expires_at"`
	Roster     string   `json:"roster"`
	RosterSig  string   `json:"roster_sig"`
}

// createLink makes a link to a share the caller owns (only the owner makes links, §16 decision 2), with the new
// roster that lists it.
func (a *App) createLink(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req createLinkReq
	if !readJSONMax(w, r, &req, 256<<10) {
		return
	}
	lookup, access := digest32(req.Lookup), digest32(req.Access)
	now := a.now()
	if !idRe.MatchString(req.ID) || lookup == "" || access == "" || (req.KDF != nil && !req.KDF.valid()) ||
		checkLen(req.WrappedKey, wrappedLen) != nil || (checkLen(req.OwnerCopy, ownerCopyLen) != nil && checkLen(req.OwnerCopy, wrappedLen) != nil) ||
		req.ExpiresAt < 0 || (req.ExpiresAt != 0 && (req.ExpiresAt <= now.Unix() || req.ExpiresAt > now.Add(maxLinkExpiry).Unix())) {
		fail(w, 400, "invalid request")
		return
	}
	kdf := ""
	if req.KDF != nil {
		b, _ := json.Marshal(req.KDF)
		kdf = string(b)
	}
	if idRe.MatchString(r.PathValue("id")) {
		a.expireAlbumLinks(r.PathValue("id"))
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
	// a partner share is for accounts of this server only: no links to the whole library (§19)
	if sh.Kind == "partner" {
		writeJSON(w, 400, map[string]string{"error": "a shared library has no links", "code": "partner_no_links"})
		return
	}
	if !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	if sh.NeedsRot || a.expiredLinkIn(tx, sh) {
		writeJSON(w, 409, map[string]string{"error": "make the new key first", "code": "needs_rotation"})
		return
	}
	var n int
	if tx.QueryRow(`SELECT COUNT(*) FROM share_links WHERE share_id=?`, sh.ID).Scan(&n); n >= maxShareLinks {
		fail(w, 400, "too many links")
		return
	}
	members, err1 := currentMembers(tx, sh.ID)
	links, err2 := currentLinks(tx, sh.ID)
	if err1 != nil || err2 != nil {
		serverError(w, errors.Join(err1, err2))
		return
	}
	links = append(links, linkAfter{id: req.ID, wrapped: req.WrappedKey, expires: req.ExpiresAt, hasPassword: req.KDF != nil})
	want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: sh.Epoch, seq: sh.Seq + 1, nameEnc: sh.NameEnc, members: members, links: links, prev: storedRoster(sh)}
	ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
	if err != nil {
		failRoster(w, err)
		return
	}
	if _, err := tx.Exec(`INSERT INTO share_links(id,share_id,lookup_hash,access_hash,kdf,wrapped_key,owner_copy,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
		req.ID, sh.ID, lookup, access, kdf, req.WrappedKey, req.OwnerCopy, req.ExpiresAt, now.Unix()); err != nil {
		fail(w, 409, "couldn't make the link")
		return
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	a.audit(u.Email, "made a share link", "", "")
	a.pingPeople(people)
	writeJSON(w, 201, map[string]bool{"ok": true})
}

// revokeLink deletes a link and ends its sessions at once, with the new roster; an album link makes a new epoch due
// (trigger). The last link of a selection takes its share along (no roster needed then). Also while sharing is off.
func (a *App) revokeLink(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req removeReq
	if r.ContentLength != 0 {
		if !readJSONMax(w, r, &req, 256<<10) {
			return
		}
	}
	lid := r.PathValue("lid")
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
	var n int
	if !idRe.MatchString(lid) || tx.QueryRow(`SELECT COUNT(*) FROM share_links WHERE id=? AND share_id=?`, lid, sh.ID).Scan(&n) != nil || n != 1 {
		fail(w, 404, "not found")
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if _, err := tx.Exec(`DELETE FROM share_links WHERE id=? AND share_id=?`, lid, sh.ID); err != nil {
		serverError(w, err)
		return
	}
	scanned(tx.QueryRow(`SELECT COUNT(*) FROM share_links WHERE share_id=?`, sh.ID).Scan(&n))
	if sh.Kind == "selection" && n == 0 {
		if _, err := tx.Exec(`DELETE FROM shares WHERE id=?`, sh.ID); err != nil {
			serverError(w, err)
			return
		}
	} else {
		members, err1 := currentMembers(tx, sh.ID)
		links, err2 := currentLinks(tx, sh.ID)
		if err1 != nil || err2 != nil {
			serverError(w, errors.Join(err1, err2))
			return
		}
		want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: sh.Epoch, seq: sh.Seq + 1, nameEnc: sh.NameEnc, members: members, links: links, prev: storedRoster(sh)}
		ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
		if err != nil {
			failRoster(w, err)
			return
		}
		if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
			failRoster(w, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	a.linkSess.dropLink(lid)
	a.audit(u.Email, "revoked a share link", "", "")
	a.pingPeople(people)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// pruneLinks deletes expired links (their sessions are refused already); a selection whose last link expired goes
// with it. An album link's deletion makes a new epoch due (trigger).
func (a *App) pruneLinks() { a.pruneLinksWhere("") }

// expireAlbumLinks deletes the album's expired links now, before something is added to it, someone invited or a link
// made, and before its owner's device is told whether a new key is due: an expired link's holder lost access when it
// expired, so a new epoch is due from then (trigger), not only once the hourly janitor got to it.
func (a *App) expireAlbumLinks(shareID string) { a.pruneLinksWhere(shareID) }

// expiredLinkIn: the album has a link that has expired but is not deleted yet (expireAlbumLinks ran just before the
// caller's transaction; this catches one that expired in between). Treated as a new key due.
func (a *App) expiredLinkIn(q dbtx, sh *shareRow) bool {
	var n int
	return sh.Kind == "album" && q.QueryRow(`SELECT COUNT(*) FROM share_links WHERE share_id=? AND expires_at<>0 AND expires_at<=?`,
		sh.ID, a.now().Unix()).Scan(&n) == nil && n > 0
}

// pruneLinksWhere is pruneLinks for every share, or (shareID) for that album only.
func (a *App) pruneLinksWhere(shareID string) {
	now := a.now().Unix()
	q, args := `SELECT l.id, l.share_id, s.kind FROM share_links l JOIN shares s ON s.id=l.share_id WHERE l.expires_at<>0 AND l.expires_at<=?`, []any{now}
	if shareID != "" {
		q, args = q+` AND l.share_id=? AND s.kind='album'`, append(args, shareID)
	}
	rows, err := a.db.Query(q, args...)
	if err != nil {
		return
	}
	type gone struct{ id, share, kind string }
	var list []gone
	for rows.Next() {
		var g gone
		if rows.Scan(&g.id, &g.share, &g.kind) == nil {
			list = append(list, g)
		}
	}
	rows.Close()
	for _, g := range list {
		people := a.sharePeople(a.db, g.share)
		tx, err := a.db.Begin()
		if err != nil {
			return
		}
		res, err := tx.Exec(`DELETE FROM share_links WHERE id=? AND expires_at<>0 AND expires_at<=?`, g.id, now)
		if rowsAffected(res, err) == 1 && g.kind == "selection" {
			tx.Exec(`DELETE FROM shares WHERE id=? AND kind='selection' AND NOT EXISTS (SELECT 1 FROM share_links WHERE share_id=?)`, g.share, g.share)
		}
		if tx.Commit() == nil {
			a.linkSess.dropLink(g.id)
			a.pingPeople(people)
		}
	}
}
