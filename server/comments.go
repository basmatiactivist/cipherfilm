package main

import (
	"database/sql"
	"encoding/binary"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"time"
)

// Comments and hearts in shared albums (docs/SHARING.md §18). A comment's text is encrypted on the author's device
// under a key of the share's epoch (web/src/crypto/comment.ts) and signed by the author's sharing key over everything
// that places it: the share, the epoch, the photo (or the album), the comment's id, the author, the time and the
// ciphertext's hash. The server stores the ciphertext and the signature, and checks the signature against the author's
// published key before it stores one, so it keeps only comments their author signed for this very place; it can't read,
// alter, move or date one anew. A heart is a plain row: who hearted which photo of the share.
//
// Only albums shared with other accounts (kind "album"), only their owner and joined members (either role: a member
// who can only view may comment and heart); invited people, removed people, other accounts and link sessions get 404
// (or nothing). No activity log entries (they'd flood it), no storage quota (bounded by maxShareComments per share).
//
// The list is incremental like the share's photos: every change takes the share's next comment number (shares.crev,
// stored in the row's rev), a row taken out leaves a tombstone ("c:<id>" or "h:<item>:<user>").
//
// Comments outlive the epoch they were written in: at a new epoch the owner's device sends the old epoch's comment key
// wrapped under the new one (rotate/commit prev_wrap), stored as share_ckeys(share, old epoch) and listed as "chain".

const (
	commentNonce      = 24
	commentTag        = 16
	commentPad        = 64
	minCommentCT      = 1 + commentNonce + commentTag + commentPad
	maxCommentCT      = 4073 // 1000 code points of at most 4 UTF-8 bytes, padded to 64 (MAX_COMMENT_CT)
	commentPayloadLen = 16 + 4 + 1 + 16 + 16 + 16 + 8 + 32
	labelComment      = "cipherfilm/comment/v1"
	maxCommentEpoch   = 0x7fffffff
	maxShareComments  = 10000 // per share
	commentsPerHour   = 120   // comments one account posts per hour
	heartsPerHour     = 600   // hearts one account gives per hour
	commentClockSkew  = 15 * time.Minute
	maxCommentRemoved = maxShareRemovals // tombstones per ?since answer; more answer "reset" (and kept per share)
)

// rows per page of the list (variables for the tests)
var (
	commentsPage = 500
	heartsPage   = 2000
)

const commentsSchema = `
CREATE TABLE IF NOT EXISTS share_comments (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  ct TEXT NOT NULL,
  sig TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS share_comments_rev ON share_comments(share_id, rev);
CREATE INDEX IF NOT EXISTS share_comments_item ON share_comments(item_id);
CREATE INDEX IF NOT EXISTS share_comments_author ON share_comments(author_id);
CREATE TABLE IF NOT EXISTS share_hearts (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, item_id, user_id)
);
CREATE INDEX IF NOT EXISTS share_hearts_rev ON share_hearts(share_id, rev);
CREATE INDEX IF NOT EXISTS share_hearts_item ON share_hearts(item_id);
CREATE INDEX IF NOT EXISTS share_hearts_user ON share_hearts(user_id);
CREATE TABLE IF NOT EXISTS share_comment_tombs (
  share_id TEXT NOT NULL, rev INTEGER NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (share_id, rev, key)
);
CREATE INDEX IF NOT EXISTS share_comment_tombs_at ON share_comment_tombs(at);
CREATE TABLE IF NOT EXISTS share_ckeys (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  wrap TEXT NOT NULL,
  PRIMARY KEY (share_id, epoch)
);
`

const nowSQL = `CAST(strftime('%s','now') AS INTEGER)`

// Made anew at every start, like sharingTriggers. A cascade from a deleted share finds no share row and writes no
// tombstone; shares_ctomb_del and share_ctomb_user take along what is left.
var commentTriggers = []string{
	`DROP TRIGGER IF EXISTS share_comments_ins`,
	`DROP TRIGGER IF EXISTS share_comments_del`,
	`DROP TRIGGER IF EXISTS share_hearts_ins`,
	`DROP TRIGGER IF EXISTS share_hearts_del`,
	`DROP TRIGGER IF EXISTS share_items_cmt_del`,
	`DROP TRIGGER IF EXISTS shares_ctomb_del`,
	`DROP TRIGGER IF EXISTS share_ctomb_user`,
	`CREATE TRIGGER share_comments_ins AFTER INSERT ON share_comments
BEGIN
  UPDATE shares SET crev=crev+1 WHERE id=NEW.share_id;
  UPDATE share_comments SET rev=(SELECT crev FROM shares WHERE id=NEW.share_id) WHERE id=NEW.id;
END`,
	`CREATE TRIGGER share_comments_del AFTER DELETE ON share_comments
BEGIN
  UPDATE shares SET crev=crev+1 WHERE id=OLD.share_id;
  INSERT OR IGNORE INTO share_comment_tombs(share_id,rev,key,at) SELECT id, crev, 'c:'||OLD.id, ` + nowSQL + ` FROM shares WHERE id=OLD.share_id;
END`,
	`CREATE TRIGGER share_hearts_ins AFTER INSERT ON share_hearts
BEGIN
  UPDATE shares SET crev=crev+1 WHERE id=NEW.share_id;
  UPDATE share_hearts SET rev=(SELECT crev FROM shares WHERE id=NEW.share_id) WHERE share_id=NEW.share_id AND item_id=NEW.item_id AND user_id=NEW.user_id;
END`,
	`CREATE TRIGGER share_hearts_del AFTER DELETE ON share_hearts
BEGIN
  UPDATE shares SET crev=crev+1 WHERE id=OLD.share_id;
  INSERT OR IGNORE INTO share_comment_tombs(share_id,rev,key,at) SELECT id, crev, 'h:'||OLD.item_id||':'||OLD.user_id, ` + nowSQL + ` FROM shares WHERE id=OLD.share_id;
END`,
	// the photo left the album (taken out, its owner left or was removed, purged): its comments and hearts go with it
	`CREATE TRIGGER share_items_cmt_del AFTER DELETE ON share_items
BEGIN
  DELETE FROM share_comments WHERE share_id=OLD.share_id AND item_id=OLD.item_id;
  DELETE FROM share_hearts WHERE share_id=OLD.share_id AND item_id=OLD.item_id;
END`,
	`CREATE TRIGGER shares_ctomb_del AFTER DELETE ON shares BEGIN DELETE FROM share_comment_tombs WHERE share_id=OLD.id; END`,
	`CREATE TRIGGER share_ctomb_user AFTER DELETE ON users BEGIN DELETE FROM share_comment_tombs WHERE share_id NOT IN (SELECT id FROM shares); END`,
}

// migrateComments adds the comment tables and columns; every step can run again. Run from migrateSharing.
func migrateComments(db *sql.DB) error {
	if _, err := db.Exec(commentsSchema); err != nil {
		return err
	}
	scols, err := tableCols(db, "shares")
	if err != nil {
		return err
	}
	// shares.crev: the comments' change number; ctomb_floor: below it the tombstones are pruned (a cursor answers reset)
	for _, col := range []string{"crev", "ctomb_floor"} {
		if !scols[col] {
			if _, err := db.Exec(`ALTER TABLE shares ADD COLUMN ` + col + ` INTEGER NOT NULL DEFAULT 0`); err != nil {
				return err
			}
		}
	}
	rcols, err := tableCols(db, "reports")
	if err != nil {
		return err
	}
	if !rcols["comment_id"] { // a report about one comment (safety.go)
		if _, err := db.Exec(`ALTER TABLE reports ADD COLUMN comment_id TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range commentTriggers {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (a *App) commentRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/shares/{id}/comments", a.auth(false, a.listing(a.listComments)))
	m.HandleFunc("POST /api/shares/{id}/comments", a.auth(false, a.postComment))
	m.HandleFunc("DELETE /api/shares/{id}/comments/{cid}", a.auth(false, a.deleteComment))
	m.HandleFunc("PUT /api/shares/{id}/items/{item}/heart", a.auth(false, a.putHeart))
	m.HandleFunc("DELETE /api/shares/{id}/items/{item}/heart", a.auth(false, a.deleteHeart))
}

// commentPayload is P, what the author signs (web/src/crypto/comment.ts commentPayload), 109 bytes:
// id16(share_id) ‖ u32(epoch) ‖ u8(1 album, 2 item) ‖ id16(item_id; zeros for the album) ‖ id16(comment_id)
// ‖ id16(author_id) ‖ u64(ts) ‖ H(ct). itemID "" is the album as a whole.
func commentPayload(shareID string, epoch uint32, itemID, commentID, authorID string, ts uint64, ct []byte) []byte {
	p := make([]byte, 0, commentPayloadLen)
	p = append(p, id16(shareID)...)
	p = binary.BigEndian.AppendUint32(p, epoch)
	if itemID == "" {
		p = append(p, 1)
		p = append(p, make([]byte, 16)...)
	} else {
		p = append(p, 2)
		p = append(p, id16(itemID)...)
	}
	p = append(p, id16(commentID)...)
	p = append(p, id16(authorID)...)
	p = binary.BigEndian.AppendUint64(p, ts)
	h := hashB(ct)
	return append(p, h[:]...)
}

// commentCTOK: a comment's ciphertext length, 1+24+16+64k bytes, k ≥ 1, at most maxCommentCT.
func commentCTOK(ct []byte) bool {
	return len(ct) >= minCommentCT && len(ct) <= maxCommentCT && (len(ct)-1-commentNonce-commentTag)%commentPad == 0
}

// commentShare loads the share of the path for comments: an album, its owner or a joined member (either role).
// Anyone else, a selection, or a share that doesn't exist: 404.
func (a *App) commentShare(w http.ResponseWriter, q queryRower, id string, u *user) (*shareRow, string, bool) {
	sh, state, _, ok := a.shareAccessIn(w, q, id, u)
	if !ok {
		return nil, "", false
	}
	if !seesItems(state) || sh.Kind != "album" {
		fail(w, 404, "not found")
		return nil, "", false
	}
	return sh, state, true
}

// commentPeople: the owner and the joined members of the share (who read its comments).
func commentPeople(q queryer, shareID string) []string {
	rows, err := q.Query(`SELECT owner_id FROM shares WHERE id=? UNION SELECT user_id FROM share_members WHERE share_id=? AND state='joined'`, shareID, shareID)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			out = append(out, id)
		}
	}
	return out
}

func (a *App) pingComments(people []string) {
	for _, p := range people {
		a.changed(p, tComments)
	}
}

// sharedItemShown: the photo is in the share, finished and not in the trash.
func sharedItemShown(q queryRower, shareID, itemID string) bool {
	var n int
	q.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND si.item_id=?
		AND i.state='ready' AND i.trashed_at IS NULL`, shareID, itemID).Scan(&n)
	return n == 1
}

// ---- the list ----

// commentCursorRe: "<sync epoch>.<crev>", or within a walk of several pages "<sync epoch>.<upto>.<seen>": everything
// up to upto was sent, and seen was the share's comment number then (the tombstones the client still needs are all
// above it, so it is seen, not upto, that must not be below the tombstone floor; a walk from the start would otherwise
// answer reset on its second page whenever old tombstones were pruned).
var commentCursorRe = regexp.MustCompile(`^([0-9a-f]{16})\.([0-9]{1,19})(?:\.([0-9]{1,19}))?$`)

type commentOut struct {
	ID        string `json:"id"`
	ItemID    string `json:"item_id"`
	AuthorID  string `json:"author_id"`
	Epoch     int64  `json:"epoch"`
	TS        int64  `json:"ts"`
	CT        string `json:"ct"`
	Sig       string `json:"sig"`
	CreatedAt int64  `json:"created_at"`
	rev       int64
}

type heartOut struct {
	ItemID string `json:"item_id"`
	UserID string `json:"user_id"`
	At     int64  `json:"at"`
	rev    int64
}

// listComments: the share's comments and hearts for its owner and joined members, from the start (no since) or what
// changed after a cursor, a page at a time in number order ("more"); the rows of people the caller blocked are left
// out (not their tombstones); comments and hearts on photos in the trash are listed too (the apps don't show the
// photo). "reset" for a cursor of another sync epoch, ahead of the share, below its tombstone floor, or with more than
// maxCommentRemoved removals since.
func (a *App) listComments(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, _, ok := a.commentShare(w, a.db, r.PathValue("id"), u)
	if !ok {
		return
	}
	var crev, floor int64
	if err := a.db.QueryRow(`SELECT crev, ctomb_floor FROM shares WHERE id=?`, sh.ID).Scan(&crev, &floor); err != nil {
		fail(w, 404, "not found")
		return
	}
	syncEpoch := a.setting("sync_epoch")
	out := map[string]any{"comments": []commentOut{}, "hearts": []heartOut{}, "removed": []string{}, "chain": map[string]string{},
		"cursor": fmt.Sprintf("%s.%d", syncEpoch, crev), "more": false, "reset": false}
	since, fromStart := int64(0), true
	if c := r.URL.Query().Get("since"); c != "" {
		m := commentCursorRe.FindStringSubmatch(c)
		if m == nil {
			fail(w, 400, "invalid request")
			return
		}
		var err1, err2 error
		since, err1 = strconv.ParseInt(m[2], 10, 64)
		seen := since
		if m[3] != "" {
			seen, err2 = strconv.ParseInt(m[3], 10, 64)
		}
		if err1 != nil || err2 != nil {
			fail(w, 400, "invalid request")
			return
		}
		fromStart = false
		reset := m[1] != syncEpoch || since > crev || seen < since || seen > crev || seen < floor
		if !reset && m[3] == "" {
			var nt int
			if err := a.db.QueryRow(`SELECT COUNT(*) FROM (SELECT 1 FROM share_comment_tombs WHERE share_id=? AND rev>? AND rev<=? LIMIT ?)`,
				sh.ID, since, crev, maxCommentRemoved+1).Scan(&nt); err != nil {
				fail(w, 500, "server error")
				return
			}
			reset = nt > maxCommentRemoved
		}
		if reset {
			out["reset"] = true
			writeJSON(w, 200, out)
			return
		}
	}
	ctx := r.Context()
	upto := crev
	// comments, hearts and tombstones each in number order, one more than a page: a full page ends this answer at its
	// last row's number, and the other two are cut there too
	crows, err := a.db.QueryContext(ctx, `SELECT c.id, COALESCE(c.item_id,''), c.author_id, c.epoch, c.ts, c.ct, c.sig, c.created_at, c.rev
		FROM share_comments c WHERE c.share_id=? AND c.rev>? AND c.rev<=?
		AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id=? AND b.blocked_id=c.author_id) ORDER BY c.rev LIMIT ?`, sh.ID, since, crev, u.ID, commentsPage+1)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	comments := []commentOut{}
	for crows.Next() {
		var c commentOut
		if crows.Scan(&c.ID, &c.ItemID, &c.AuthorID, &c.Epoch, &c.TS, &c.CT, &c.Sig, &c.CreatedAt, &c.rev) == nil {
			comments = append(comments, c)
		}
	}
	crows.Close()
	if err := crows.Err(); err != nil {
		fail(w, 500, "server error")
		return
	}
	if len(comments) > commentsPage {
		upto = min(upto, comments[commentsPage-1].rev)
	}
	hrows, err := a.db.QueryContext(ctx, `SELECT h.item_id, h.user_id, h.at, h.rev FROM share_hearts h WHERE h.share_id=? AND h.rev>? AND h.rev<=?
		AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id=? AND b.blocked_id=h.user_id) ORDER BY h.rev LIMIT ?`, sh.ID, since, crev, u.ID, heartsPage+1)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	hearts := []heartOut{}
	for hrows.Next() {
		var h heartOut
		if hrows.Scan(&h.ItemID, &h.UserID, &h.At, &h.rev) == nil {
			hearts = append(hearts, h)
		}
	}
	hrows.Close()
	if err := hrows.Err(); err != nil {
		fail(w, 500, "server error")
		return
	}
	if len(hearts) > heartsPage {
		upto = min(upto, hearts[heartsPage-1].rev)
	}
	type tomb struct {
		rev int64
		key string
	}
	var tombs []tomb
	if !fromStart { // a walk from the start has nothing to take out
		trows, err := a.db.QueryContext(ctx, `SELECT rev, key FROM share_comment_tombs WHERE share_id=? AND rev>? AND rev<=? ORDER BY rev LIMIT ?`,
			sh.ID, since, crev, maxCommentRemoved+1)
		if err != nil {
			fail(w, 500, "server error")
			return
		}
		for trows.Next() {
			var t tomb
			if trows.Scan(&t.rev, &t.key) == nil {
				tombs = append(tombs, t)
			}
		}
		trows.Close()
		if err := trows.Err(); err != nil {
			fail(w, 500, "server error")
			return
		}
		if len(tombs) > maxCommentRemoved {
			upto = min(upto, tombs[maxCommentRemoved-1].rev)
		}
	}
	outC, outH, removed := []commentOut{}, []heartOut{}, []string{}
	for _, c := range comments {
		if c.rev <= upto {
			outC = append(outC, c)
		}
	}
	for _, h := range hearts {
		if h.rev <= upto {
			outH = append(outH, h)
		}
	}
	for _, t := range tombs {
		if t.rev <= upto {
			removed = append(removed, t.key)
		}
	}
	chain := map[string]string{}
	krows, err := a.db.QueryContext(ctx, `SELECT epoch, wrap FROM share_ckeys WHERE share_id=?`, sh.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	for krows.Next() {
		var e int64
		var wrap string
		if krows.Scan(&e, &wrap) == nil {
			chain[strconv.FormatInt(e, 10)] = wrap
		}
	}
	krows.Close()
	if err := krows.Err(); err != nil {
		fail(w, 500, "server error")
		return
	}
	out["comments"], out["hearts"], out["removed"], out["chain"] = outC, outH, removed, chain
	if upto < crev {
		out["more"] = true
		out["cursor"] = fmt.Sprintf("%s.%d.%d", syncEpoch, upto, crev)
	}
	writeJSON(w, 200, out)
}

// ---- posting and deleting ----

type commentReq struct {
	ID     string `json:"id"`
	ItemID string `json:"item_id"`
	Epoch  int64  `json:"epoch"`
	TS     int64  `json:"ts"`
	CT     string `json:"ct"`
	Sig    string `json:"sig"`
}

// postComment stores a comment the caller signed: on a photo of the share (shown: finished, not in the trash) or on
// the album as a whole, under the share's current epoch, while no one who lost access still holds that epoch's key.
func (a *App) postComment(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req commentReq
	if !readJSON(w, r, &req) {
		return
	}
	ct, err1 := b64.DecodeString(req.CT)
	sig, err2 := b64.DecodeString(req.Sig)
	if !idRe.MatchString(req.ID) || (req.ItemID != "" && !idRe.MatchString(req.ItemID)) || req.Epoch < 1 || req.Epoch > maxCommentEpoch ||
		req.TS < 0 || err1 != nil || err2 != nil || !commentCTOK(ct) || len(sig) != hybridSigLen {
		fail(w, 400, "invalid request")
		return
	}
	now := a.now()
	if d := now.Unix() - req.TS; d > int64(commentClockSkew.Seconds()) || d < -int64(commentClockSkew.Seconds()) {
		writeJSON(w, 400, map[string]string{"error": "the device's clock is off", "code": "clock"})
		return
	}
	sh, _, ok := a.commentShare(w, a.db, r.PathValue("id"), u)
	if !ok {
		return
	}
	if !a.shareOpen(sh) || !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	var pubB64 string
	a.db.QueryRow(`SELECT sig_pubkey FROM users WHERE id=?`, u.ID).Scan(&pubB64)
	pub, err := b64.DecodeString(pubB64)
	if err != nil || !verifyHybrid(pub, labelComment, commentPayload(sh.ID, uint32(req.Epoch), req.ItemID, req.ID, u.ID, uint64(req.TS), ct), sig) {
		writeJSON(w, 400, map[string]string{"error": "the comment's signature doesn't verify", "code": "signature"})
		return
	}
	// counted at once, so parallel posts can't pass the hour's limit together; given back when it doesn't go in
	counted, ok := a.comments.takeIn(u.ID)
	if !ok {
		fail(w, 429, "too many comments, try again later")
		return
	}
	posted := false
	defer func() {
		if !posted {
			a.comments.giveIn(u.ID, counted)
		}
	}()
	a.expireAlbumLinks(sh.ID)
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	// again inside the transaction: a removal or a new epoch committed meanwhile wins
	cur, _, ok := a.commentShare(w, tx, sh.ID, u)
	if !ok {
		return
	}
	if req.ItemID != "" && !sharedItemShown(tx, cur.ID, req.ItemID) {
		fail(w, 404, "not found")
		return
	}
	if req.Epoch != cur.Epoch {
		writeJSON(w, 409, map[string]any{"error": "the album's key changed; load it again", "code": "epoch_changed", "epoch": cur.Epoch})
		return
	}
	// someone lost access and still holds the current key: nothing new goes in under it (as addShareItems)
	if cur.NeedsRot || a.expiredLinkIn(tx, cur) {
		writeJSON(w, 409, map[string]string{"error": "the album's key is being renewed; try again after", "code": "needs_rotation"})
		return
	}
	var n int
	if tx.QueryRow(`SELECT COUNT(*) FROM share_comments WHERE id=?`, req.ID).Scan(&n); n != 0 {
		writeJSON(w, 409, map[string]string{"error": "a comment with this id exists", "code": "exists"})
		return
	}
	if tx.QueryRow(`SELECT COUNT(*) FROM share_comments WHERE share_id=?`, cur.ID).Scan(&n); n >= maxShareComments {
		writeJSON(w, 400, map[string]string{"error": "this album has too many comments", "code": "too_many"})
		return
	}
	var item any
	if req.ItemID != "" {
		item = req.ItemID
	}
	created := now.Unix()
	if _, err := tx.Exec(`INSERT INTO share_comments(id,share_id,item_id,author_id,epoch,ts,ct,sig,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
		req.ID, cur.ID, item, u.ID, req.Epoch, req.TS, req.CT, req.Sig, created); err != nil {
		writeJSON(w, 409, map[string]string{"error": "a comment with this id exists", "code": "exists"})
		return
	}
	people := commentPeople(tx, cur.ID)
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	posted = true
	a.pingComments(people)
	a.notifyComment(cur.ID, u.ID)
	writeJSON(w, 201, map[string]any{"ok": true, "created_at": created})
}

// notifyComment leaves the share_comment notice (no actor, never a name) for every other owner or joined member who
// didn't block the author, unless they still have one they haven't dismissed: one notice until it is dismissed.
func (a *App) notifyComment(shareID, authorID string) {
	rows, err := a.db.Query(`SELECT p.id FROM (SELECT owner_id AS id FROM shares WHERE id=? UNION SELECT user_id FROM share_members WHERE share_id=? AND state='joined') p
		WHERE p.id<>? AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id=p.id AND b.blocked_id=?)`, shareID, shareID, authorID, authorID)
	if err != nil {
		return
	}
	var to []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			to = append(to, id)
		}
	}
	rows.Close()
	for _, id := range to {
		var n int
		if a.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind=? AND dismissed=0 AND at>=?`,
			id, noticeShareComment, a.now().Add(-noticesAge).Unix()).Scan(&n) != nil || n != 0 {
			continue
		}
		if a.addNoticeBy(id, noticeShareComment, "", "", "") != 0 {
			a.changed(id, tNotices)
		}
	}
}

// deleteComment: the author (while owner or joined member) deletes their own comment, the owner any comment of the
// album. Anything else 404. Also while sharing is turned off.
func (a *App) deleteComment(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, ok := a.commentShare(w, a.db, r.PathValue("id"), u)
	if !ok {
		return
	}
	cid := r.PathValue("cid")
	if !idRe.MatchString(cid) {
		fail(w, 404, "not found")
		return
	}
	q, args := `DELETE FROM share_comments WHERE id=? AND share_id=?`, []any{cid, sh.ID}
	if state != asOwner {
		q, args = q+` AND author_id=?`, append(args, u.ID)
	}
	res, err := a.db.Exec(q, args...)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.pingComments(commentPeople(a.db, sh.ID))
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- hearts ----

// putHeart: the caller hearts a photo of the share (shown); again is fine.
func (a *App) putHeart(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, _, ok := a.commentShare(w, a.db, r.PathValue("id"), u)
	if !ok {
		return
	}
	iid := r.PathValue("item")
	if !idRe.MatchString(iid) || !sharedItemShown(a.db, sh.ID, iid) {
		fail(w, 404, "not found")
		return
	}
	if !a.shareOpen(sh) || !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	if !a.hearts.take(u.ID) {
		fail(w, 429, "too many hearts, try again later")
		return
	}
	// only while the caller is still in the share and the photo still in it (checked in the same statement)
	res, err := a.db.Exec(`INSERT OR IGNORE INTO share_hearts(share_id,item_id,user_id,at)
		SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM share_items WHERE share_id=? AND item_id=?)
		AND (EXISTS (SELECT 1 FROM shares WHERE id=? AND owner_id=?) OR EXISTS (SELECT 1 FROM share_members WHERE share_id=? AND user_id=? AND state='joined'))`,
		sh.ID, iid, u.ID, a.now().Unix(), sh.ID, iid, sh.ID, u.ID, sh.ID, u.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if rowsAffected(res, nil) == 1 {
		a.pingComments(commentPeople(a.db, sh.ID))
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// deleteHeart takes the caller's heart back (200 also when there was none).
func (a *App) deleteHeart(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, _, ok := a.commentShare(w, a.db, r.PathValue("id"), u)
	if !ok {
		return
	}
	iid := r.PathValue("item")
	if !idRe.MatchString(iid) {
		fail(w, 404, "not found")
		return
	}
	res, err := a.db.Exec(`DELETE FROM share_hearts WHERE share_id=? AND item_id=? AND user_id=?`, sh.ID, iid, u.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if rowsAffected(res, nil) == 1 {
		a.pingComments(commentPeople(a.db, sh.ID))
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- upkeep and restore ----

// pruneCommentTombs drops comment tombstones older than tombRetention (and a share's beyond maxCommentRemoved): a
// cursor from before them answers "reset".
func (a *App) pruneCommentTombs() {
	cutoff := a.now().Add(-tombRetention).Unix()
	tx, err := a.db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE shares SET ctomb_floor=MAX(ctomb_floor, (SELECT MAX(rev) FROM share_comment_tombs t WHERE t.share_id=shares.id AND t.at<?))
			WHERE id IN (SELECT share_id FROM share_comment_tombs WHERE at<?)`, []any{cutoff, cutoff}},
		{`DELETE FROM share_comment_tombs WHERE at<?`, []any{cutoff}},
		{`UPDATE shares SET ctomb_floor=MAX(ctomb_floor,
				(SELECT rev FROM share_comment_tombs t WHERE t.share_id=shares.id ORDER BY rev DESC LIMIT 1 OFFSET ?))
			WHERE id IN (SELECT share_id FROM share_comment_tombs GROUP BY share_id HAVING COUNT(*) > ?)`, []any{maxCommentRemoved, maxCommentRemoved}},
		{`DELETE FROM share_comment_tombs WHERE rev<=(SELECT ctomb_floor FROM shares WHERE id=share_comment_tombs.share_id)`, nil},
	} {
		if _, err := tx.Exec(q.sql, q.args...); err != nil {
			return
		}
	}
	tx.Commit()
}

// carryComments takes over, at a restore (carrySharing, after the shares' rows), the replaced database's comments,
// hearts and comment key chain, for the shares, photos in them and accounts the restored data has: a restore brings
// photos back, it doesn't bring back a comment deleted since or lose one written since. The change numbers never go
// below the replaced database's; the cursors start a new sync epoch anyway, so the tombstones go. Only from a replaced
// database that had comments.
func carryComments(tx *sql.Tx) error {
	var tables, cols int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM prev.sqlite_master WHERE type='table' AND name IN ('share_comments','share_hearts','share_ckeys')`).Scan(&tables); err != nil {
		return err
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('shares','prev') WHERE name='crev'`).Scan(&cols); err != nil {
		return err
	}
	if tables != 3 || cols != 1 {
		return nil
	}
	for _, q := range []string{
		`DELETE FROM main.share_comments`,
		`DELETE FROM main.share_hearts`,
		`DELETE FROM main.share_ckeys`,
		`INSERT OR IGNORE INTO main.share_comments(id,share_id,item_id,author_id,epoch,ts,ct,sig,created_at)
			SELECT id,share_id,item_id,author_id,epoch,ts,ct,sig,created_at FROM prev.share_comments c
			WHERE share_id IN (SELECT id FROM main.shares) AND author_id IN (SELECT id FROM main.users)
			AND (item_id IS NULL OR EXISTS (SELECT 1 FROM main.share_items si WHERE si.share_id=c.share_id AND si.item_id=c.item_id)) ORDER BY rev`,
		`INSERT OR IGNORE INTO main.share_hearts(share_id,item_id,user_id,at)
			SELECT share_id,item_id,user_id,at FROM prev.share_hearts h WHERE user_id IN (SELECT id FROM main.users)
			AND EXISTS (SELECT 1 FROM main.share_items si WHERE si.share_id=h.share_id AND si.item_id=h.item_id) ORDER BY rev`,
		`INSERT OR IGNORE INTO main.share_ckeys(share_id,epoch,wrap) SELECT share_id,epoch,wrap FROM prev.share_ckeys WHERE share_id IN (SELECT id FROM main.shares)`,
		`UPDATE main.shares SET crev=MAX(shares.crev, p.crev) FROM prev.shares p WHERE p.id=shares.id`,
		`DELETE FROM main.share_comment_tombs`,
		`UPDATE main.shares SET ctomb_floor=crev`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return nil
}
