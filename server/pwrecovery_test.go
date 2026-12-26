package main

import (
	"testing"
	"time"
)

func recoveryKeyEntries(e *env) int {
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='made a new recovery key'`).Scan(&n)
	return n
}

// A password change that brings a new recovery key stores it with the password: the old key (also one made from
// another session) stops working, a recovery opened with it ends, the new one opens the account and counts as made
// by the changing device (nothing to tell it), and it is in the activity log.
func TestPasswordChangeMakesANewRecoveryKey(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	owner, ab := e.setupAdmin("admin@x.org")
	thief := e.login("admin@x.org", ab)
	clk.tick(time.Second)
	theirs := rb(32)
	if code, out := thief.do("POST", "/api/auth/recovery-key", map[string]any{"current_auth": ab["auth"],
		"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": theirs}, true); code != 200 {
		t.Fatalf("new recovery key: %d %v", code, out)
	}
	// a recovery opened with that key before the change
	rc := e.client()
	st := e.recoverStart(rc, map[string]any{"recovery_verifier": theirs})
	dismiss := func(c *client) {
		_, out := c.do("GET", "/api/me/notices", nil, false)
		for _, n := range out["notices"].([]any) {
			c.do("POST", "/api/me/notices/"+itoa(int64(n.(map[string]any)["id"].(float64)))+"/dismiss", nil, true)
		}
	}
	dismiss(owner)
	entries := recoveryKeyEntries(e)
	clk.tick(time.Second)
	nb := bundle()
	code, out := owner.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
		"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"],
		"new_wrapped_master_recovery": nb["wrapped_master_recovery"], "new_recovery_verifier": nb["recovery_verifier"]}, true)
	if code != 200 || out["recovery_key_elsewhere"] != false || out["recovery_key_replaced"] != true {
		t.Fatalf("password change: %d %v", code, out)
	}
	if code, _ := e.client().do("POST", "/api/auth/recover/start", map[string]string{"email": "admin@x.org", "recovery_auth": theirs}, false); code != 401 {
		t.Fatalf("the old recovery key still works: %d", code)
	}
	if code, _ := rc.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle()), false); code != 403 {
		t.Fatalf("a recovery opened with the old key went through: %d", code)
	}
	if got := e.recoverStart(e.client(), nb); got["wrapped_master_recovery"] != nb["wrapped_master_recovery"] {
		t.Fatalf("new key: %v", got)
	}
	var by string
	e.app.db.QueryRow(`SELECT recovery_made_by FROM users WHERE email='admin@x.org'`).Scan(&by)
	if _, me := owner.do("GET", "/api/me", nil, false); by == "" || by != me["session_id"] {
		t.Fatalf("made by %q, not the changing session %v", by, me["session_id"])
	}
	if k := shownKinds(t, owner); len(k) != 0 {
		t.Fatalf("told of its own key: %v", k)
	}
	if recoveryKeyEntries(e) != entries+1 {
		t.Fatal("not in the activity log")
	}
	// the next password change without a new key has nothing to tell: the key is this device's
	clk.tick(time.Second)
	nb2 := bundle()
	code, out = owner.do("POST", "/api/auth/password", map[string]any{"current_auth": nb["auth"], "new_auth": nb2["auth"],
		"new_kdf": nb2["kdf"], "new_wrapped_master_pw": nb2["wrapped_master_pw"]}, true)
	if code != 200 || out["recovery_key_elsewhere"] != false || out["recovery_key_replaced"] != false {
		t.Fatalf("second change: %d %v", code, out)
	}
	if got := e.recoverStart(e.client(), nb); got["wrapped_master_recovery"] != nb["wrapped_master_recovery"] {
		t.Fatal("a change without a key replaced it")
	}
}

// Half a new recovery key, or a malformed one, is refused before anything changes: the password and the key stay.
func TestPasswordChangeRefusesAPartialRecoveryKey(t *testing.T) {
	e := newEnv(t)
	owner, ab := e.setupAdmin("admin@x.org")
	before := mustUser(t, e)
	nb := bundle()
	base := map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}
	for name, req := range map[string]map[string]any{
		"wrap only":     with(base, "new_wrapped_master_recovery", rb(wrappedLen)),
		"verifier only": with(base, "new_recovery_verifier", rb(32)),
		"short wrap":    with(base, "new_wrapped_master_recovery", rb(10), "new_recovery_verifier", rb(32)),
		"short verif.":  with(base, "new_wrapped_master_recovery", rb(wrappedLen), "new_recovery_verifier", rb(16)),
	} {
		if code, out := owner.do("POST", "/api/auth/password", req, true); code != 400 {
			t.Fatalf("%s: %d %v", name, code, out)
		}
	}
	if u := mustUser(t, e); u.AuthHash != before.AuthHash || u.RecoveryHash != before.RecoveryHash || u.WrappedMasterRecovery != before.WrappedMasterRecovery {
		t.Fatal("changed")
	}
}

// With two-step sign-in on, the new recovery key is stored only with the second step, as the password is.
func TestPasswordChangeRecoveryKeyNeedsTheSecondStep(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	owner, ab := e.setupAdmin("admin@x.org")
	secret, _ := e.enable2FA(owner, ab)
	clk.tick(30 * time.Second)
	before := mustUser(t, e)
	nb := bundle()
	req := map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"],
		"new_wrapped_master_recovery": nb["wrapped_master_recovery"], "new_recovery_verifier": nb["recovery_verifier"]}
	if code, out := owner.do("POST", "/api/auth/password", req, true); code != 403 || out["code"] != stepUpRequired {
		t.Fatalf("without the second step: %d %v", code, out)
	}
	if u := mustUser(t, e); u.RecoveryHash != before.RecoveryHash || u.AuthHash != before.AuthHash {
		t.Fatal("changed without the second step")
	}
	if code, out := owner.do("POST", "/api/auth/password", with(req, "code", codeAt(t, secret, clk.at)), true); code != 200 || out["recovery_key_replaced"] != true {
		t.Fatalf("with the code: %d %v", code, out)
	}
	if u := mustUser(t, e); !verifySecret(u.RecoveryHash, nb["recovery_verifier"].(string)) {
		t.Fatal("new key not stored")
	}
}
