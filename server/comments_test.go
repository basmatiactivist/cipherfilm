package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ---- helpers: a comment as the author's device makes it, the list as the apps apply it ----

// commentSigned is a comment body signed by sg for the place given (the caller may change fields afterwards).
func (m *mShare) commentSigned(sg *signer, author, item string, epoch uint32, ts int64, ct []byte) map[string]any {
	id := randID()
	sig := sg.sign(labelComment, commentPayload(m.id, epoch, item, id, author, uint64(ts), ct))
	return map[string]any{"id": id, "item_id": item, "epoch": epoch, "ts": ts, "ct": b64.EncodeToString(ct), "sig": b64.EncodeToString(sig)}
}

func (m *mShare) commentBody(s *sharer, item string) map[string]any {
	return m.commentSigned(s.sg, s.id, item, m.epoch, m.e.app.now().Unix(), randBytes(minCommentCT))
}

func (m *mShare) postC(s *sharer, body map[string]any) (int, map[string]any) {
	return s.c.do("POST", m.path("/comments"), body, true)
}

func (m *mShare) comment(s *sharer, item string) (int, map[string]any, string) {
	b := m.commentBody(s, item)
	code, out := m.postC(s, b)
	return code, out, b["id"].(string)
}

func (m *mShare) mustComment(s *sharer, item string) string {
	m.e.t.Helper()
	code, out, id := m.comment(s, item)
	if code != 201 || out["ok"] != true || out["created_at"] == nil {
		m.e.t.Fatalf("comment: %d %v", code, out)
	}
	return id
}

func (m *mShare) heart(s *sharer, method, item string) (int, map[string]any) {
	return s.c.do(method, m.path("/items/"+item+"/heart"), nil, true)
}

func (m *mShare) commentPage(s *sharer, since string) (int, map[string]any) {
	return s.c.do("GET", m.path("/comments?since="+url.QueryEscape(since)), nil, false)
}

// cstate is what an app holds of a share's comments (as applyCommentsPage in web/src/crypto/commentview.ts).
type cstate struct {
	comments map[string]map[string]any
	hearts   map[string]map[string]any
	chain    map[string]string
	cursor   string
	pages    int
}

func newCState() *cstate {
	return &cstate{comments: map[string]map[string]any{}, hearts: map[string]map[string]any{}, chain: map[string]string{}}
}

// apply applies one page: the removals first, then the rows (a row listed is current).
func (st *cstate) apply(page map[string]any) {
	for _, r := range page["removed"].([]any) {
		k := r.(string)
		if strings.HasPrefix(k, "c:") {
			delete(st.comments, k[2:])
		} else if strings.HasPrefix(k, "h:") {
			delete(st.hearts, k[2:])
		}
	}
	for _, x := range page["comments"].([]any) {
		c := x.(map[string]any)
		st.comments[c["id"].(string)] = c
	}
	for _, x := range page["hearts"].([]any) {
		h := x.(map[string]any)
		st.hearts[h["item_id"].(string)+":"+h["user_id"].(string)] = h
	}
	for k, v := range page["chain"].(map[string]any) {
		st.chain[k] = v.(string)
	}
	st.cursor = page["cursor"].(string)
	st.pages++
}

// sync loads every page after the state's cursor (from the start when it has none); a reset starts over.
func (m *mShare) sync(s *sharer, st *cstate) *cstate {
	m.e.t.Helper()
	for range 1000 {
		code, page := m.commentPage(s, st.cursor)
		if code != 200 {
			m.e.t.Fatalf("comments: %d %v", code, page)
		}
		if page["reset"] == true {
			*st = *newCState()
			continue
		}
		st.apply(page)
		if page["more"] != true {
			return st
		}
	}
	m.e.t.Fatal("the list doesn't end")
	return nil
}

func (m *mShare) allComments(s *sharer) *cstate { return m.sync(s, newCState()) }

func commentKeys(st *cstate) string {
	var ks []string
	for k := range st.comments {
		ks = append(ks, k)
	}
	return strings.Join(sortedS(ks), ",")
}

func sortedS(s []string) []string {
	out := append([]string(nil), s...)
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func joinS(s ...string) string { return strings.Join(sortedS(s), ",") }

func countWhere(e *env, q string, args ...any) int {
	e.t.Helper()
	var n int
	if err := e.app.db.QueryRow(q, args...).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

func shareComments(t *testing.T, n int) (*env, []*sharer, *mShare, string) {
	e, p := sharingEnv(t, n)
	m := e.newShare(p[0], "album")
	it := e.readyItem(p[0].c)
	if code, out := m.add(p[0], 1, it); code != 200 {
		t.Fatalf("add: %d %v", code, out)
	}
	return e, p, m, it
}

// ---- the format ----

type commentVec struct {
	ItemID    *string `json:"item_id"`
	CommentID string  `json:"comment_id"`
	TS        uint64  `json:"ts"`
	Epoch     uint32  `json:"epoch"`
	CT        string  `json:"ct"`
	Payload   string  `json:"payload"`
	Sig       string  `json:"sig"`
}

// The server builds the signed payload P itself, byte for byte as the web app (tools/decrypt/testdata/comments.json,
// written by web/src/crypto/vectors.gen.test.ts), and verifies the author's signature over it.
func TestCommentVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "tools", "decrypt", "testdata", "comments.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		ShareID         string `json:"share_id"`
		AuthorID        string `json:"author_id"`
		AuthorSigPubkey string `json:"author_sig_pubkey"`
		Prev            struct {
			Epoch int    `json:"epoch"`
			Wrap  string `json:"wrap"`
		} `json:"prev"`
		Item  commentVec `json:"item"`
		Album commentVec `json:"album"`
		Old   commentVec `json:"old"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	pub, err := b64.DecodeString(v.AuthorSigPubkey)
	if err != nil || len(pub) != sigPubkeyLen {
		t.Fatalf("sig pubkey: %v %d", err, len(pub))
	}
	for name, c := range map[string]commentVec{"item": v.Item, "album": v.Album, "old": v.Old} {
		item := ""
		if c.ItemID != nil {
			item = *c.ItemID
		}
		ct, _ := b64.DecodeString(c.CT)
		want, _ := b64.DecodeString(c.Payload)
		sig, _ := b64.DecodeString(c.Sig)
		if !commentCTOK(ct) {
			t.Fatalf("%s: ct length %d refused", name, len(ct))
		}
		got := commentPayload(v.ShareID, c.Epoch, item, c.CommentID, v.AuthorID, c.TS, ct)
		if len(got) != commentPayloadLen || !bytes.Equal(got, want) {
			t.Fatalf("%s: payload\n got %x\nwant %x", name, got, want)
		}
		if !verifyHybrid(pub, labelComment, got, sig) {
			t.Fatalf("%s: the signature doesn't verify", name)
		}
		// any other place doesn't
		for _, other := range [][]byte{
			commentPayload(v.ShareID, c.Epoch, item, c.CommentID, v.AuthorID, c.TS+1, ct),
			commentPayload(v.ShareID, c.Epoch+1, item, c.CommentID, v.AuthorID, c.TS, ct),
			commentPayload(v.ShareID, c.Epoch, randID(), c.CommentID, v.AuthorID, c.TS, ct),
			commentPayload(v.ShareID, c.Epoch, item, randID(), v.AuthorID, c.TS, ct),
			commentPayload(v.ShareID, c.Epoch, item, c.CommentID, v.AuthorID, c.TS, append([]byte{}, ct[:len(ct)-1]...)),
		} {
			if verifyHybrid(pub, labelComment, other, sig) {
				t.Fatalf("%s: verifies for another place", name)
			}
		}
		if verifyHybrid(pub, labelRoster, got, sig) {
			t.Fatalf("%s: verifies under another label", name)
		}
	}
	if w, err := b64.DecodeString(v.Prev.Wrap); err != nil || len(w) != wrappedLen {
		t.Fatalf("prev wrap: %d bytes", len(w))
	}
	for n, ok := range map[int]bool{minCommentCT: true, maxCommentCT: true, minCommentCT - 1: false, minCommentCT + 1: false, 41: false, maxCommentCT + 64: false} {
		if commentCTOK(make([]byte, n)) != ok {
			t.Fatalf("ct length %d: want %v", n, ok)
		}
	}
}

// ---- who may ----

func TestCommentsOwnerAndMembers(t *testing.T) {
	e, p, m, it := shareComments(t, 4)
	owner, view, add, inv, stranger := p[0], p[1], p[2], p[3], p[4]
	m.join(view, roleView)
	m.join(add, roleAdd)
	if code, _ := m.invite(inv, roleAdd); code != 201 {
		t.Fatal("invite")
	}
	c1 := m.mustComment(owner, it)
	c2 := m.mustComment(view, "") // a member who can only view comments too
	c3 := m.mustComment(add, it)
	for _, s := range []*sharer{owner, view, add} {
		st := m.allComments(s)
		if commentKeys(st) != joinS(c1, c2, c3) {
			t.Fatalf("%s sees %s", s.email, commentKeys(st))
		}
		c := st.comments[c2]
		if c["item_id"] != "" || c["author_id"] != view.id || c["epoch"] != float64(1) || c["ts"] == nil || c["ct"] == "" || c["sig"] == "" || c["created_at"] == nil {
			t.Fatalf("album comment: %v", c)
		}
		if st.comments[c1]["item_id"] != it || keysOf(c) != "author_id,created_at,ct,epoch,id,item_id,sig,ts" {
			t.Fatalf("item comment: %v", st.comments[c1])
		}
	}
	// an invited person and another account: 404 everywhere
	for _, s := range []*sharer{inv, stranger} {
		if code, _ := m.commentPage(s, ""); code != 404 {
			t.Fatalf("%s lists: %d", s.email, code)
		}
		if code, _, _ := m.comment(s, it); code != 404 {
			t.Fatalf("%s posts: %d", s.email, code)
		}
		if code, _, _ := m.comment(s, ""); code != 404 {
			t.Fatalf("%s posts on the album: %d", s.email, code)
		}
		if code, _ := s.c.do("DELETE", m.path("/comments/"+c1), nil, true); code != 404 {
			t.Fatalf("%s deletes: %d", s.email, code)
		}
		for _, method := range []string{"PUT", "DELETE"} {
			if code, _ := m.heart(s, method, it); code != 404 {
				t.Fatalf("%s %s heart: %d", s.email, method, code)
			}
		}
	}
	if code, _ := stranger.c.do("GET", "/api/shares/"+randID()+"/comments", nil, false); code != 404 {
		t.Fatalf("no such share: %d", code)
	}
	if code, _ := owner.c.do("GET", "/api/shares/xyz/comments", nil, false); code != 404 {
		t.Fatalf("bad share id: %d", code)
	}
	// a selection has no comments
	sel := e.newShare(owner, "selection")
	if code, _ := sel.commentPage(owner, ""); code != 404 {
		t.Fatalf("selection list: %d", code)
	}
	if code, _, _ := sel.comment(owner, ""); code != 404 {
		t.Fatalf("selection post: %d", code)
	}
	if code, _ := sel.heart(owner, "PUT", it); code != 404 {
		t.Fatalf("selection heart: %d", code)
	}
	// deleting: the author their own, the owner any; a member never another's
	for _, x := range []struct {
		s    *sharer
		id   string
		want int
	}{{view, c3, 404}, {add, c1, 404}, {view, "zz", 404}, {view, c2, 200}, {view, c2, 404}, {owner, c3, 200}, {owner, c1, 200}, {owner, randID(), 404}} {
		if code, _ := x.s.c.do("DELETE", m.path("/comments/"+x.id), nil, true); code != x.want {
			t.Fatalf("%s deletes %s: %d, want %d", x.s.email, x.id, code, x.want)
		}
	}
	if st := m.allComments(add); len(st.comments) != 0 {
		t.Fatalf("left: %v", st.comments)
	}
}

func TestCommentsOfRemovedAndLeftMembers(t *testing.T) {
	_, p, m, it := shareComments(t, 3)
	owner, m1, m2, m3 := p[0], p[1], p[2], p[3]
	m.join(m1, roleAdd)
	m.join(m2, roleView)
	m.join(m3, roleView)
	c := m.mustComment(m1, it)
	mine := m.mustComment(m2, "")
	if code, _ := m.heart(m1, "PUT", it); code != 200 {
		t.Fatal("heart")
	}
	if code, out := m.remove(m1.id); code != 200 {
		t.Fatalf("remove: %d %v", code, out)
	}
	// the removed member: nothing, at once
	if code, _ := m.commentPage(m1, ""); code != 404 {
		t.Fatalf("list: %d", code)
	}
	if code, _, _ := m.comment(m1, it); code != 404 {
		t.Fatalf("post: %d", code)
	}
	if code, _ := m1.c.do("DELETE", m.path("/comments/"+c), nil, true); code != 404 {
		t.Fatalf("delete own: %d", code)
	}
	for _, method := range []string{"PUT", "DELETE"} {
		if code, _ := m.heart(m1, method, it); code != 404 {
			t.Fatalf("%s heart: %d", method, code)
		}
	}
	// the removed person still holds the current key: nothing new goes in under it until the new epoch
	if code, out, _ := m.comment(m2, ""); code != 409 || out["code"] != "needs_rotation" {
		t.Fatalf("while a new key is due: %d %v", code, out)
	}
	// their comment stays (they wrote it while in); the owner can delete it
	if st := m.allComments(owner); st.comments[c] == nil || len(st.hearts) != 1 {
		t.Fatalf("after the removal: %v %v", st.comments, st.hearts)
	}
	m.rotate()
	old := m.commentSigned(m2.sg, m2.id, "", m.epoch-1, m.e.app.now().Unix(), randBytes(minCommentCT))
	if code, out := m.postC(m2, old); code != 409 || out["code"] != "epoch_changed" || out["epoch"] != float64(m.epoch) {
		t.Fatalf("old epoch: %d %v", code, out)
	}
	m.mustComment(m2, it)
	if code, _ := owner.c.do("DELETE", m.path("/comments/"+c), nil, true); code != 200 {
		t.Fatalf("owner deletes a removed member's comment: %d", code)
	}
	// a member who leaves: a new key is due as well
	if code := m.leave(m3); code != 200 {
		t.Fatal("leave")
	}
	if code, out, _ := m.comment(owner, it); code != 409 || out["code"] != "needs_rotation" {
		t.Fatalf("after a member left: %d %v", code, out)
	}
	if code, _ := m.commentPage(m3, ""); code != 404 {
		t.Fatalf("who left lists: %d", code)
	}
	// deleting and hearts don't wait for the new key
	if code, _ := m2.c.do("DELETE", m.path("/comments/"+mine), nil, true); code != 200 {
		t.Fatalf("delete while a new key is due: %d", code)
	}
	if code, _ := m.heart(m2, "PUT", it); code != 200 {
		t.Fatalf("heart while a new key is due: %d", code)
	}
}

// ---- what a comment must be ----

func TestCommentChecks(t *testing.T) {
	e, p, m, it := shareComments(t, 1)
	owner, m1 := p[0], p[1]
	m.join(m1, roleAdd)
	now := e.app.now().Unix()
	code400 := func(step string, body map[string]any, wantCode string) {
		t.Helper()
		code, out := m.postC(owner, body)
		if code != 400 || (wantCode != "" && out["code"] != wantCode) {
			t.Fatalf("%s: %d %v", step, code, out)
		}
	}
	// lengths: 1+24+16+64k, k ≥ 1, at most 4073
	for _, n := range []int{minCommentCT - 64, minCommentCT - 1, minCommentCT + 1, maxCommentCT + 64, 0} {
		code400(fmt.Sprintf("ct of %d bytes", n), m.commentSigned(owner.sg, owner.id, it, m.epoch, now, randBytes(n)), "")
	}
	if code, out := m.postC(owner, m.commentSigned(owner.sg, owner.id, it, m.epoch, now, randBytes(maxCommentCT))); code != 201 {
		t.Fatalf("the longest: %d %v", code, out)
	}
	// fields
	for k, v := range map[string]any{"id": "ABC", "item_id": "xyz", "epoch": 0, "ts": -1, "ct": "!!", "sig": rb(100)} {
		b := m.commentBody(owner, it)
		b[k] = v
		code400("bad "+k, b, "")
	}
	code400("unknown field", with(m.commentBody(owner, it), "text", "hello"), "")
	// the clock
	code400("from the past", m.commentSigned(owner.sg, owner.id, it, m.epoch, now-16*60, randBytes(minCommentCT)), "clock")
	code400("from the future", m.commentSigned(owner.sg, owner.id, it, m.epoch, now+16*60, randBytes(minCommentCT)), "clock")
	if code, _ := m.postC(owner, m.commentSigned(owner.sg, owner.id, it, m.epoch, now-14*60, randBytes(minCommentCT))); code != 201 {
		t.Fatal("within the clock's leeway")
	}
	// the signature: someone else's key, or any field other than the signed one
	code400("signed by someone else", m.commentSigned(m1.sg, owner.id, it, m.epoch, now, randBytes(minCommentCT)), "signature")
	code400("signed as someone else", m.commentSigned(owner.sg, m1.id, it, m.epoch, now, randBytes(minCommentCT)), "signature")
	other := e.readyItem(owner.c)
	m.add(owner, 1, other)
	for k, v := range map[string]any{"item_id": other, "ts": now - 60, "ct": rb(minCommentCT), "id": randID()} {
		b := m.commentBody(owner, it)
		b[k] = v
		code400("changed "+k, b, "signature")
	}
	b := m.commentBody(owner, it)
	b["item_id"] = ""
	code400("moved to the album", b, "signature")
	b = m.commentBody(owner, "")
	b["item_id"] = it
	code400("moved to a photo", b, "signature")
	// owner's signed comment, posted by m1: the server builds P with the caller as author
	if code, out := m.postC(m1, m.commentSigned(owner.sg, owner.id, it, m.epoch, now, randBytes(minCommentCT))); code != 400 || out["code"] != "signature" {
		t.Fatalf("someone else's signed comment posted: %d %v", code, out)
	}
	// the same id again
	b = m.commentBody(owner, it)
	if code, _ := m.postC(owner, b); code != 201 {
		t.Fatal("first")
	}
	if code, out := m.postC(owner, b); code != 409 || out["code"] != "exists" {
		t.Fatalf("again: %d %v", code, out)
	}
	// the epoch
	b = m.commentSigned(owner.sg, owner.id, it, m.epoch+1, now, randBytes(minCommentCT))
	if code, out := m.postC(owner, b); code != 409 || out["code"] != "epoch_changed" || out["epoch"] != float64(1) {
		t.Fatalf("wrong epoch: %d %v", code, out)
	}
	// the photo: in the share, finished, not in the trash
	mineNotShared := e.readyItem(owner.c)
	for name, id := range map[string]string{"no such item": randID(), "not in the share": mineNotShared} {
		if code, _ := m.postC(owner, m.commentBody(owner, id)); code != 404 {
			t.Fatalf("%s: %d", name, code)
		}
	}
	if code, _ := owner.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{other}}, true); code != 200 {
		t.Fatal("trash")
	}
	if code, _ := m.postC(owner, m.commentBody(owner, other)); code != 404 {
		t.Fatalf("in the trash: %d", code)
	}
	if code, _ := m.heart(owner, "PUT", other); code != 404 {
		t.Fatalf("heart in the trash: %d", code)
	}
	// one member holds at most memberShareComments of them; the owner still gets in
	fill := func(n int, author string) {
		t.Helper()
		if _, err := e.app.db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
		INSERT INTO share_comments(id,share_id,item_id,author_id,epoch,ts,ct,sig,created_at)
		SELECT lower(hex(randomblob(16))), ?, NULL, ?, 1, 0, '', '', 0 FROM n`, n, m.id, author); err != nil {
			t.Fatal(err)
		}
	}
	fill(memberShareComments, m1.id)
	if code, out, _ := m.comment(m1, ""); code != 400 || out["code"] != "too_many" {
		t.Fatalf("over one member's share: %d %v", code, out)
	}
	if code, out, _ := m.comment(owner, ""); code != 201 {
		t.Fatalf("owner after a member's share is full: %d %v", code, out)
	}
	if _, err := e.app.db.Exec(`DELETE FROM share_comments WHERE author_id=?`, m1.id); err != nil {
		t.Fatal(err)
	}
	// at most maxShareComments per share
	if _, err := e.app.db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
		INSERT INTO share_comments(id,share_id,item_id,author_id,epoch,ts,ct,sig,created_at)
		SELECT lower(hex(randomblob(16))), ?, NULL, ?, 1, 0, '', '', 0 FROM n`, maxShareComments, m.id, owner.id); err != nil {
		t.Fatal(err)
	}
	if code, out, _ := m.comment(m1, ""); code != 400 || out["code"] != "too_many" {
		t.Fatalf("over the cap: %d %v", code, out)
	}
}

// ---- hearts ----

func TestHearts(t *testing.T) {
	e, p, m, it := shareComments(t, 2)
	owner, view, add := p[0], p[1], p[2]
	m.join(view, roleView)
	m.join(add, roleAdd)
	theirs := e.readyItem(add.c)
	m.add(add, 1, theirs)
	for range 2 { // again is fine
		if code, out := m.heart(view, "PUT", it); code != 200 || out["ok"] != true {
			t.Fatalf("heart: %d %v", code, out)
		}
	}
	m.heart(owner, "PUT", it)
	m.heart(owner, "PUT", theirs)
	st := m.allComments(add)
	if heartKeys(st.hearts) != joinS(it+":"+view.id, it+":"+owner.id, theirs+":"+owner.id) {
		t.Fatalf("hearts: %v", heartKeys(st.hearts))
	}
	h := st.hearts[it+":"+view.id]
	if h["at"] == nil || keysOf(h) != "at,item_id,user_id" {
		t.Fatalf("heart: %v", h)
	}
	for range 2 { // taking it back: also when there is none
		if code, _ := m.heart(view, "DELETE", it); code != 200 {
			t.Fatalf("delete: %d", code)
		}
	}
	cursor := st.cursor
	m.sync(add, st)
	if _, ok := st.hearts[it+":"+view.id]; ok || len(st.hearts) != 2 {
		t.Fatalf("after taking back: %v", heartKeys(st.hearts))
	}
	_, page := m.commentPage(add, cursor)
	if fmt.Sprint(page["removed"]) != "[h:"+it+":"+view.id+"]" {
		t.Fatalf("removed: %v", page["removed"])
	}
	// again after taking it back: listed again (removals are applied before rows)
	m.heart(view, "PUT", it)
	m.heart(view, "DELETE", it)
	m.heart(view, "PUT", it)
	if m.sync(add, st); len(st.hearts) != 3 {
		t.Fatalf("hearted again: %v", heartKeys(st.hearts))
	}
	// only photos of the share
	for _, id := range []string{randID(), e.readyItem(owner.c), "nothex"} {
		if code, _ := m.heart(owner, "PUT", id); code != 404 {
			t.Fatalf("heart on %s: %d", id, code)
		}
	}
	// a photo in the trash keeps its hearts (the apps don't show it)
	if code, _ := add.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{theirs}}, true); code != 200 {
		t.Fatal("trash")
	}
	if st := m.allComments(view); len(st.hearts) != 3 {
		t.Fatalf("trashed photo's hearts: %v", heartKeys(st.hearts))
	}
}

// ---- the list ----

func TestCommentsSince(t *testing.T) {
	e, p, m, it := shareComments(t, 1)
	owner, m1 := p[0], p[1]
	m.join(m1, roleView)
	defer func(c, h int) { commentsPage, heartsPage = c, h }(commentsPage, heartsPage)
	commentsPage, heartsPage = 2, 2
	items := []string{it}
	for range 2 {
		x := e.readyItem(owner.c)
		m.add(owner, 1, x)
		items = append(items, x)
	}
	var ids []string
	for i := range 5 {
		ids = append(ids, m.mustComment(owner, items[i%3]))
		if i < 3 {
			m.heart(m1, "PUT", items[i])
		}
	}
	st := m.allComments(m1)
	if commentKeys(st) != joinS(ids...) || len(st.hearts) != 3 || st.pages < 3 {
		t.Fatalf("from the start: %d comments, %d hearts, %d pages", len(st.comments), len(st.hearts), st.pages)
	}
	if strings.Count(st.cursor, ".") != 1 {
		t.Fatalf("the last page's cursor: %s", st.cursor)
	}
	// nothing new: an empty answer, the same cursor
	code, page := m.commentPage(m1, st.cursor)
	if code != 200 || page["cursor"] != st.cursor || len(page["comments"].([]any)) != 0 || len(page["removed"].([]any)) != 0 || page["more"] != false {
		t.Fatalf("nothing new: %d %v", code, page)
	}
	// what changed
	before := st.cursor
	owner.c.do("DELETE", m.path("/comments/"+ids[0]), nil, true)
	m.heart(m1, "DELETE", items[1])
	fresh := m.mustComment(m1, "")
	code, page = m.commentPage(m1, before)
	if code != 200 || fmt.Sprint(page["removed"]) != fmt.Sprintf("[c:%s h:%s:%s]", ids[0], items[1], m1.id) {
		t.Fatalf("removed: %v", page["removed"])
	}
	if cs := page["comments"].([]any); len(cs) != 1 || cs[0].(map[string]any)["id"] != fresh {
		t.Fatalf("new: %v", cs)
	}
	m.sync(m1, st)
	if commentKeys(st) != joinS(append(ids[1:], fresh)...) || len(st.hearts) != 2 {
		t.Fatalf("after the changes: %s %v", commentKeys(st), heartKeys(st.hearts))
	}
	// a cursor that doesn't fit: reset
	crev := countWhere(e, `SELECT crev FROM shares WHERE id=?`, m.id)
	sync := e.app.setting("sync_epoch")
	otherSync := "0000000000000000"
	if sync == otherSync {
		otherSync = "1111111111111111"
	}
	for _, c := range []string{otherSync + "." + fmt.Sprint(crev), fmt.Sprintf("%s.%d", sync, crev+1), fmt.Sprintf("%s.3.2", sync), fmt.Sprintf("%s.1.%d", sync, crev+1)} {
		code, page := m.commentPage(m1, c)
		if code != 200 || page["reset"] != true || len(page["comments"].([]any)) != 0 {
			t.Fatalf("cursor %s: %d %v", c, code, page)
		}
	}
	for _, c := range []string{"x", sync, sync + ".1.2.3", sync + ".-1"} {
		if code, _ := m.commentPage(m1, c); code != 400 {
			t.Fatalf("malformed cursor %s: %d", c, code)
		}
	}
	// pruned tombstones: an older cursor resets, a walk from the start still ends (its own cursors aren't below the floor)
	e.app.db.Exec(`UPDATE share_comment_tombs SET at=0 WHERE share_id=?`, m.id)
	e.app.pruneCommentTombs()
	if countWhere(e, `SELECT COUNT(*) FROM share_comment_tombs WHERE share_id=?`, m.id) != 0 || countWhere(e, `SELECT ctomb_floor FROM shares WHERE id=?`, m.id) == 0 {
		t.Fatal("not pruned")
	}
	if _, page := m.commentPage(m1, before); page["reset"] != true {
		t.Fatalf("below the floor: %v", page)
	}
	m.heart(m1, "DELETE", items[0]) // a tombstone above the floor
	if st2 := m.allComments(m1); commentKeys(st2) != commentKeys(st) || len(st2.hearts) != 1 || st2.pages < 3 {
		t.Fatalf("walk after pruning: %s, %d hearts, %d pages", commentKeys(st2), len(st2.hearts), st2.pages)
	}
	if m.sync(m1, st); len(st.hearts) != 1 {
		t.Fatalf("incremental after pruning: %v", heartKeys(st.hearts))
	}
	// more removals since a cursor than one answer takes: reset
	cur := st.cursor
	e.app.db.Exec(`UPDATE shares SET crev=crev+? WHERE id=?`, maxCommentRemoved+100, m.id)
	for i := 1; i <= maxCommentRemoved+1; i++ {
		e.app.db.Exec(`INSERT INTO share_comment_tombs(share_id,rev,key,at) VALUES (?,?,?,?)`, m.id, crev+10+i, "c:"+randID(), time.Now().Unix())
	}
	if _, page := m.commentPage(m1, cur); page["reset"] != true {
		t.Fatal("too many removals")
	}
	// a walk from the start goes past them, a page at a time
	if st3 := m.allComments(m1); commentKeys(st3) != commentKeys(st) {
		t.Fatalf("walk with many tombstones: %s", commentKeys(st3))
	}
	// the janitor keeps at most maxCommentRemoved per share
	e.app.pruneCommentTombs()
	if n := countWhere(e, `SELECT COUNT(*) FROM share_comment_tombs WHERE share_id=?`, m.id); n != maxCommentRemoved {
		t.Fatalf("kept %d tombstones", n)
	}
}

func TestBlockedAuthorsCommentsLeftOut(t *testing.T) {
	_, p, m, it := shareComments(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m.join(m1, roleAdd)
	m.join(m2, roleView)
	c := m.mustComment(m1, it)
	m.heart(m1, "PUT", it)
	mine := m.mustComment(m2, "")
	if code, _ := m2.block(m1.id); code != 204 {
		t.Fatal("block")
	}
	st := m.allComments(m2)
	if commentKeys(st) != mine || len(st.hearts) != 0 {
		t.Fatalf("the blocker sees: %s %v", commentKeys(st), heartKeys(st.hearts))
	}
	if st := m.allComments(owner); commentKeys(st) != joinS(c, mine) || len(st.hearts) != 1 {
		t.Fatalf("the owner sees: %s", commentKeys(st))
	}
	// a tombstone of theirs still comes (it names nothing new)
	cursor := st.cursor
	m1.c.do("DELETE", m.path("/comments/"+c), nil, true)
	if _, page := m.commentPage(m2, cursor); fmt.Sprint(page["removed"]) != "[c:"+c+"]" {
		t.Fatalf("removed: %v", page["removed"])
	}
	// no notice to the blocker for their comment; the owner gets one
	dismissAll(t, m2, commentNotices(t, m2))
	dismissAll(t, owner, commentNotices(t, owner))
	m.mustComment(m1, "")
	if n := len(commentNotices(t, m2)); n != 0 {
		t.Fatalf("the blocker was told: %d", n)
	}
	if n := len(commentNotices(t, owner)); n != 1 {
		t.Fatalf("owner: %d", n)
	}
	// unblocked: listed again
	m2.c.do("DELETE", "/api/me/blocks/"+m1.id, nil, true)
	if st := m.allComments(m2); len(st.comments) != 2 || len(st.hearts) != 1 {
		t.Fatalf("after unblocking: %s", commentKeys(st))
	}
}

// ---- what takes them along ----

func TestCommentCascades(t *testing.T) {
	e, p, m, it := shareComments(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m.join(m1, roleAdd)
	m.join(m2, roleAdd)
	other := e.readyItem(owner.c)
	m.add(owner, 1, other)
	theirs := e.readyItem(m1.c)
	m.add(m1, 1, theirs)
	onIt := m.mustComment(m1, it)
	onAlbum := m.mustComment(m1, "")
	onOther := m.mustComment(m2, other)
	onTheirs := m.mustComment(owner, theirs)
	byM2 := m.mustComment(m2, "")
	m.heart(m1, "PUT", it)
	m.heart(m2, "PUT", other)
	m.heart(m2, "PUT", theirs)
	st := m.allComments(owner)
	cursor := st.cursor
	// the photo taken out of the share: its comments and hearts go
	if code, _ := owner.c.do("DELETE", m.path("/items/"+it), nil, true); code != 200 {
		t.Fatal("take out")
	}
	_, page := m.commentPage(owner, cursor)
	if joinS(toStrings(page["removed"])...) != joinS("c:"+onIt, "h:"+it+":"+m1.id) {
		t.Fatalf("removed: %v", page["removed"])
	}
	// a member who leaves takes their photos out, with the comments and hearts on them
	if code := m.leave(m1); code != 200 {
		t.Fatal("leave")
	}
	st = m.sync(owner, st)
	if commentKeys(st) != joinS(onAlbum, onOther, byM2) || heartKeys(st.hearts) != other+":"+m2.id {
		t.Fatalf("after leaving: %s %v", commentKeys(st), heartKeys(st.hearts))
	}
	_ = onTheirs
	// an account deleted: its comments and hearts go
	if code, out := m2.c.do("DELETE", "/api/me", map[string]any{"current_auth": m2.b["auth"]}, true); code != 200 {
		t.Fatalf("delete account: %d %v", code, out)
	}
	if st = m.sync(owner, st); commentKeys(st) != onAlbum || len(st.hearts) != 0 {
		t.Fatalf("after the account deletion: %s %v", commentKeys(st), heartKeys(st.hearts))
	}
	// the share stopped: everything goes, no tombstones left
	m.leaveModel(m2.id)
	m.prevWrap = rb(wrappedLen)
	m.rotate()
	if code, _ := owner.c.do("DELETE", m.path(""), nil, true); code != 200 {
		t.Fatal("stop")
	}
	for _, tbl := range []string{"share_comments", "share_hearts", "share_comment_tombs", "share_ckeys"} {
		if n := countWhere(e, `SELECT COUNT(*) FROM `+tbl+` WHERE share_id=?`, m.id); n != 0 {
			t.Fatalf("%s: %d rows left", tbl, n)
		}
	}
	// and the tombstones of shares deleted with their owner's account
	theirShare := e.newShare(p[0], "album")
	x := e.readyItem(owner.c)
	theirShare.add(owner, 1, x)
	theirShare.mustComment(owner, x)
	owner.c.do("DELETE", theirShare.path("/items/"+x), nil, true)
	if countWhere(e, `SELECT COUNT(*) FROM share_comment_tombs WHERE share_id=?`, theirShare.id) == 0 {
		t.Fatal("no tombstone")
	}
	if _, err := e.app.db.Exec(`DELETE FROM shares WHERE id=?`, theirShare.id); err != nil {
		t.Fatal(err)
	}
	if countWhere(e, `SELECT COUNT(*) FROM share_comment_tombs WHERE share_id=?`, theirShare.id) != 0 {
		t.Fatal("tombstones of a deleted share stayed")
	}
}

func heartKeys(h map[string]map[string]any) string {
	var ks []string
	for k := range h {
		ks = append(ks, k)
	}
	return joinS(ks...)
}

// commentNotices: the ids of the share_comment notices the account is shown.
func commentNotices(t *testing.T, s *sharer) []any {
	t.Helper()
	_, out := s.c.do("GET", "/api/me/notices", nil, false)
	var ids []any
	for _, x := range out["notices"].([]any) {
		n := x.(map[string]any)
		if n["kind"] == "share_comment" {
			if n["actor"] != nil {
				t.Fatalf("a comment notice with an actor: %v", n)
			}
			ids = append(ids, n["id"])
		}
	}
	return ids
}

func dismissAll(t *testing.T, s *sharer, ids []any) {
	t.Helper()
	for _, id := range ids {
		if code, _ := s.c.do("POST", fmt.Sprintf("/api/me/notices/%v/dismiss", id), nil, true); code != 200 {
			t.Fatalf("dismiss: %d", code)
		}
	}
}

func toStrings(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(string))
	}
	return out
}

// ---- older epochs ----

func TestRotateCommitKeepsTheCommentKeyChain(t *testing.T) {
	_, p, m, it := shareComments(t, 1)
	owner, m1 := p[0], p[1]
	m.join(m1, roleView)
	m.mustComment(m1, it)
	w1 := rb(wrappedLen)
	m.prevWrap = w1
	m.rotate() // epoch 2, chain[1]
	st := m.allComments(m1)
	if len(st.chain) != 1 || st.chain["1"] != w1 {
		t.Fatalf("chain: %v", st.chain)
	}
	m.rotate() // an app from before comments: nothing for epoch 2, the commit works as before
	if m.epoch != 3 {
		t.Fatal("epoch")
	}
	if st = m.allComments(m1); len(st.chain) != 1 {
		t.Fatalf("chain after a commit without prev_wrap: %v", st.chain)
	}
	// a prev_wrap that isn't a wrap: refused, nothing changes
	if code, _ := m.start(); code != 200 {
		t.Fatal("start")
	}
	m.wrapOne(it)
	m.prevWrap = rb(wrappedLen - 1)
	if code, _ := m.commit(); code != 400 || m.epoch != 3 {
		t.Fatalf("bad prev_wrap: %d", code)
	}
	w3 := rb(wrappedLen)
	m.prevWrap = w3
	if code, out := m.commit(); code != 200 {
		t.Fatalf("commit: %d %v", code, out)
	}
	if st = m.allComments(owner); len(st.chain) != 2 || st.chain["1"] != w1 || st.chain["3"] != w3 {
		t.Fatalf("chain: %v", st.chain)
	}
	// comments of every epoch stay listed
	m.mustComment(owner, "")
	if st = m.allComments(m1); len(st.comments) != 2 {
		t.Fatalf("comments: %d", len(st.comments))
	}
}

// ---- reports, notices, limits, the switch ----

func TestReportAComment(t *testing.T) {
	_, p, m, it := shareComments(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m.join(m1, roleAdd)
	m.join(m2, roleView)
	c := m.mustComment(m1, it)
	mine := m.mustComment(m2, "")
	report := func(kv ...any) (int, map[string]any) {
		return m2.c.do("POST", "/api/reports", with(map[string]any{"user_id": m1.id, "share_id": m.id, "reason": "harassment", "text": "this comment"}, kv...), true)
	}
	if code, out := report("comment_id", c); code != 201 {
		t.Fatalf("report: %d %v", code, out)
	}
	for name, x := range map[string]struct {
		kv   []any
		want int
	}{
		"another author":     {[]any{"user_id", owner.id, "comment_id", c}, 404},
		"own comment":        {[]any{"comment_id", mine}, 404},
		"no such comment":    {[]any{"comment_id", randID()}, 404},
		"no share":           {[]any{"share_id", "", "comment_id", c}, 400},
		"bad id":             {[]any{"comment_id", "nope"}, 400},
		"another share's id": {[]any{"share_id", randID(), "comment_id", c}, 404},
	} {
		if code, out := report(x.kv...); code != x.want {
			t.Fatalf("%s: %d %v", name, code, out)
		}
	}
	// the same report again is kept once; about the person without the comment, a report of its own
	report("comment_id", c, "text", "again")
	report()
	_, out := owner.c.do("GET", "/api/admin/reports", nil, false)
	var withC, without int
	for _, x := range out["reports"].([]any) {
		r := x.(map[string]any)
		switch r["comment_id"] {
		case c:
			withC++
			if r["text"] != "again" || r["share_id"] != m.id {
				t.Fatalf("report: %v", r)
			}
		case "":
			without++
		}
	}
	if withC != 1 || without != 1 {
		t.Fatalf("reports: %v", out["reports"])
	}
}

func TestCommentNotices(t *testing.T) {
	e, p, m, it := shareComments(t, 3)
	owner, m1, m2, inv := p[0], p[1], p[2], p[3]
	m.join(m1, roleAdd)
	m.join(m2, roleView)
	m.invite(inv, roleView)
	m.mustComment(m1, it)
	m.mustComment(m1, "")
	m.heart(m2, "PUT", it) // hearts leave no notice
	for _, s := range []*sharer{owner, m2} {
		if n := len(commentNotices(t, s)); n != 1 {
			t.Fatalf("%s: %d", s.email, n)
		}
	}
	for _, s := range []*sharer{m1, inv} {
		if n := len(commentNotices(t, s)); n != 0 {
			t.Fatalf("%s was told", s.email)
		}
	}
	// dismissed: the next comment brings a new one
	dismissAll(t, owner, commentNotices(t, owner))
	if len(commentNotices(t, owner)) != 0 {
		t.Fatal("still shown")
	}
	for range actorNoticesPerHour + 2 { // not limited per hour like the notices that name someone
		m.mustComment(m2, "")
		ids := commentNotices(t, owner)
		if len(ids) != 1 {
			t.Fatalf("owner's notices: %v", ids)
		}
		dismissAll(t, owner, ids)
	}
	// the author: only the one from m1's comments, none from their own
	if n := countWhere(e, `SELECT COUNT(*) FROM notices WHERE user_id=? AND kind='share_comment'`, m2.id); n != 1 {
		t.Fatalf("the author has %d", n)
	}
	if n := countWhere(e, `SELECT COUNT(*) FROM notices WHERE user_id=? AND kind='share_comment'`, m1.id); n != 1 {
		t.Fatalf("m1 has %d, want one until dismissed", n)
	}
}

func TestCommentAndHeartLimits(t *testing.T) {
	e, p, m, it := shareComments(t, 1)
	owner := p[0]
	e.app.comments = newLimiter(time.Hour, 3)
	e.app.hearts = newLimiter(time.Hour, 2)
	m.mustComment(owner, it)
	b := m.commentBody(owner, "")
	m.postC(owner, b)
	if code, _ := m.postC(owner, b); code != 409 { // refused: not counted
		t.Fatal("duplicate")
	}
	m.mustComment(owner, "")
	if code, _, _ := m.comment(owner, ""); code != 429 {
		t.Fatalf("over the hour's comments: %d", code)
	}
	m.heart(owner, "PUT", it)
	m.heart(owner, "PUT", it)
	if code, _ := m.heart(owner, "PUT", it); code != 429 {
		t.Fatalf("over the hour's hearts: %d", code)
	}
	if code, _ := m.heart(owner, "DELETE", it); code != 200 {
		t.Fatal("taking back isn't limited")
	}
}

func TestCommentsWhileSharingIsOff(t *testing.T) {
	_, p, m, it := shareComments(t, 1)
	owner, m1 := p[0], p[1]
	m.join(m1, roleAdd)
	c := m.mustComment(m1, it)
	m.heart(m1, "PUT", it)
	off := func(step string, code int, out map[string]any) {
		t.Helper()
		if code != 403 || out["code"] != "sharing_off" {
			t.Fatalf("%s while off: %d %v", step, code, out)
		}
	}
	owner.c.do("PATCH", "/api/admin/sharing", map[string]any{"enabled": false}, true)
	code, out, _ := m.comment(m1, it)
	off("comment", code, out)
	code, out = m.heart(owner, "PUT", it)
	off("heart", code, out)
	// readable, and what was written can still be taken back
	if st := m.allComments(m1); len(st.comments) != 1 {
		t.Fatal("not readable")
	}
	if code, _ := m.heart(m1, "DELETE", it); code != 200 {
		t.Fatal("heart back")
	}
	if code, _ := m1.c.do("DELETE", m.path("/comments/"+c), nil, true); code != 200 {
		t.Fatal("delete")
	}
	// on for the server, off for the album's owner: its comments can't grow; off for the member: theirs can't
	owner.c.do("PATCH", "/api/admin/sharing", map[string]any{"enabled": true}, true)
	owner.c.do("PATCH", "/api/admin/users/"+owner.id+"/sharing", map[string]any{"enabled": false}, true)
	code, out, _ = m.comment(m1, it)
	off("comment in an owner's album that is off", code, out)
	owner.c.do("PATCH", "/api/admin/users/"+owner.id+"/sharing", map[string]any{"enabled": true}, true)
	owner.c.do("PATCH", "/api/admin/users/"+m1.id+"/sharing", map[string]any{"enabled": false}, true)
	code, out, _ = m.comment(m1, it)
	off("comment by a member who is off", code, out)
	m.mustComment(owner, it)
}

func TestCommentsMigrationRunsTwice(t *testing.T) {
	e := newEnv(t)
	for range 2 {
		if err := migrateComments(e.app.db); err != nil {
			t.Fatal(err)
		}
		if err := migrateSharing(e.app.db); err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	for range 2 {
		db, err := openDB(filepath.Join(dir, "app.db"))
		if err != nil {
			t.Fatal(err)
		}
		for _, q := range []string{`SELECT COUNT(*) FROM share_comments`, `SELECT COUNT(*) FROM share_hearts`, `SELECT COUNT(*) FROM share_comment_tombs`,
			`SELECT COUNT(*) FROM share_ckeys`, `SELECT crev+ctomb_floor FROM shares`, `SELECT comment_id FROM reports`} {
			if _, err := db.Exec(q); err != nil {
				t.Fatal(q, err)
			}
		}
		db.Close()
	}
}

func TestRestoreCarriesComments(t *testing.T) {
	e, p, m, it := shareComments(t, 1)
	owner, m1 := p[0], p[1]
	m.join(m1, roleAdd)
	gone := m.mustComment(m1, it)
	m.heart(m1, "PUT", it)
	m.prevWrap = rb(wrappedLen)
	m.rotate()
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	// since the backup: one deleted, one written, a heart taken back
	owner.c.do("DELETE", m.path("/comments/"+gone), nil, true)
	kept := m.mustComment(m1, "")
	m.heart(m1, "DELETE", it)
	m.heart(owner, "PUT", it)
	var crev int64
	e.app.db.QueryRow(`SELECT crev FROM shares WHERE id=?`, m.id).Scan(&crev)
	app2 := restoredApp(t, e)
	var ids string
	app2.db.QueryRow(`SELECT group_concat(id) FROM share_comments WHERE share_id=?`, m.id).Scan(&ids)
	var hearts, chain, tombs int
	var crev2, floor int64
	app2.db.QueryRow(`SELECT COUNT(*) FROM share_hearts WHERE share_id=? AND user_id=?`, m.id, owner.id).Scan(&hearts)
	app2.db.QueryRow(`SELECT COUNT(*) FROM share_ckeys WHERE share_id=?`, m.id).Scan(&chain)
	app2.db.QueryRow(`SELECT COUNT(*) FROM share_comment_tombs`).Scan(&tombs)
	app2.db.QueryRow(`SELECT crev, ctomb_floor FROM shares WHERE id=?`, m.id).Scan(&crev2, &floor)
	if ids != kept || hearts != 1 || chain != 1 || tombs != 0 || crev2 < crev || floor != crev2 {
		t.Fatalf("restored: %q hearts %d chain %d tombs %d crev %d (was %d) floor %d", ids, hearts, chain, tombs, crev2, crev, floor)
	}
}

// The live "comments" ping: to the owner and joined members for a comment, a heart and a deletion; to the blocker
// when they block or unblock (their list changes); not to an invited person.
func TestCommentsLivePing(t *testing.T) {
	gap, beat := eventGap, eventHeartbeat
	eventGap, eventHeartbeat = 10*time.Millisecond, time.Hour
	t.Cleanup(func() { eventGap, eventHeartbeat = gap, beat })
	_, p, m, it := shareComments(t, 2)
	owner, m1, inv := p[0], p[1], p[2]
	m.join(m1, roleView)
	m.invite(inv, roleView)
	st, _ := m1.c.events()
	st.ready(t)
	ist, _ := inv.c.events()
	ist.ready(t)
	waitComments := func(step string, s *sseStream, f func()) {
		t.Helper()
		f()
		for {
			what, _ := s.changed(t)
			if strings.Contains(strings.Join(what, ","), "comments") {
				return
			}
		}
	}
	var c string
	waitComments("comment", st, func() { c = m.mustComment(owner, it) })
	waitComments("heart", st, func() { m.heart(owner, "PUT", it) })
	waitComments("delete", st, func() { owner.c.do("DELETE", m.path("/comments/"+c), nil, true) })
	waitComments("block", st, func() { m1.block(owner.id) })
	waitComments("unblock", st, func() { m1.c.do("DELETE", "/api/me/blocks/"+owner.id, nil, true) })
	for {
		ev, ok := ist.next(t, 300*time.Millisecond)
		if !ok {
			break
		}
		if ev.name == "changed" && strings.Contains(fmt.Sprint(ev.data["what"]), "comments") {
			t.Fatal("an invited person was pinged")
		}
	}
}
