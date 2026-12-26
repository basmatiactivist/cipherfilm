package main

import (
	"testing"
)

// A restore brings photos back, not access: sharing that was taken away after the backup (a share stopped, a member
// removed or gone, a link revoked, a photo taken out of a share, with the photos a departing member took along) stays
// gone after a restore onto the same server, and the shares concerned need a new key.
func TestRestoreKeepsSharingTakenAwaySince(t *testing.T) {
	e, p := sharingEnv(t, 3)
	owner, m1, m2, m3 := p[0], p[1], p[2], p[3]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	m.join(m2, roleAdd)
	m.join(m3, roleAdd)
	mine, kept, m2s := e.readyItem(owner.c), e.readyItem(owner.c), e.readyItem(m2.c)
	m.add(owner, 1, mine, kept)
	m.add(m2, 1, m2s)
	l := m.makeLink(false, 0)
	other := e.newShare(owner, "album")
	other.join(m1, roleAdd)
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	// after the backup: m1 is removed, m2 leaves (its photo goes with it), the link is revoked, a photo is taken out,
	// the other album is no longer shared, and the place is taken out of the kept photo's shared metadata
	if code, out := m.remove(m1.id); code != 200 {
		t.Fatalf("remove: %d %v", code, out)
	}
	m.leave(m2)
	m.revokeLink(l.id)
	if code, _ := owner.c.do("DELETE", m.path("/items/"+mine), nil, true); code != 200 {
		t.Fatal("take out")
	}
	if code, _ := owner.c.do("DELETE", other.path(""), nil, true); code != 200 {
		t.Fatal("stop sharing")
	}
	e.app.db.Exec(`UPDATE share_items SET meta_enc='now', orig=0 WHERE share_id=? AND item_id=?`, m.id, kept)
	app2 := restoredApp(t, e)
	count := func(q string, args ...any) (n int) {
		t.Helper()
		if err := app2.db.QueryRow(q, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return
	}
	if n := count(`SELECT COUNT(*) FROM shares WHERE id=?`, other.id); n != 0 {
		t.Fatal("a share stopped since is back")
	}
	if n := count(`SELECT COUNT(*) FROM share_members WHERE share_id=? AND user_id IN (?,?)`, m.id, m1.id, m2.id); n != 0 {
		t.Fatalf("%d memberships ended since are back", n)
	}
	if n := count(`SELECT COUNT(*) FROM share_members WHERE share_id=? AND user_id=?`, m.id, m3.id); n != 1 {
		t.Fatal("a membership that still holds was dropped")
	}
	if n := count(`SELECT COUNT(*) FROM share_links WHERE id=?`, l.id); n != 0 {
		t.Fatal("a revoked link is back")
	}
	if n := count(`SELECT COUNT(*) FROM share_items WHERE share_id=? AND item_id IN (?,?)`, m.id, mine, m2s); n != 0 {
		t.Fatalf("%d photos taken out since are back in the share", n)
	}
	var meta string
	var orig int
	app2.db.QueryRow(`SELECT meta_enc, orig FROM share_items WHERE share_id=? AND item_id=?`, m.id, kept).Scan(&meta, &orig)
	if meta != "now" || orig != 0 {
		t.Fatalf("the kept photo's shared copy: %q orig=%d, want the replaced database's", meta, orig)
	}
	if n := count(`SELECT needs_rotation FROM shares WHERE id=?`, m.id); n != 1 {
		t.Fatal("the share needs no new key after the restore")
	}
}

// The administrator's sharing switches, for the server and for one account, are as they were left: turned off since
// the backup stays off, turned on since stays on. A sharing key replaced since doesn't come back.
func TestRestoreKeepsTheSharingSwitches(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	if code, _ := owner.c.do("PATCH", "/api/admin/users/"+m2.id+"/sharing", map[string]any{"enabled": false}, true); code != 200 {
		t.Fatal("off for m2")
	}
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	if code, _ := owner.c.do("PATCH", "/api/admin/users/"+m1.id+"/sharing", map[string]any{"enabled": false}, true); code != 200 {
		t.Fatal("off for m1")
	}
	if code, _ := owner.c.do("PATCH", "/api/admin/users/"+m2.id+"/sharing", map[string]any{"enabled": true}, true); code != 200 {
		t.Fatal("on for m2")
	}
	if code, _ := owner.c.do("PATCH", "/api/admin/sharing", map[string]any{"enabled": false}, true); code != 200 {
		t.Fatal("off for the server")
	}
	e.app.db.Exec(`UPDATE users SET sig_pubkey='newkey', identity_sig='newsig' WHERE id=?`, m1.id)
	app2 := restoredApp(t, e)
	if app2.sharingServer() {
		t.Fatal("sharing turned off for the server since is on again")
	}
	if app2.sharingFor(m1.id) || !func() bool {
		var off int
		app2.db.QueryRow(`SELECT sharing_off FROM users WHERE id=?`, m2.id).Scan(&off)
		return off == 0
	}() {
		t.Fatal("the accounts' switches are not as the administrator left them")
	}
	var sig string
	app2.db.QueryRow(`SELECT sig_pubkey FROM users WHERE id=?`, m1.id).Scan(&sig)
	if sig != "newkey" {
		t.Fatal("a sharing key replaced since is back")
	}
	// backed up while off, turned on again since: on after the restore
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	if code, _ := owner.c.do("PATCH", "/api/admin/sharing", map[string]any{"enabled": true}, true); code != 200 {
		t.Fatal("on for the server")
	}
	if app3 := restoredApp(t, e); !app3.sharingServer() {
		t.Fatal("sharing turned on since is off after the restore")
	}
}
