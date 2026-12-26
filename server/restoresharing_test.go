package main

import (
	"database/sql"
	"net/http/httptest"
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

// shareState reads what the restore must take whole from the replaced database for one share.
type shareState struct {
	epoch, seq, rev, rot   int64
	roster, sig, ownerWrap string
}

func readShareState(t *testing.T, db interface {
	QueryRow(string, ...any) *sql.Row
}, id string) shareState {
	t.Helper()
	var s shareState
	if err := db.QueryRow(`SELECT epoch, seq, rev, needs_rotation, roster, roster_sig, owner_wrap FROM shares WHERE id=?`, id).
		Scan(&s.epoch, &s.seq, &s.rev, &s.rot, &s.roster, &s.sig, &s.ownerWrap); err != nil {
		t.Fatal(err)
	}
	return s
}

// onRestored is a test server of the restored data, with the share's owner signed in again (a restore ends every
// session) and the model of the share as the owner's device knows it from before the restore.
func onRestored(t *testing.T, app2 *App, m *mShare) *mShare {
	t.Helper()
	srv := httptest.NewTLSServer(app2.handler())
	t.Cleanup(srv.Close)
	e2 := &env{t: t, app: app2, srv: srv}
	o := *m.owner
	o.e, o.c = e2, e2.login(o.email, o.b)
	n := m.clone()
	n.e, n.owner = e2, &o
	return n
}

// A membership is never stronger after a restore than in the replaced database, nor its role higher: a member who
// was removed after the backup and invited again "can view" stays invited with that role (not joined with "can add",
// as the backup has it). The share's signed roster, seq, epoch and key copy are the replaced database's, so the next
// roster the owner signs fits, and the share gets a new key.
func TestRestoreNeverRevivesAMembershipOrARole(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	if code, out := m.remove(m1.id); code != 200 {
		t.Fatalf("remove: %d %v", code, out)
	}
	m.rotate()
	if code, out := m.invite(m1, roleView); code != 201 {
		t.Fatalf("invite again: %d %v", code, out)
	}
	before := readShareState(t, e.app.db, m.id)
	app2 := restoredApp(t, e)
	var state string
	var role int
	if err := app2.db.QueryRow(`SELECT state, role FROM share_members WHERE share_id=? AND user_id=?`, m.id, m1.id).Scan(&state, &role); err != nil {
		t.Fatal(err)
	}
	if state != "invited" || role != roleView {
		t.Fatalf("after the restore the member is %s with role %d, want invited with %d (the replaced database's)", state, role, roleView)
	}
	after := readShareState(t, app2.db, m.id)
	if after.seq != before.seq || after.epoch != before.epoch || after.roster != before.roster || after.sig != before.sig || after.ownerWrap != before.ownerWrap {
		t.Fatalf("the share's signed state isn't the replaced database's: %+v, want %+v", after, before)
	}
	if after.rev < before.rev {
		t.Fatalf("the share's change number went back: %d, was %d", after.rev, before.rev)
	}
	if after.rot != 1 {
		t.Fatal("the share needs no new key after the restore")
	}
	// the owner's next roster, one above the replaced one, fits what the restored server holds
	n := onRestored(t, app2, m)
	next := n.clone()
	next.seq++
	next.members[m1.id].role = roleAdd
	if code, out := n.owner.c.do("PATCH", n.path(""), next.signed(), true); code != 200 {
		t.Fatalf("the owner's next roster after the restore: %d %v", code, out)
	}
}

// A share after a restore is the replaced database's whole: a member who joined and a link made after the backup, the
// rows under the epoch made since (their wraps), a photo added since; a member whose account the restored data doesn't
// have is left out and the share gets a new key.
func TestRestoreCarriesTheShareWhole(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	early, late := e.readyItem(owner.c), e.readyItem(owner.c)
	m.add(owner, 1, early)
	quiet := e.newShare(owner, "album")
	quiet.join(m1, roleView)
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	m.join(m2, roleView)
	m.add(owner, 1, late)
	l := m.makeLink(false, 0)
	m.rotate()
	// an account made after the backup, invited to the share
	nc, nb := e.acceptInvite(e.invite(owner.c, "new@x.org"))
	newcomer := e.publish(nc, nb, "new@x.org")
	if code, out := m.invite(newcomer, roleView); code != 201 {
		t.Fatalf("invite the newcomer: %d %v", code, out)
	}
	before := readShareState(t, e.app.db, m.id)
	wraps := map[string]string{}
	rows, _ := e.app.db.Query(`SELECT item_id, key_wrap FROM share_items WHERE share_id=?`, m.id)
	for rows.Next() {
		var id, w string
		rows.Scan(&id, &w)
		wraps[id] = w
	}
	rows.Close()
	quietBefore := readShareState(t, e.app.db, quiet.id)
	app2 := restoredApp(t, e)
	after := readShareState(t, app2.db, m.id)
	if after.seq != before.seq || after.epoch != before.epoch || after.roster != before.roster || after.ownerWrap != before.ownerWrap || after.rot != 1 {
		t.Fatalf("the share after the restore: %+v, want the replaced database's %+v with a new key due", after, before)
	}
	count := func(q string, args ...any) (n int) {
		t.Helper()
		if err := app2.db.QueryRow(q, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return
	}
	if n := count(`SELECT COUNT(*) FROM share_members WHERE share_id=? AND user_id=? AND state='joined' AND role=?`, m.id, m2.id, roleView); n != 1 {
		t.Fatal("a member who joined after the backup isn't in the share")
	}
	if n := count(`SELECT COUNT(*) FROM share_members WHERE share_id=? AND user_id=?`, m.id, newcomer.id); n != 0 {
		t.Fatal("a membership of an account the restored data doesn't have")
	}
	if n := count(`SELECT COUNT(*) FROM share_links WHERE id=?`, l.id); n != 1 {
		t.Fatal("a link made after the backup is gone")
	}
	for id, w := range wraps {
		var got string
		app2.db.QueryRow(`SELECT key_wrap FROM share_items WHERE share_id=? AND item_id=?`, m.id, id).Scan(&got)
		if got != w {
			t.Fatalf("row %s after the restore isn't the replaced database's (under the epoch made since)", id)
		}
	}
	if n := count(`SELECT COUNT(*) FROM share_items si WHERE si.rev > (SELECT rev FROM shares WHERE id=si.share_id)`); n != 0 {
		t.Fatal("rows with a change number above their share's")
	}
	// a share nothing happened to since the backup needs no new key
	if q := readShareState(t, app2.db, quiet.id); q.rot != 0 || q.seq != quietBefore.seq {
		t.Fatalf("an untouched share after the restore: %+v", q)
	}
	// the owner's next roster fits the restored share: the newcomer's entry dropped, the rest as signed
	n := onRestored(t, app2, m)
	next := n.clone()
	next.seq++
	delete(next.members, newcomer.id)
	if code, out := n.owner.c.do("PATCH", n.path(""), next.signed(), true); code != 200 {
		t.Fatalf("the owner's next roster after the restore: %d %v", code, out)
	}
}

// The owner's devices sign one above the highest seq they saw, which can be above the stored one plus one: the server
// takes any seq above the stored one, never one at or below it, nor one past 2^53-1.
func TestRosterSeqMayJumpAhead(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	patch := func(seq uint64) int {
		n := m.clone()
		n.seq = seq
		n.members[m1.id].role = roleView
		code, _ := owner.c.do("PATCH", m.path(""), n.signed(), true)
		if code == 200 {
			*m = *n
		}
		return code
	}
	if code := patch(m.seq); code != 409 {
		t.Fatalf("the stored seq again: %d, want 409", code)
	}
	if code := patch(m.seq + 5); code != 200 {
		t.Fatalf("a seq ahead of the stored one: %d", code)
	}
	if code := patch(m.seq - 1); code != 409 {
		t.Fatalf("a lower seq: %d, want 409", code)
	}
	if code := patch(maxRosterSeq + 1); code != 409 {
		t.Fatalf("a seq past 2^53-1: %d, want 409", code)
	}
	if code := patch(maxRosterSeq); code != 200 {
		t.Fatalf("2^53-1: %d", code)
	}
}
