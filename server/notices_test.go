package main

import (
	"strings"
	"testing"
	"time"
)

// Notices are kept at most noticesAge: the janitor prunes every account's old ones, also of an account that gets no
// new notice, and none older is shown even before it ran.
func TestOldNoticesAreDroppedWithoutANewOne(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, _ := e.setupAdmin("admin@x.org")
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	ub, _ := e.app.userByEmail("bob@x.org")
	e.app.notify(ub.ID, noticeTwoFactorReset, "", "")
	if k := shownKinds(t, bob); len(k) != 1 {
		t.Fatalf("shown: %v", k)
	}
	clk.tick(noticesAge + time.Hour)
	e.app.db.Exec(`UPDATE sessions SET last_seen=?, expires_at=?`, clk.at.Unix(), clk.at.Add(sessionIdle).Unix())
	if k := shownKinds(t, bob); len(k) != 0 {
		t.Fatalf("older than %v still shown: %v", noticesAge, k)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=?`, ub.ID).Scan(&n)
	if n != 1 {
		t.Fatalf("%d stored before the janitor ran", n)
	}
	e.app.pruneNotices()
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=?`, ub.ID).Scan(&n)
	if n != 0 {
		t.Fatalf("%d left after the janitor", n)
	}
}

// Someone who has the password but no code repeats the password step every 4 minutes for 5 hours: the notice about
// it is shown pendingTTL after the first step, not postponed by the later ones, and there is at most one an hour.
func TestRepeatedPasswordStepsDontHideTheNotice(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	u, _ := e.app.userByEmail("admin@x.org")
	shown := func() (n int) {
		e.app.db.Exec(`UPDATE sessions SET last_seen=?, expires_at=?`, clk.at.Unix(), clk.at.Add(sessionIdle).Unix())
		for _, k := range shownKinds(t, admin) {
			if k == noticePasswordUsed {
				n++
			}
		}
		return
	}
	start := clk.at
	firstShown := time.Duration(-1)
	for clk.at.Sub(start) < 5*time.Hour {
		e.passwordStep(e.client(), "admin@x.org", ab)
		for i := 0; i < 4; i++ {
			clk.tick(time.Minute)
			if firstShown < 0 && shown() > 0 {
				firstShown = clk.at.Sub(start)
			}
		}
	}
	if firstShown < 0 || firstShown > pendingTTL+time.Minute {
		t.Fatalf("first shown after %v, want at most %v", firstShown, pendingTTL+time.Minute)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind=?`, u.ID, noticePasswordUsed).Scan(&n)
	if n < 4 || n > 6 {
		t.Fatalf("%d notices in 5 hours, want one an hour", n)
	}
}

// Changes to two-step sign-in made on one device are shown on the account's other devices that were signed in then:
// not on the device that made them, and not on one that signs in afterwards.
func TestTwoFactorChangesAreNoticedElsewhere(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	other := e.login("admin@x.org", ab)
	dismissAll := func(c *client) {
		_, out := c.do("GET", "/api/me/notices", nil, false)
		for _, n := range out["notices"].([]any) {
			c.do("POST", "/api/me/notices/"+itoa(int64(n.(map[string]any)["id"].(float64)))+"/dismiss", nil, true)
		}
	}
	dismissAll(admin)
	expect := func(kind string) {
		t.Helper()
		if k := shownKinds(t, other); len(k) != 1 || k[0] != kind {
			t.Fatalf("other device: %v, want [%s]", k, kind)
		}
		if k := shownKinds(t, admin); len(k) != 0 {
			t.Fatalf("the device that made the change: %v", k)
		}
		dismissAll(other)
	}
	secret, codes := e.enable2FA(admin, ab)
	expect(noticeTOTPAdded)
	clk.tick(30 * time.Second)
	if code, _ := admin.do("POST", "/api/me/2fa/recovery-codes", map[string]any{"current_auth": ab["auth"], "code": codeAt(t, secret, clk.at)}, true); code != 200 {
		t.Fatal(code)
	}
	expect(noticeRecoveryCodes)
	clk.tick(time.Second)
	if code, _ := admin.do("POST", "/api/me/2fa/disable", map[string]any{"current_auth": ab["auth"], "code": codes[0]}, true); code == 200 {
		t.Fatal("an old recovery code worked")
	}
	clk.tick(30 * time.Second)
	if code, _ := admin.do("POST", "/api/me/2fa/disable", map[string]any{"current_auth": ab["auth"], "code": codeAt(t, secret, clk.at)}, true); code != 200 {
		t.Fatal(code)
	}
	// a device signed in after a change isn't shown it
	clk.tick(time.Second)
	if k := shownKinds(t, e.login("admin@x.org", ab)); len(k) != 0 {
		t.Fatalf("later device: %v", k)
	}
	if k := shownKinds(t, other); len(k) != 2 || k[1] != noticeTwoFactorOff {
		t.Fatalf("other device: %v", k)
	}
}

// Passkeys added or removed are noticed the same way; removing the last one turns two-step sign-in off.
func TestPasskeyChangesAreNoticedElsewhere(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab, k, codes := e.adminWithPasskey()
	clk.tick(time.Second)
	other := e.hostClient()
	p := e.passwordStep(other, "admin@x.org", ab)
	if r := other.post("/api/auth/login/2fa", map[string]any{"pending": p, "code": codes[0]}); r.code != 200 {
		t.Fatalf("second device: %d %v", r.code, r.body)
	}
	k2 := newSoftKey(t)
	e.addPasskey(admin, ab, k2, "passkey", e.proofPasskey(admin, k))
	if got := shownKinds(t, other); len(got) != 1 || got[0] != noticePasskeyAdded {
		t.Fatalf("added: %v", got)
	}
	_, l := admin.do("GET", "/api/me/passkeys", nil, false)
	ids := []string{}
	for _, x := range l["passkeys"].([]any) {
		ids = append(ids, x.(map[string]any)["id"].(string))
	}
	if code, out := admin.do("DELETE", "/api/me/passkeys/"+ids[0], map[string]any{"current_auth": ab["auth"], "code": codes[1]}, true); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	if code, out := admin.do("DELETE", "/api/me/passkeys/"+ids[1], map[string]any{"current_auth": ab["auth"], "code": codes[2]}, true); code != 200 || out["two_factor"] != false {
		t.Fatalf("delete the last: %d %v", code, out)
	}
	got := shownKinds(t, other)
	if len(got) != 3 || got[0] != noticeTwoFactorOff || got[1] != noticePasskeyRemoved {
		t.Fatalf("removed: %v", got)
	}
	if got := shownKinds(t, admin); len(got) != 1 || got[0] != noticeSignIn { // only the other device's sign-in
		t.Fatalf("on the device that made them: %v", got)
	}
}

// An administrator's reset asks the person to turn two-step sign-in on again; once they do, the notice is gone on
// every device.
func TestResetNoticeGoesWhenTwoStepIsBackOn(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, _ := e.setupAdmin("admin@x.org")
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	other := e.login("bob@x.org", bb)
	ub, _ := e.app.userByEmail("bob@x.org")
	e.app.notify(ub.ID, noticeTwoFactorReset, "", "")
	if k := shownKinds(t, other); len(k) != 1 || k[0] != noticeTwoFactorReset {
		t.Fatalf("before: %v", k)
	}
	e.enable2FA(bob, bb)
	for _, c := range []*client{bob, other} {
		for _, k := range shownKinds(t, c) {
			if k == noticeTwoFactorReset {
				t.Fatalf("the reset notice is still shown: %v", shownKinds(t, c))
			}
		}
	}
}

// A new recovery key is shown on the account's other devices that were signed in at the time, like a change to
// two-step sign-in, and is in the activity log: the old key stops working, and a key made by someone else would outlast
// a password change.
func TestNewRecoveryKeyIsNoticedElsewhere(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	other := e.login("admin@x.org", ab)
	for _, c := range []*client{admin, other} {
		_, out := c.do("GET", "/api/me/notices", nil, false)
		for _, n := range out["notices"].([]any) {
			c.do("POST", "/api/me/notices/"+itoa(int64(n.(map[string]any)["id"].(float64)))+"/dismiss", nil, true)
		}
	}
	clk.tick(time.Second)
	if code, out := admin.do("POST", "/api/auth/recovery-key", map[string]any{"current_auth": ab["auth"],
		"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": rb(32)}, true); code != 200 {
		t.Fatalf("new recovery key: %d %v", code, out)
	}
	if k := shownKinds(t, other); len(k) != 1 || k[0] != noticeRecoveryKey {
		t.Fatalf("other device: %v", k)
	}
	if k := shownKinds(t, admin); len(k) != 0 {
		t.Fatalf("the device that made it: %v", k)
	}
	clk.tick(time.Second)
	if k := shownKinds(t, e.login("admin@x.org", ab)); len(k) != 0 {
		t.Fatalf("a device signed in afterwards: %v", k)
	}
	_, audit := admin.do("GET", "/api/admin/audit", nil, false)
	if !strings.Contains(mustJSON(audit), "made a new recovery key") {
		t.Fatalf("not in the activity log: %v", audit)
	}
}

// A recovery key made from another session isn't replaced by a password change: the device that changes the password
// (after it, the only one signed in) is told again where that key was made, also when it had dismissed the first
// notice, and the answer says so. A key made by the changing session itself tells nothing.
func TestPasswordChangeTellsOfARecoveryKeyMadeElsewhere(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	owner, ab := e.setupAdmin("admin@x.org")
	thief := e.login("admin@x.org", ab)
	clk.tick(time.Second)
	newKey := func(c *client) {
		t.Helper()
		if code, out := c.do("POST", "/api/auth/recovery-key", map[string]any{"current_auth": ab["auth"],
			"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": rb(32)}, true); code != 200 {
			t.Fatalf("new recovery key: %d %v", code, out)
		}
	}
	dismissAll := func(c *client) {
		_, out := c.do("GET", "/api/me/notices", nil, false)
		for _, n := range out["notices"].([]any) {
			c.do("POST", "/api/me/notices/"+itoa(int64(n.(map[string]any)["id"].(float64)))+"/dismiss", nil, true)
		}
	}
	newKey(thief)
	dismissAll(owner)
	clk.tick(time.Second)
	nb := bundle()
	code, out := owner.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
		"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true)
	if code != 200 || out["recovery_key_elsewhere"] != true || out["recovery_key_replaced"] != false {
		t.Fatalf("password change: %d %v", code, out)
	}
	if k := shownKinds(t, owner); len(k) != 1 || k[0] != noticeRecoveryKey {
		t.Fatalf("not told again: %v", k)
	}
	// once the person made a new key themselves, a later password change has nothing to tell
	dismissAll(owner)
	ab = with(ab, "auth", nb["auth"])
	newKey(owner)
	clk.tick(time.Second)
	nb = bundle()
	code, out = owner.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
		"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true)
	if code != 200 || out["recovery_key_elsewhere"] != false {
		t.Fatalf("password change after making a key here: %d %v", code, out)
	}
	if k := shownKinds(t, owner); len(k) != 0 {
		t.Fatalf("told of its own key: %v", k)
	}
}

// A change to two-step sign-in is dismissed per device: another session held by whoever made the change (older than
// the one that made it, so it is shown the notice too) takes it down only for itself, not on the person's devices.
func TestTwoFactorChangeNoticeIsDismissedPerDevice(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	owner, ab := e.setupAdmin("admin@x.org")
	clk.tick(time.Second)
	older := e.login("admin@x.org", ab) // a stolen session, older than the one that makes the change
	clk.tick(time.Second)
	changer := e.login("admin@x.org", ab)
	clk.tick(time.Second)
	id := func(c *client, kind string) string {
		t.Helper()
		_, out := c.do("GET", "/api/me/notices", nil, false)
		for _, n := range out["notices"].([]any) {
			if m := n.(map[string]any); m["kind"] == kind {
				return itoa(int64(m["id"].(float64)))
			}
		}
		return ""
	}
	// a new sign-in is still dismissed for the account, by any device that is shown it
	if s := id(older, noticeSignIn); s == "" {
		t.Fatal("the sign-in is not shown")
	} else if code, _ := older.do("POST", "/api/me/notices/"+s+"/dismiss", nil, true); code != 200 {
		t.Fatalf("dismiss the sign-in: %d", code)
	} else if _, out := owner.do("GET", "/api/me/notices", nil, false); strings.Contains(mustJSON(out), `"id":`+s+`,`) {
		t.Fatal("a sign-in notice is no longer dismissed for the account")
	}
	e.enable2FA(changer, ab)
	n := id(older, noticeTOTPAdded)
	if n == "" || id(owner, noticeTOTPAdded) != n {
		t.Fatal("the change is not shown on both earlier devices")
	}
	if code, _ := older.do("POST", "/api/me/notices/"+n+"/dismiss", nil, true); code != 200 {
		t.Fatalf("dismiss: %d", code)
	}
	if id(older, noticeTOTPAdded) != "" {
		t.Fatal("still shown on the device that dismissed it")
	}
	if id(owner, noticeTOTPAdded) != n {
		t.Fatal("dismissing it on another device took it down on the person's device")
	}
	if code, _ := older.do("POST", "/api/me/notices/"+n+"/dismiss", nil, true); code != 404 {
		t.Fatalf("dismissed twice: %d", code)
	}
	if code, _ := owner.do("POST", "/api/me/notices/"+n+"/dismiss", nil, true); code != 200 || id(owner, noticeTOTPAdded) != "" {
		t.Fatalf("the person's own dismissal: %d", code)
	}
}

// A restart forgets the unfinished sign-ins: the notice made for one before it can't be known to be unneeded, so the
// person's right code after the restart (whose sign-in shares it) doesn't delete it.
func TestUnfinishedStepNoticeSurvivesARestart(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	secret, _ := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	u, _ := e.app.userByEmail("admin@x.org")
	e.passwordStep(e.client(), "admin@x.org", ab) // someone else's, never finished
	e.app.pending = newPendingStore()             // the server restarts
	clk.tick(time.Minute)
	c := e.client()
	p := e.passwordStep(c, "admin@x.org", ab)
	if r := c.post("/api/auth/login/2fa", map[string]any{"pending": p, "code": codeAt(t, secret, clk.at)}); r.code != 200 {
		t.Fatalf("sign in: %d %v", r.code, r.body)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind=?`, u.ID, noticePasswordUsed).Scan(&n)
	if n != 1 {
		t.Fatal("the notice of the sign-in from before the restart was deleted")
	}
	// without a restart, a sign-in that finishes deletes the notice it made
	e.app.db.Exec(`DELETE FROM notices`)
	clk.tick(30 * time.Second)
	p = e.passwordStep(c, "admin@x.org", ab)
	if r := c.post("/api/auth/login/2fa", map[string]any{"pending": p, "code": codeAt(t, secret, clk.at)}); r.code != 200 {
		t.Fatalf("sign in: %d %v", r.code, r.body)
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind=?`, u.ID, noticePasswordUsed).Scan(&n)
	if n != 0 {
		t.Fatal("the notice of a finished sign-in stays")
	}
}

// A password step at the same moment as a right code may be about to share the finishing sign-in's notice: while its
// pending sign-in has none yet, the notice stays; once it has it, the notice is its own and stays when it ends.
func TestNoticeBeingSharedIsNotDropped(t *testing.T) {
	p := newPendingStore()
	now := time.Now()
	p.add("a", &pendingSignIn{userID: "u", created: now, expires: now.Add(pendingTTL)}, now)
	p.setNotice("a", 7, true, now)
	p.add("b", &pendingSignIn{userID: "u", created: now, expires: now.Add(pendingTTL)}, now) // its notice not looked up yet
	dropped := false
	p.claim("a", now)
	p.done("a", true, false, now, func(int64) { dropped = true })
	if dropped {
		t.Fatal("dropped while another sign-in of the account was being given its notice")
	}
	p.setNotice("b", 7, false, now)
	p.drop("b", now)
	if _, ok := p.kept[7]; !ok {
		t.Fatal("the unfinished sign-in's notice isn't kept")
	}
	// a sign-in that ended before it was given its notice keeps it too
	p.setNotice("gone", 8, true, now)
	if _, ok := p.kept[8]; !ok {
		t.Fatal("the notice of a sign-in that ended meanwhile isn't kept")
	}
	// and one alone drops the notice it made
	p.add("c", &pendingSignIn{userID: "v", created: now, expires: now.Add(pendingTTL)}, now)
	p.setNotice("c", 9, true, now)
	p.claim("c", now)
	var got int64
	p.done("c", true, false, now, func(n int64) { got = n })
	if got != 9 {
		t.Fatalf("dropped %d", got)
	}
}
