package main

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// shareStates: the ids of the shares s's list shows, with their state.
func shareStates(t *testing.T, s *sharer) map[string]string {
	t.Helper()
	code, out := s.c.do("GET", "/api/shares", nil, false)
	if code != 200 {
		t.Fatalf("shares: %d %v", code, out)
	}
	m := map[string]string{}
	for _, x := range out["shares"].([]any) {
		sh := x.(map[string]any)
		m[sh["id"].(string)] = sh["state"].(string)
	}
	return m
}

func memberState(t *testing.T, s *sharer, shareID, uid string) string {
	t.Helper()
	_, out := s.c.do("GET", "/api/shares", nil, false)
	for _, x := range out["shares"].([]any) {
		sh := x.(map[string]any)
		if sh["id"] != shareID {
			continue
		}
		for _, y := range sh["members"].([]any) {
			if mm := y.(map[string]any); mm["user_id"] == uid {
				return mm["state"].(string)
			}
		}
	}
	return ""
}

func noticeList(t *testing.T, s *sharer) []string {
	t.Helper()
	_, out := s.c.do("GET", "/api/me/notices", nil, false)
	var k []string
	for _, x := range out["notices"].([]any) {
		n := x.(map[string]any)
		k = append(k, n["kind"].(string)+":"+strOr(n["actor"]))
	}
	return k
}

func strOr(v any) string {
	s, _ := v.(string)
	return s
}

func (s *sharer) block(uid string) (int, map[string]any) {
	return s.c.do("POST", "/api/me/blocks", map[string]any{"user_id": uid}, true)
}

func TestSharingRulesAcceptedOnce(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	m := e.newShare(owner, "album")
	forget := func(s *sharer) {
		e.app.db.Exec(`UPDATE users SET sharing_rules=0, sharing_rules_at=0 WHERE id=?`, s.id)
	}

	forget(owner)
	_, st := owner.c.do("GET", "/api/me/sharing", nil, false)
	if st["rules_ok"] != false || st["rules_version"] != float64(sharingRulesVersion) {
		t.Fatalf("standing: %v", st)
	}
	// every way of sharing more is refused, with the code the apps answer by showing the rules
	refused := func(code int, out map[string]any) {
		t.Helper()
		if code != 403 || out["code"] != "sharing_rules" || out["rules_version"] != float64(sharingRulesVersion) {
			t.Fatalf("want sharing_rules, got %d %v", code, out)
		}
	}
	album := randID()
	owner.c.do("POST", "/api/albums", map[string]any{"id": album, "name_enc": rb(60)}, true)
	refused(owner.c.do("POST", "/api/shares", map[string]any{"id": album, "kind": "album", "name_enc": rb(60), "owner_wrap": rb(wrappedLen), "roster": "", "roster_sig": ""}, true))
	refused(m.invite(m1, roleView))
	refused(owner.c.do("POST", m.path("/links"), map[string]any{"id": randID(), "lookup": rb(32), "access": rb(32), "wrapped_key": rb(wrappedLen), "owner_copy": rb(wrappedLen), "roster": "", "roster_sig": ""}, true))

	// another version than the one the server has: read them again
	if code, out := owner.c.do("POST", "/api/me/sharing/rules", map[string]any{"version": sharingRulesVersion + 1}, true); code != 409 || out["code"] != "rules_version" {
		t.Fatalf("wrong version: %d %v", code, out)
	}
	if code, _ := owner.c.do("POST", "/api/me/sharing/rules", map[string]any{"version": sharingRulesVersion}, true); code != 204 {
		t.Fatal("accept")
	}
	_, st = owner.c.do("GET", "/api/me/sharing", nil, false)
	if st["rules_ok"] != true || st["rules_accepted_at"].(float64) == 0 {
		t.Fatalf("after: %v", st)
	}
	if code, out := m.invite(m1, roleView); code != 201 {
		t.Fatalf("invite: %d %v", code, out)
	}
	// accepting an invitation takes them too
	forget(m1)
	refused(m1.c.do("POST", m.path("/accept"), nil, true))
	m1.c.do("POST", "/api/me/sharing/rules", map[string]any{"version": sharingRulesVersion}, true)
	if code, _ := m1.c.do("POST", m.path("/accept"), nil, true); code != 200 {
		t.Fatal("accept after rules")
	}
	// they need a session
	if code, _ := e.client().do("GET", "/api/me/sharing", nil, false); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
}

func TestBlockingDeclinesOpenInvitationsAndHidesNewOnes(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	a := e.newShare(owner, "album")
	a.invite(m1, roleView)
	if shareStates(t, m1)[a.id] != "invited" {
		t.Fatal("not invited")
	}
	if code, _ := m1.block(owner.id); code != 204 {
		t.Fatal("block")
	}
	// the open invitation went as a decline would: the owner sees them gone and is told they left
	if _, ok := shareStates(t, m1)[a.id]; ok {
		t.Fatal("the invitation is still shown")
	}
	if memberState(t, owner, a.id, m1.id) != "" {
		t.Fatal("still listed as invited")
	}
	if k := strings.Join(noticeList(t, owner), ","); !strings.Contains(k, "share_left:m1@x.org") {
		t.Fatalf("owner's notices: %s", k)
	}
	// the invitation notice they had is gone
	if k := strings.Join(noticeList(t, m1), ","); strings.Contains(k, "owner@x.org") {
		t.Fatalf("m1 still has: %s", k)
	}

	// a new invitation looks sent: the same answer, listed for the owner as invited, but the blocker isn't told or shown
	b := e.newShare(owner, "album")
	code, out := b.invite(m1, roleView)
	if code != 201 || out["ok"] != true || len(out) != 1 {
		t.Fatalf("invite: %d %v", code, out)
	}
	if memberState(t, owner, b.id, m1.id) != "invited" {
		t.Fatal("not listed for the owner")
	}
	if _, ok := shareStates(t, m1)[b.id]; ok {
		t.Fatal("shown to the blocker")
	}
	if k := strings.Join(noticeList(t, m1), ","); strings.Contains(k, "share_invited") {
		t.Fatalf("told: %s", k)
	}
	if code, _ := m1.c.do("POST", b.path("/accept"), nil, true); code != 404 {
		t.Fatalf("accept of a hidden invitation: %d", code)
	}
	// the lookup still answers as before: being blocked doesn't show there either
	if code, _ := owner.c.do("GET", "/api/users/lookup?email=m1@x.org", nil, false); code != 200 {
		t.Fatalf("lookup: %d", code)
	}
	// the block is listed in Account › Sharing
	_, st := m1.c.do("GET", "/api/me/sharing", nil, false)
	bl := st["blocked"].([]any)
	if len(bl) != 1 || bl[0].(map[string]any)["email"] != "owner@x.org" || bl[0].(map[string]any)["user_id"] != owner.id {
		t.Fatalf("blocked list: %v", st)
	}
	// unblocking shows the kept invitation again
	if code, _ := m1.c.do("DELETE", "/api/me/blocks/"+owner.id, nil, true); code != 204 {
		t.Fatal("unblock")
	}
	if shareStates(t, m1)[b.id] != "invited" {
		t.Fatal("not shown after unblocking")
	}
	if code, _ := m1.c.do("POST", b.path("/accept"), nil, true); code != 200 {
		t.Fatal("accept after unblocking")
	}
	_, st = m1.c.do("GET", "/api/me/sharing", nil, false)
	if len(st["blocked"].([]any)) != 0 {
		t.Fatal("still blocked")
	}
}

func TestBlockingKeepsAlbumsAndDropsNotices(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	a := e.newShare(owner, "album")
	a.join(m1, roleAdd)
	a.join(m2, roleAdd)
	// m1 blocks another member, and the owner: no one leaves an album by it
	if code, _ := m1.block(m2.id); code != 204 {
		t.Fatal("block member")
	}
	if code, _ := m1.block(owner.id); code != 204 {
		t.Fatal("block owner")
	}
	if shareStates(t, m1)[a.id] != "joined" || memberState(t, owner, a.id, m2.id) != "joined" {
		t.Fatal("a block changed the album")
	}
	// again: still fine
	if code, _ := m1.block(owner.id); code != 204 {
		t.Fatal("block twice")
	}
	// the owner removing m1: m1 isn't told
	if code, out := a.remove(m1.id); code != 200 {
		t.Fatalf("remove: %d %v", code, out)
	}
	if k := strings.Join(noticeList(t, m1), ","); strings.Contains(k, "share_removed") {
		t.Fatalf("told by someone blocked: %s", k)
	}
	// m1 can still block someone they no longer share with whom they blocked already (kept), but not a stranger
	if code, _ := m1.block(owner.id); code != 204 {
		t.Fatal("block kept")
	}
	stranger := e.publish(e.acceptInviteT(owner, "s@x.org"))
	if code, _ := m1.block(stranger.id); code != 404 {
		t.Fatalf("stranger: %d", code)
	}
	if code, _ := m1.block(randID()); code != 404 {
		t.Fatalf("no account: %d", code)
	}
	if code, _ := m1.block(m1.id); code != 400 {
		t.Fatalf("self: %d", code)
	}
	// the owner blocked m2, and then tries to invite them: refused with a code only the owner sees
	if code, _ := owner.block(m2.id); code != 204 {
		t.Fatal("owner blocks")
	}
	b := e.newShare(owner, "album")
	if code, out := b.invite(m2, roleView); code != 409 || out["code"] != "blocked" {
		t.Fatalf("invite blocked: %d %v", code, out)
	}
}

// acceptInviteT: a new account invited by the admin, signed in.
func (e *env) acceptInviteT(admin *sharer, email string) (*client, map[string]any, string) {
	c, b := e.acceptInvite(e.invite(admin.c, email))
	return c, b, email
}

func TestHiddenInvitationsDontTakeTheInviteesSlots(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	first := e.newShare(owner, "album")
	first.invite(m1, roleView)
	m1.block(owner.id) // declines it
	for i := 0; i < maxPendingPair; i++ {
		if code, out := e.newShare(owner, "album").invite(m1, roleView); code != 201 {
			t.Fatalf("hidden invite %d: %d %v", i, code, out)
		}
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_members m JOIN shares s ON s.id=m.share_id WHERE m.user_id=? AND m.state='invited' AND `+notBlockedOwner, m1.id).Scan(&n)
	if n != 0 {
		t.Fatalf("counted: %d", n)
	}
	// someone else's invitation still goes through and is shown
	other := e.newShare(m2, "album")
	if code, out := other.invite(m1, roleView); code != 201 {
		t.Fatalf("other: %d %v", code, out)
	}
	if shareStates(t, m1)[other.id] != "invited" {
		t.Fatal("other not shown")
	}
}

func TestReports(t *testing.T) {
	e, p := sharingEnv(t, 2)
	admin, m1, m2 := p[0], p[1], p[2]
	a := e.newShare(m1, "album")
	a.join(m2, roleView)
	rep := func(s *sharer, kv ...any) (int, map[string]any) {
		return s.c.do("POST", "/api/reports", with(map[string]any{"user_id": m1.id, "share_id": a.id, "reason": "harassment", "text": "keeps sending this"}, kv...), true)
	}
	if code, out := rep(m2); code != 201 {
		t.Fatalf("report: %d %v", code, out)
	}
	// bad input
	for _, kv := range [][]any{{"reason", "nope"}, {"text", strings.Repeat("x", maxReportText+1)}, {"text", "a\x00b"}, {"user_id", m2.id}, {"share_id", "x"}} {
		if code, _ := rep(m2, kv...); code != 400 {
			t.Fatalf("%v: %d", kv, code)
		}
	}
	if code, _ := m2.c.do("POST", "/api/reports", map[string]any{"user_id": m1.id, "reason": "spam", "photo": "x"}, true); code != 400 {
		t.Fatal("unknown field taken")
	}
	// only people one shares with, and only shares both are in
	if code, _ := rep(admin); code != 404 {
		t.Fatalf("not in the share: %d", code)
	}
	if code, _ := rep(m2, "user_id", admin.id); code != 404 {
		t.Fatalf("reported not in the share: %d", code)
	}
	if code, _ := rep(m2, "user_id", randID(), "share_id", ""); code != 404 {
		t.Fatalf("no account: %d", code)
	}
	if code, _ := rep(admin, "share_id", ""); code != 404 {
		t.Fatalf("stranger: %d", code)
	}
	// the same report again while open is kept once, with the newer text; a long text with line breaks is fine
	if code, _ := rep(m2, "text", strings.Repeat("ü", maxReportText-2)+"\nx"); code != 201 {
		t.Fatal("again")
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM reports`).Scan(&n)
	if n != 1 {
		t.Fatalf("rows: %d", n)
	}
	// the administrators' list
	if code, _ := m2.c.do("GET", "/api/admin/reports", nil, false); code == 200 {
		t.Fatalf("non-admin: %d", code)
	}
	_, out := admin.c.do("GET", "/api/admin/reports", nil, false)
	list := out["reports"].([]any)
	if len(list) != 1 || out["open"] != float64(1) {
		t.Fatalf("list: %v", out)
	}
	r := list[0].(map[string]any)
	if r["reason"] != "harassment" || r["share_id"] != a.id || r["share_owner"] != "m1@x.org" || r["state"] != "open" ||
		r["reporter"].(map[string]any)["email"] != "m2@x.org" || r["reported"].(map[string]any)["email"] != "m1@x.org" ||
		!strings.HasSuffix(r["text"].(string), "\nx") {
		t.Fatalf("report: %v", r)
	}
	// in the activity log's sharing part, with the reason and never the text
	var action, target, detail string
	e.app.db.QueryRow(`SELECT action,target,detail FROM audit_log WHERE actor='m2@x.org' AND `+ownSharing+` ORDER BY id DESC LIMIT 1`).Scan(&action, &target, &detail)
	if action != "reported someone" || target != "m1@x.org" || detail != "harassment" {
		t.Fatalf("log: %q %q %q", action, target, detail)
	}
	// turn sharing off for the reported account, from the report
	id := r["id"].(string)
	if code, _ := admin.c.do("POST", "/api/admin/reports/"+id, map[string]any{"action": "sharing_off"}, true); code != 200 {
		t.Fatal("sharing_off")
	}
	if e.app.sharingFor(m1.id) {
		t.Fatal("sharing still on")
	}
	_, out = admin.c.do("GET", "/api/admin/reports", nil, false)
	r = out["reports"].([]any)[0].(map[string]any)
	if r["state"] != "sharing_off" || r["handled_by"] != "owner@x.org" || r["reported"].(map[string]any)["sharing_off"] != true || out["open"] != float64(0) {
		t.Fatalf("after: %v", out)
	}
	// a new report (the old one is closed), dismissed
	rep(m2, "reason", "spam", "share_id", "")
	_, out = admin.c.do("GET", "/api/admin/reports", nil, false)
	r = out["reports"].([]any)[0].(map[string]any)
	if r["state"] != "open" || r["reason"] != "spam" {
		t.Fatalf("new: %v", r)
	}
	if code, _ := admin.c.do("POST", "/api/admin/reports/"+r["id"].(string), map[string]any{"action": "dismiss"}, true); code != 200 {
		t.Fatal("dismiss")
	}
	if code, _ := admin.c.do("POST", "/api/admin/reports/"+randID(), map[string]any{"action": "dismiss"}, true); code != 404 {
		t.Fatal("unknown report")
	}
	if code, _ := admin.c.do("POST", "/api/admin/reports/"+id, map[string]any{"action": "delete"}, true); code != 400 {
		t.Fatal("unknown action")
	}
	// someone the reporter blocked can still be reported, without a share
	m2.c.do("DELETE", a.path("/members/"+m2.id), nil, true)
	if code, _ := rep(m2, "share_id", ""); code != 404 {
		t.Fatal("no longer related, not blocked")
	}
	if code, _ := m2.block(m1.id); code != 404 {
		t.Fatal("block of someone no longer related")
	}
}

func TestReportsAreLimited(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	a := e.newShare(owner, "album")
	a.invite(m1, roleView)
	for i := 0; i < reportsPerDay; i++ {
		if code, out := m1.c.do("POST", "/api/reports", map[string]any{"user_id": owner.id, "reason": "spam"}, true); code != 201 {
			t.Fatalf("%d: %d %v", i, code, out)
		}
	}
	if code, _ := m1.c.do("POST", "/api/reports", map[string]any{"user_id": owner.id, "reason": "spam"}, true); code != 429 {
		t.Fatalf("over the limit: %d", code)
	}
	// account deletion takes the blocks along, but the reports stay for the administrators, with the e-mail
	m1.block(owner.id)
	admin := owner
	if code, _ := admin.c.do("DELETE", "/api/admin/users/"+m1.id, nil, true); code != 200 {
		t.Fatal("delete")
	}
	var blocks, reports int
	e.app.db.QueryRow(`SELECT (SELECT COUNT(*) FROM blocks), (SELECT COUNT(*) FROM reports)`).Scan(&blocks, &reports)
	if blocks != 0 || reports != 1 { // the same open report again is kept once
		t.Fatalf("left: %d blocks, %d reports", blocks, reports)
	}
	code, out := admin.c.do("GET", "/api/admin/reports", nil, true)
	list, _ := out["reports"].([]any)
	if code != 200 || len(list) != 1 || !strings.Contains(strOr(list[0].(map[string]any)["reporter"].(map[string]any)["email"]), "(deleted account)") {
		t.Fatalf("admin list after the deletion: %d %v", code, out)
	}
	if code, _ := admin.c.do("POST", "/api/admin/reports/"+strOr(list[0].(map[string]any)["id"]), map[string]any{"action": "dismiss"}, true); code/100 != 2 {
		t.Fatalf("dismiss after the deletion: %d", code)
	}
}

// Someone only invited, who never joined, can't be blocked or reported by the inviter: a report names only people
// who did something (sent an invitation, owned or joined an album). The invitee can report the inviter.
func TestReportAndBlockNeedSomeoneWhoActed(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	a := e.newShare(owner, "album")
	a.invite(m1, roleView)
	for _, body := range []map[string]any{{"user_id": m1.id, "reason": "child_safety"}, {"user_id": m1.id, "share_id": a.id, "reason": "child_safety"}} {
		if code, _ := owner.c.do("POST", "/api/reports", body, true); code != 404 {
			t.Fatalf("report of someone only invited %v: %d", body, code)
		}
	}
	if code, _ := owner.block(m1.id); code != 404 {
		t.Fatalf("block of someone only invited: %d", code)
	}
	if code, out := m1.c.do("POST", "/api/reports", map[string]any{"user_id": owner.id, "share_id": a.id, "reason": "spam"}, true); code != 201 {
		t.Fatalf("the invitee reports the inviter: %d %v", code, out)
	}
	if code, out := m1.c.do("POST", a.path("/accept"), nil, true); code != 200 {
		t.Fatalf("accept: %d %v", code, out)
	}
	if code, out := owner.c.do("POST", "/api/reports", map[string]any{"user_id": m1.id, "reason": "harassment"}, true); code != 201 {
		t.Fatalf("report after joining: %d %v", code, out)
	}
}

// Parallel reports can't pass the daily limit together.
func TestReportLimitHoldsInParallel(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	e.newShare(owner, "album").invite(m1, roleView)
	var wg sync.WaitGroup
	var ok atomic.Int32
	for i := 0; i < 3*reportsPerDay; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if code, _ := m1.c.do("POST", "/api/reports", map[string]any{"user_id": owner.id, "reason": "spam", "text": fmt.Sprint(i)}, true); code == 201 {
				ok.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if n := ok.Load(); n > reportsPerDay {
		t.Fatalf("%d reports went through, limit %d", n, reportsPerDay)
	}
}

func TestSafetyMigrationRunsTwice(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 2; i++ {
		if err := migrateSafety(e.app.db); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCleanReportText(t *testing.T) {
	for in, want := range map[string]bool{"": true, "  hi  ": true, "a\nb": true, "a\rb": false, "a\u2028b": false, "a\u202eb": false, "a\u2066b": false, "a\tb": false, "\xff": false} {
		if _, ok := cleanReportText(in); ok != want {
			t.Errorf("%q: %v", in, ok)
		}
	}
}

// A restore keeps the blocks and reports made since the backup, and what the administrators did with them.
func TestRestoreKeepsBlocksAndReports(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	a := e.newShare(owner, "album")
	a.join(m1, roleView)
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	m1.block(owner.id)
	m1.c.do("POST", "/api/reports", map[string]any{"user_id": owner.id, "share_id": a.id, "reason": "spam"}, true)
	app2 := restoredApp(t, e)
	var blocks, reports, rules int
	app2.db.QueryRow(`SELECT COUNT(*) FROM blocks WHERE user_id=? AND blocked_id=?`, m1.id, owner.id).Scan(&blocks)
	app2.db.QueryRow(`SELECT COUNT(*) FROM reports WHERE reporter_id=?`, m1.id).Scan(&reports)
	app2.db.QueryRow(`SELECT sharing_rules FROM users WHERE id=?`, m1.id).Scan(&rules)
	if blocks != 1 || reports != 1 || rules != sharingRulesVersion {
		t.Fatalf("after the restore: %d blocks, %d reports, rules %d", blocks, reports, rules)
	}
}
