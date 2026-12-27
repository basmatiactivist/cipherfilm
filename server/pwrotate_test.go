package main

import (
	"net/http"
	"testing"
	"time"
)

// Password change with a new recovery key (docs/CRYPTO.md, "Password change"): what the other devices are told, that
// the old password and the old recovery key both stop working at once, that a failed change leaves everything as it
// was, the limits, and that nothing of it reaches another account.

// sessionEnd is what a signed-out device is told on its next request: X-CF-Session and X-CF-Session-Reason.
func sessionEnd(t *testing.T, e *env, c *client) (string, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", e.srv.URL+"/api/items", nil)
	resp, err := c.c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 401 {
		t.Fatalf("still signed in: %d", resp.StatusCode)
	}
	return resp.Header.Get("X-CF-Session"), resp.Header.Get("X-CF-Session-Reason")
}

func changeReqOf(cur any, nb map[string]any, key bool) map[string]any {
	m := map[string]any{"current_auth": cur, "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}
	if key {
		m["new_wrapped_master_recovery"] = nb["wrapped_master_recovery"]
		m["new_recovery_verifier"] = nb["recovery_verifier"]
	}
	return m
}

func canLogin(e *env, email string, auth any) bool {
	code, _ := e.client().do("POST", "/api/auth/login", map[string]any{"email": email, "auth": auth}, false)
	return code == 200
}

func canRecover(e *env, email string, verifier any) bool {
	code, _ := e.client().do("POST", "/api/auth/recover/start", map[string]any{"email": email, "recovery_auth": verifier}, false)
	return code == 200
}

// The other devices learn why they were signed out: the password changed and the recovery key was replaced (or, from
// an older client, the password alone), or the account was recovered. A sign-out from Account › Devices says no reason.
func TestSignedOutDevicesAreToldWhy(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	owner, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	clk.tick(time.Second)
	nb := bundle()
	if code, out := owner.do("POST", "/api/auth/password", changeReqOf(ab["auth"], nb, true), true); code != 200 || out["recovery_key_replaced"] != true {
		t.Fatalf("change: %d %v", code, out)
	}
	if h, why := sessionEnd(t, e, phone); h != "revoked" || why != revokeReasonPasswordKey {
		t.Fatalf("with a new key: %q %q", h, why)
	}
	// the changing session itself carries on
	if code, _ := owner.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("the changing session ended")
	}

	// an older client's change keeps the recovery key: the reason says only the password
	tablet := e.login("admin@x.org", nb)
	clk.tick(time.Second)
	nb2 := bundle()
	if code, out := owner.do("POST", "/api/auth/password", changeReqOf(nb["auth"], nb2, false), true); code != 200 || out["recovery_key_replaced"] != false {
		t.Fatalf("change without a key: %d %v", code, out)
	}
	if h, why := sessionEnd(t, e, tablet); h != "revoked" || why != revokeReasonPassword {
		t.Fatalf("without a new key: %q %q", h, why)
	}

	// a recovery: every session, the one that was signed in too
	laptop := e.login("admin@x.org", nb2)
	st := e.recoverStart(e.client(), nb)
	if code, out := e.client().do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle()), false); code != 200 {
		t.Fatalf("recover: %d %v", code, out)
	}
	for name, c := range map[string]*client{"laptop": laptop, "owner": owner} {
		if h, why := sessionEnd(t, e, c); h != "revoked" || why != revokeReasonRecovered {
			t.Fatalf("%s after a recovery: %q %q", name, h, why)
		}
	}

	// signed out from Account › Devices: revoked, no reason
	e2 := newEnv(t)
	o2, b2 := e2.setupAdmin("admin@x.org")
	p2 := e2.login("admin@x.org", b2)
	if code, out := o2.do("POST", "/api/me/sessions/end-others", nil, true); code != 200 {
		t.Fatalf("sign out others: %d %v", code, out)
	}
	if h, why := sessionEnd(t, e2, p2); h != "revoked" || why != "" {
		t.Fatalf("from Devices: %q %q", h, why)
	}
}

// Once the change answers 200, neither the old password nor the old recovery key works, and both new ones do: there
// is no moment after it in which the old pair still opens the account.
func TestPasswordChangeEndsTheOldPasswordAndRecoveryKeyTogether(t *testing.T) {
	e := newEnv(t)
	owner, ab := e.setupAdmin("admin@x.org")
	if !canLogin(e, "admin@x.org", ab["auth"]) || !canRecover(e, "admin@x.org", ab["recovery_verifier"]) {
		t.Fatal("the old pair doesn't work before the change")
	}
	nb := bundle()
	if code, out := owner.do("POST", "/api/auth/password", changeReqOf(ab["auth"], nb, true), true); code != 200 {
		t.Fatalf("change: %d %v", code, out)
	}
	if canLogin(e, "admin@x.org", ab["auth"]) {
		t.Fatal("the old password still signs in")
	}
	if canRecover(e, "admin@x.org", ab["recovery_verifier"]) {
		t.Fatal("the old recovery key still works")
	}
	if !canLogin(e, "admin@x.org", nb["auth"]) {
		t.Fatal("the new password doesn't sign in")
	}
	got := e.recoverStart(e.client(), nb)
	if got["wrapped_master_recovery"] != nb["wrapped_master_recovery"] {
		t.Fatalf("the new recovery key opens %v", got["wrapped_master_recovery"])
	}
	// the old one can't finish anything with the new key's ticket either: a ticket belongs to the key that opened it
	if code, _ := e.client().do("POST", "/api/auth/recover/start", map[string]any{"email": "admin@x.org", "recovery_auth": ab["recovery_verifier"]}, false); code != 401 {
		t.Fatalf("old recovery key: %d", code)
	}
}

// A change that fails while it is stored (the database refuses the new recovery key after the password was written in
// the same transaction) leaves everything as it was: the old password, the old recovery key, the other devices'
// sessions, and nothing marked as signed out.
func TestFailedPasswordChangeLeavesTheOldState(t *testing.T) {
	e := newEnv(t)
	owner, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	before := mustUser(t, e)
	if _, err := e.app.db.Exec(`CREATE TRIGGER broken BEFORE UPDATE OF recovery_hash ON users BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`); err != nil {
		t.Fatal(err)
	}
	nb := bundle()
	if code, out := owner.do("POST", "/api/auth/password", changeReqOf(ab["auth"], nb, true), true); code != 500 {
		t.Fatalf("with the database failing: %d %v", code, out)
	}
	e.app.db.Exec(`DROP TRIGGER broken`)
	u := mustUser(t, e)
	if u.AuthHash != before.AuthHash || u.WrappedMasterPW != before.WrappedMasterPW || u.RecoveryHash != before.RecoveryHash ||
		u.WrappedMasterRecovery != before.WrappedMasterRecovery {
		t.Fatal("half of the change was stored")
	}
	if code, _ := phone.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("the other device was signed out by a change that failed")
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM revoked_sessions`).Scan(&n)
	if n != 0 {
		t.Fatalf("%d sessions marked as signed out", n)
	}
	if !canLogin(e, "admin@x.org", ab["auth"]) || !canRecover(e, "admin@x.org", ab["recovery_verifier"]) {
		t.Fatal("the old password or recovery key stopped working")
	}
	if canLogin(e, "admin@x.org", nb["auth"]) || canRecover(e, "admin@x.org", nb["recovery_verifier"]) {
		t.Fatal("the new password or recovery key works")
	}
	// sent again once the database is well, it goes through
	if code, out := owner.do("POST", "/api/auth/password", changeReqOf(ab["auth"], nb, true), true); code != 200 || out["recovery_key_replaced"] != true {
		t.Fatalf("sent again: %d %v", code, out)
	}
	if h, why := sessionEnd(t, e, phone); h != "revoked" || why != revokeReasonPasswordKey {
		t.Fatalf("after the change went through: %q %q", h, why)
	}
}

// The limits are those of a password change without a key: wrong proofs count per session, and over the limit even
// the right proof with a new key is refused and nothing is stored.
func TestPasswordChangeWithKeyKeepsItsLimits(t *testing.T) {
	e := newEnv(t)
	owner, ab := e.setupAdmin("admin@x.org")
	before := mustUser(t, e)
	nb := bundle()
	limited := false
	for i := 0; i < 30 && !limited; i++ {
		code, _ := owner.do("POST", "/api/auth/password", changeReqOf(rb(32), nb, true), true)
		switch code {
		case 403:
		case 429:
			limited = true
		default:
			t.Fatalf("wrong proof %d: %d", i, code)
		}
	}
	if !limited {
		t.Fatal("wrong proofs were never limited")
	}
	if code, _ := owner.do("POST", "/api/auth/password", changeReqOf(ab["auth"], nb, true), true); code != 429 {
		t.Fatalf("the right proof over the limit: %d", code)
	}
	if u := mustUser(t, e); u.AuthHash != before.AuthHash || u.RecoveryHash != before.RecoveryHash {
		t.Fatal("stored over the limit")
	}
}

// Another account can't use the route against this one: its session changes only its own password and recovery key,
// this account's proof is refused there, and this account's recovery key opens nothing of the other's.
func TestPasswordChangeStaysInItsAccount(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	bob.do("GET", "/api/me", nil, false)
	adminBefore := mustUser(t, e)
	// admin's proof from bob's session: refused, nothing changes on either account
	nb := bundle()
	if code, _ := bob.do("POST", "/api/auth/password", changeReqOf(ab["auth"], nb, true), true); code != 403 {
		t.Fatalf("admin's proof from bob's session: %d", code)
	}
	// bob's own change with a new key: only bob's account changes
	if code, out := bob.do("POST", "/api/auth/password", changeReqOf(bb["auth"], nb, true), true); code != 200 || out["recovery_key_replaced"] != true {
		t.Fatalf("bob's change: %d %v", code, out)
	}
	if u := mustUser(t, e); u.AuthHash != adminBefore.AuthHash || u.RecoveryHash != adminBefore.RecoveryHash || u.WrappedMasterRecovery != adminBefore.WrappedMasterRecovery {
		t.Fatal("bob's change touched admin's account")
	}
	if !canRecover(e, "admin@x.org", ab["recovery_verifier"]) || !canLogin(e, "admin@x.org", ab["auth"]) {
		t.Fatal("admin's password or recovery key stopped working")
	}
	if code, _ := admin.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("bob's change signed admin out")
	}
	// bob's new key opens only bob's account; admin's key nothing of bob's
	if canRecover(e, "admin@x.org", nb["recovery_verifier"]) {
		t.Fatal("bob's new recovery key opens admin's account")
	}
	if canRecover(e, "bob@x.org", ab["recovery_verifier"]) || canRecover(e, "bob@x.org", bb["recovery_verifier"]) {
		t.Fatal("admin's key or bob's old key opens bob's account")
	}
	if !canRecover(e, "bob@x.org", nb["recovery_verifier"]) {
		t.Fatal("bob's new key doesn't work")
	}
}
