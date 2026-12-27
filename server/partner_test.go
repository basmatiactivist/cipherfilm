package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// Partner sharing (docs/SHARING.md §19): a share of kind "partner" holds the owner's library, kept filled by the
// owner's devices; one per account, view only, no links, at most maxPartnerMembers people.

func TestPartnerShareRules(t *testing.T) {
	e, p := sharingEnv(t, 7)
	owner, partner, other := p[0], p[1], p[2]
	m := e.newShare(owner, "partner")
	if sh := e.shareRow(m.id); sh.Kind != "partner" {
		t.Fatalf("kind %q", sh.Kind)
	}
	// one per account
	n := &mShare{e: e, owner: owner, id: randID(), kind: "partner", epoch: 1, seq: 1, name: rb(60), members: map[string]*mMember{}, links: map[string]*mLink{}}
	body := with(n.signed(), "id", n.id, "kind", "partner", "name_enc", n.name, "owner_wrap", rb(wrappedLen))
	if code, out := owner.c.do("POST", "/api/shares", body, true); code != 409 || out["code"] != "partner_exists" {
		t.Fatalf("second partner share: %d %v", code, out)
	}
	// someone else may have one of their own
	e.newShare(other, "partner")
	// a roster that lets a partner add is refused: view only
	if code, out := m.invite(partner, roleAdd); code != 400 || out["code"] != "bad_roster" {
		t.Fatalf("invite with add: %d %v", code, out)
	}
	m.join(partner, roleView)
	// view only: the partner can't put photos in
	if code, out := m.add(partner, 1, e.readyItem(partner.c)); code != 403 || out["code"] != "view_only" {
		t.Fatalf("partner adds: %d %v", code, out)
	}
	// a role change to "add" is refused too
	up := m.clone()
	up.seq++
	up.members[partner.id].role = roleAdd
	if code, out := owner.c.do("PATCH", m.path(""), up.signed(), true); code != 400 || out["code"] != "bad_roster" {
		t.Fatalf("role change to add: %d %v", code, out)
	}
	// no links to a library
	link := m.clone()
	link.seq++
	lid := randID()
	wk := rb(wrappedLen)
	link.links[lid] = &mLink{wrapped: wk}
	if code, out := owner.c.do("POST", m.path("/links"), with(link.signed(), "id", lid, "lookup", rb(32), "access", rb(32), "kdf", nil,
		"wrapped_key", wk, "owner_copy", rb(wrappedLen), "expires_at", 0), true); code != 400 || out["code"] != "partner_no_links" {
		t.Fatalf("link: %d %v", code, out)
	}
	// at most maxPartnerMembers people
	for _, s := range p[3 : 3+maxPartnerMembers-1] {
		if code, out := m.invite(s, roleView); code != 201 {
			t.Fatalf("invite: %d %v", code, out)
		}
	}
	if code, _ := m.invite(p[3+maxPartnerMembers-1], roleView); code != 400 {
		t.Fatalf("one more than %d: %d", maxPartnerMembers, code)
	}
	// the owner fills it; the list says what it is
	id := e.readyItem(owner.c)
	if code, out := m.add(owner, 1, id); code != 200 {
		t.Fatalf("owner adds: %d %v", code, out)
	}
	_, out := partner.c.do("GET", "/api/shares", nil, false)
	var seen map[string]any
	for _, x := range out["shares"].([]any) {
		if s := x.(map[string]any); s["id"] == m.id {
			seen = s
		}
	}
	if seen == nil || seen["kind"] != "partner" || seen["state"] != "joined" || seen["role"] != "view" || seen["can_add"] != false || seen["item_count"].(float64) != 1 {
		t.Fatalf("partner's list: %v", seen)
	}
}

// Someone who isn't in the partner share gets nothing of it: not its list, its photos' files, nor its thumbnails.
func TestPartnerShareCrossAccount(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, partner, stranger := p[0], p[1], p[2]
	m := e.newShare(owner, "partner")
	m.join(partner, roleView)
	id := e.readyItemThumb(owner.c)
	if code, _ := m.add(owner, 1, id); code != 200 {
		t.Fatal("add")
	}
	if code, _ := partner.c.getRaw(m.path("/items/" + id + "/thumb")); code != 200 {
		t.Fatalf("partner thumb: %d", code)
	}
	if code, _ := partner.c.getRaw(m.path("/items/" + id + "/segments/0")); code != 200 {
		t.Fatalf("partner original: %d", code)
	}
	for name, path := range map[string]string{"items": m.path("/items"), "thumb": m.path("/items/" + id + "/thumb"),
		"preview": m.path("/items/" + id + "/preview"), "segment": m.path("/items/" + id + "/segments/0")} {
		if code, _ := stranger.c.getRaw(path); code != 404 {
			t.Fatalf("stranger %s: %d", name, code)
		}
	}
	if code, _ := stranger.c.do("POST", m.path("/thumbs"), map[string]any{"item_ids": []string{id}}, true); code != 404 {
		t.Fatalf("stranger thumbs: %d", code)
	}
	// a member can't take the owner's photo out, nor stop or change the share
	if code, _ := partner.c.do("DELETE", m.path("/items/"+id), nil, true); code == 200 {
		t.Fatal("partner took a photo out")
	}
	if code, _ := partner.c.do("DELETE", m.path(""), nil, true); code != 404 {
		t.Fatalf("partner stops sharing: %d", code)
	}
	if code, _ := stranger.c.do("DELETE", m.path(""), nil, true); code != 404 {
		t.Fatalf("stranger stops sharing: %d", code)
	}
	// the owner's settings document is the owner's alone
	if code, _ := owner.c.do("PUT", "/api/me/blobs/partner", map[string]any{"data_enc": rb(200), "version": 0}, true); code != 200 {
		t.Fatalf("settings: %d", code)
	}
	for _, s := range []*sharer{partner, stranger} {
		if code, _ := s.c.do("GET", "/api/me/blobs/partner", nil, false); code != 404 {
			t.Fatalf("another account reads the settings: %d", code)
		}
	}
	// a photo taken out of the library (trash, then deleted for good) leaves the partner's list
	owner.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{id}}, true)
	if rows, _ := m.items(partner); rows[id] != nil {
		t.Fatal("trashed photo still shared")
	}
	owner.c.do("POST", "/api/trash/purge", map[string]any{"item_ids": []string{id}}, true)
	var left int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=?`, m.id).Scan(&left)
	if left != 0 {
		t.Fatalf("rows left after the purge: %d", left)
	}
	checkCounters(e, "after the partner share")
}

// Inviting to a partner share sends its own notice and log line; removing the partner makes a new key due, and
// stopping ends it, as for an album.
func TestPartnerNoticesRotationAndStop(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, partner, second := p[0], p[1], p[2]
	m := e.newShare(owner, "partner")
	m.join(partner, roleView)
	m.join(second, roleView)
	_, out := partner.c.do("GET", "/api/me/notices", nil, false)
	found := false
	for _, x := range out["notices"].([]any) {
		if n := x.(map[string]any); n["kind"] == noticePartnerInvited && n["actor"] == "owner@x.org" {
			found = true
		}
	}
	if !found {
		t.Fatalf("no partner notice: %v", out)
	}
	var c int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='shared their library with' AND actor='owner@x.org' AND ` + selfService).Scan(&c)
	if c != 2 {
		t.Fatalf("log: %d", c)
	}
	id := e.readyItem(owner.c)
	m.add(owner, 1, id)
	if code, _ := m.remove(second.id); code != 200 {
		t.Fatal("remove")
	}
	if !e.shareRow(m.id).NeedsRot {
		t.Fatal("no new key due after a removal")
	}
	if code, _ := m.add(owner, 1, e.readyItem(owner.c)); code != 409 {
		t.Fatalf("add while the new key is due: %d", code)
	}
	m.rotate()
	if sh := e.shareRow(m.id); sh.NeedsRot || sh.Epoch != 2 {
		t.Fatalf("after the new key: %+v", sh)
	}
	if code, _ := owner.c.do("DELETE", m.path(""), nil, true); code != 200 {
		t.Fatal("stop")
	}
	if code, _ := partner.c.getRaw(m.path("/items")); code != 404 {
		t.Fatalf("after stop: %d", code)
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='stopped sharing their library' AND ` + selfService).Scan(&c)
	if c != 1 {
		t.Fatal("stop not logged")
	}
	// a new partner share can be made after stopping
	e.newShare(owner, "partner")
}

// A database from before partner sharing: shares.kind takes 'partner' after the start, and every share, member, row
// and link it had is still there (the table is made anew with foreign keys off, so nothing cascades), and the
// cascade still works afterwards.
func TestPartnerKindMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "app.db")
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	u1, u2, sid, iid := randID(), randID(), randID(), randID()
	for _, u := range []string{u1, u2} {
		mustExec(`INSERT INTO users(id,email,role,kdf,auth_hash,pubkey,wrapped_master_pw,wrapped_master_recovery,wrapped_privkey,recovery_hash,created_at)
			VALUES (?, ?,'user','{}','','','','','','',1)`, u, u[:6]+"@x.org")
	}
	mustExec(`INSERT INTO items(id,user_id,kind,size_bytes,segment_count,state,created_at) VALUES (?,?,'image',10,1,'ready',1)`, iid, u1)
	mustExec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at,rotation_id) VALUES (?,?,'selection',3,'n','w','r','s',4,1,'rot')`, sid, u1)
	mustExec(`INSERT INTO share_members(share_id,user_id,state,grant_enc,invited_at) VALUES (?,?,'joined','g',1)`, sid, u2)
	mustExec(`INSERT INTO share_items(share_id,item_id,key_wrap,meta_enc,orig,added_at) VALUES (?,?,'k','m',1,1)`, sid, iid)
	mustExec(`INSERT INTO share_links(id,share_id,lookup_hash,access_hash,wrapped_key,owner_copy,created_at) VALUES (?,?,'l','a','w','o',1)`, randID(), sid)
	// make the table as a 2.17 server had it: the CHECK without 'partner'
	ctx := context.Background()
	conn, _ := db.Conn(ctx)
	var def string
	conn.QueryRowContext(ctx, `SELECT sql FROM sqlite_master WHERE name='shares'`).Scan(&def)
	old := strings.Replace(strings.Replace(def, ",'partner'", "", 1), "CREATE TABLE shares", "CREATE TABLE shares_old", 1)
	for _, q := range []string{`PRAGMA foreign_keys=OFF`, `DROP TRIGGER IF EXISTS shares_tomb_del`, `DROP TRIGGER IF EXISTS album_items_share_del`,
		`DROP TRIGGER IF EXISTS share_members_rot`, `DROP TRIGGER IF EXISTS share_links_rot`, `DROP TRIGGER IF EXISTS share_items_rev_ins`,
		`DROP TRIGGER IF EXISTS share_items_rev_upd`, `DROP TRIGGER IF EXISTS share_items_rev_del`, `DROP TRIGGER IF EXISTS items_share_rev`, `DROP TRIGGER IF EXISTS share_tomb_user`,
		// the comments' triggers name the table too (comments.go; a database from before them has none)
		`DROP TRIGGER IF EXISTS share_comments_ins`, `DROP TRIGGER IF EXISTS share_comments_del`, `DROP TRIGGER IF EXISTS share_hearts_ins`,
		`DROP TRIGGER IF EXISTS share_hearts_del`, `DROP TRIGGER IF EXISTS share_items_cmt_del`, `DROP TRIGGER IF EXISTS share_ctomb_user`,
		old, `INSERT INTO shares_old SELECT * FROM shares`, `DROP TABLE shares`, `ALTER TABLE shares_old RENAME TO shares`,
		`UPDATE shares SET crev=7`, // a database with the comments' columns already keeps their numbers
		`PRAGMA foreign_keys=ON`} {
		if _, err := conn.ExecContext(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	conn.Close()
	db.Close()
	for range 2 { // the migration, and a start after it
		db, err = openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		var n int
		for tbl, want := range map[string]int{"shares": 1, "share_members": 1, "share_items": 1, "share_links": 1} {
			db.QueryRow(`SELECT COUNT(*) FROM ` + tbl).Scan(&n)
			if n != want {
				t.Fatalf("%s: %d rows", tbl, n)
			}
		}
		var rot string
		var epoch int
		db.QueryRow(`SELECT rotation_id, epoch FROM shares WHERE id=?`, sid).Scan(&rot, &epoch)
		if rot != "rot" || epoch != 3 {
			t.Fatalf("columns: %q %d", rot, epoch)
		}
		var crev, trig int
		db.QueryRow(`SELECT crev FROM shares WHERE id=?`, sid).Scan(&crev)
		db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('share_comments_ins','shares_ctomb_del')`).Scan(&trig)
		if crev != 7 || trig != 2 {
			t.Fatalf("comments after the migration: crev %d, %d triggers", crev, trig)
		}
		db.Close()
	}
	db, _ = openDB(path)
	defer db.Close()
	if _, err := db.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,'partner',1,'n','w','r','s',1,1)`, randID(), u2); err != nil {
		t.Fatalf("partner kind refused: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,'other',1,'n','w','r','s',1,1)`, randID(), u2); err == nil {
		t.Fatal("an unknown kind was taken")
	}
	// the foreign keys still point at the table: deleting the share takes its members, rows and links along
	db.Exec(`DELETE FROM shares WHERE id=?`, sid)
	var n int
	db.QueryRow(`SELECT (SELECT COUNT(*) FROM share_members)+(SELECT COUNT(*) FROM share_items)+(SELECT COUNT(*) FROM share_links)`).Scan(&n)
	if n != 0 {
		t.Fatalf("cascade after the migration: %d rows left", n)
	}
}
