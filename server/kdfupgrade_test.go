package main

import (
	"encoding/json"
	"testing"
	"time"
)

func weakKDF() map[string]any {
	return map[string]any{"alg": "argon2id13", "v": 1, "ops": 2, "mem": 32 << 20, "salt": rb(16)}
}

func defaultKDF() map[string]any {
	return map[string]any{"alg": "argon2id13", "v": 1, "ops": 3, "mem": 128 << 20, "salt": rb(16)}
}

// the default of 2.17 and before (3, 64 MiB): below today's, so raised too
func oldDefaultKDF() map[string]any {
	return map[string]any{"alg": "argon2id13", "v": 1, "ops": 3, "mem": 64 << 20, "salt": rb(16)}
}

// an account made with the weakest settings the server takes (as by an older or other client)
func (e *env) weakAdmin() (*client, map[string]any) {
	e.t.Helper()
	c := e.client()
	b := with(bundle(), "kdf", weakKDF(), "setup_token", e.knownSetupToken(), "email", "admin@x.org")
	if code, out := c.do("POST", "/api/setup", b, false); code != 201 {
		e.t.Fatalf("setup: %d %v", code, out)
	}
	return c, b
}

func raiseLogin(auth any, kdf map[string]any, newAuth string) map[string]any {
	return map[string]any{"email": "admin@x.org", "auth": auth, "new_kdf": kdf, "new_auth": newAuth}
}

func raises(e *env) int {
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='strengthened the password hash'`).Scan(&n)
	return n
}

func kdfOf(t *testing.T, u *user) kdfParams {
	t.Helper()
	var k kdfParams
	if err := json.Unmarshal([]byte(u.KDF), &k); err != nil {
		t.Fatal(err)
	}
	return k
}

func unchanged(t *testing.T, e *env, before *user, what string) {
	t.Helper()
	if u := mustUser(t, e); u.AuthHash != before.AuthHash || u.KDF != before.KDF || u.WrappedMasterPW != before.WrappedMasterPW {
		t.Fatalf("%s: the password hash changed", what)
	}
}

// A sign-in with the password that brings stronger settings and the proof made with them leaves the raise open for
// its session; the session finishes it with the master key's new wrap and the same new proof. Then the new settings
// are the account's, the old proof stops working and the new one signs in; the recovery key and the master key's
// other wraps carry over, and the device cookie (bound to the password hash) is the new one's.
func TestSignInRaisesWeakPasswordHash(t *testing.T) {
	e := newEnv(t)
	_, ab := e.weakAdmin()
	before := mustUser(t, e)
	nk, na, nw := defaultKDF(), rb(32), rb(wrappedLen)
	c := e.client()
	code, out := c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], nk, na), false)
	if code != 200 || out["kdf_upgrade"] != true || out["wrapped_master_pw"] != ab["wrapped_master_pw"] {
		t.Fatalf("sign-in: %d %v", code, out)
	}
	unchanged(t, e, before, "before the wrap came")
	code, out = c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": nw}, true)
	if code != 200 || out["wrapped_master_pw"] != nw || out["kdf"].(map[string]any)["salt"] != nk["salt"] {
		t.Fatalf("finish: %d %v", code, out)
	}
	u := mustUser(t, e)
	if !verifySecret(u.AuthHash, na) || verifySecret(u.AuthHash, ab["auth"].(string)) || u.WrappedMasterPW != nw || kdfOf(t, u).Ops != 3 || kdfOf(t, u).Mem != 128<<20 {
		t.Fatal("not raised")
	}
	if u.RecoveryHash != before.RecoveryHash || u.WrappedMasterRecovery != before.WrappedMasterRecovery || u.WrappedPrivkey != before.WrappedPrivkey {
		t.Fatal("more than the password's wrap changed")
	}
	if !e.knows(c, "admin@x.org") {
		t.Fatal("the device cookie is not bound to the new password hash")
	}
	if raises(e) != 1 {
		t.Fatal("not in the activity log")
	}
	// single use
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("finished twice: %d", code)
	}
	// the params the next sign-in is given are the new ones; the old proof is refused, the new one signs in, and an
	// account at the default isn't offered a raise again
	_, p := e.client().do("GET", "/api/auth/params?email=admin@x.org", nil, false)
	if p["ops"].(float64) != 3 {
		t.Fatalf("params: %v", p)
	}
	if code, _ := e.client().do("POST", "/api/auth/login", map[string]any{"email": "admin@x.org", "auth": ab["auth"]}, false); code != 401 {
		t.Fatalf("old proof: %d", code)
	}
	if code, out := e.client().do("POST", "/api/auth/login", raiseLogin(na, defaultKDF(), rb(32)), false); code != 200 || out["kdf_upgrade"] != nil {
		t.Fatalf("at the default: %d %v", code, out)
	}
}

// The raise is never a way around the sign-in's proof: with a wrong password nothing is left open; a raise to other
// settings than exactly the default where the account is weaker (equal, weaker, beyond the default, out of range,
// malformed) is not left open and the sign-in goes on without it; a
// session can't finish a raise it wasn't given, nor one with another proof than its sign-in sent.
func TestPasswordHashRaiseNeedsTheSignInsProof(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.weakAdmin()
	before := mustUser(t, e)
	if code, out := e.client().do("POST", "/api/auth/login", raiseLogin(rb(32), defaultKDF(), rb(32)), false); code != 401 || out["kdf_upgrade"] != nil {
		t.Fatalf("wrong password: %d %v", code, out)
	}
	k := func(ops, mem int) map[string]any { return with(defaultKDF(), "ops", ops, "mem", mem) }
	for name, nk := range map[string]map[string]any{
		"same":         k(2, 32<<20),
		"beyond":       k(10, 1<<30),
		"more time":    k(4, 128<<20),
		"more memory":  k(3, 256<<20),
		"old default":  k(3, 64<<20),
		"memory only":  k(2, 64<<20),
		"less memory":  k(4, 16<<20),
		"less time":    k(1, 128<<20),
		"out of range": k(11, 64<<20),
		"other alg":    with(defaultKDF(), "alg", "scrypt"),
		"short salt":   with(defaultKDF(), "salt", rb(8)),
	} {
		c := e.client()
		code, out := c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], nk, rb(32)), false)
		if code != 200 || out["kdf_upgrade"] != nil {
			t.Fatalf("%s: %d %v", name, code, out)
		}
		if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": rb(32), "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
			t.Fatalf("%s: finished: %d", name, code)
		}
	}
	if code, out := e.client().do("POST", "/api/auth/login", raiseLogin(ab["auth"], defaultKDF(), rb(16)), false); code != 200 || out["kdf_upgrade"] != nil {
		t.Fatalf("short proof: %d %v", code, out)
	}
	// a session that signed in without a raise (or long before) has none to finish
	if code, _ := admin.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": rb(32), "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("no raise: %d", code)
	}
	// another proof than the sign-in sent: refused, and the raise is used up
	na := rb(32)
	c := e.client()
	if code, out := c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], defaultKDF(), na), false); code != 200 || out["kdf_upgrade"] != true {
		t.Fatalf("sign-in: %d %v", code, out)
	}
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": rb(32), "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 400 {
		t.Fatalf("other proof: %d", code)
	}
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("after a wrong one: %d", code)
	}
	unchanged(t, e, before, "after the refusals")
	if raises(e) != 0 {
		t.Fatal("in the activity log")
	}
}

// An open raise ends after raiseTTL, and with its session; it is the session's alone.
func TestPasswordHashRaiseIsTheSessionsAndShortLived(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	_, ab := e.weakAdmin()
	before := mustUser(t, e)
	na := rb(32)
	c := e.client()
	if _, out := c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], defaultKDF(), na), false); out["kdf_upgrade"] != true {
		t.Fatalf("sign-in: %v", out)
	}
	// another session of the account, with the same proof, can't finish it
	other := e.login("admin@x.org", ab)
	if code, _ := other.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("another session: %d", code)
	}
	clk.tick(raiseTTL + time.Second)
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("expired: %d", code)
	}
	// signed out: the session is gone (and with it what it was given)
	na = rb(32)
	c = e.client()
	c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], defaultKDF(), na), false)
	csrf := c.csrf
	c.do("POST", "/api/auth/logout", nil, true)
	c.csrf = csrf
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 401 {
		t.Fatalf("after sign-out: %d", code)
	}
	unchanged(t, e, before, "expired or signed out")
}

// With two-step sign-in on, the raise sent with the password step is left open only once the second step is right:
// the password alone (a pending sign-in with no right code) gives nothing to finish.
func TestPasswordHashRaiseWaitsForTheSecondStep(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.weakAdmin()
	secret, _ := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	before := mustUser(t, e)
	nk, na, nw := defaultKDF(), rb(32), rb(wrappedLen)
	c := e.client()
	r := c.post("/api/auth/login", raiseLogin(ab["auth"], nk, na))
	if r.code != 401 || r.body["code"] != twoFactorRequired || r.body["kdf_upgrade"] != nil {
		t.Fatalf("password step: %d %v", r.code, r.body)
	}
	pending := r.body["pending"].(string)
	if r := c.post("/api/auth/login/2fa", map[string]any{"pending": pending, "code": "000000"}); r.code != 401 || r.body["kdf_upgrade"] != nil {
		t.Fatalf("wrong code: %d %v", r.code, r.body)
	}
	unchanged(t, e, before, "a wrong code")
	r = c.post("/api/auth/login/2fa", map[string]any{"pending": pending, "code": codeAt(t, secret, clk.at)})
	if r.code != 200 || r.body["kdf_upgrade"] != true {
		t.Fatalf("second step: %d %v", r.code, r.body)
	}
	if code, out := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": nw}, true); code != 200 {
		t.Fatalf("finish: %d %v", code, out)
	}
	if u := mustUser(t, e); !verifySecret(u.AuthHash, na) || kdfOf(t, u).Ops != 3 || u.RecoveryHash != before.RecoveryHash {
		t.Fatal("not raised after the second step")
	}
	if !e.knows(c, "admin@x.org") {
		t.Fatal("device cookie not bound to the new password hash")
	}
}

// A password change between the sign-in and finishing the raise wins: the raise made for the old password is never
// stored.
func TestPasswordHashRaiseLosesToAPasswordChange(t *testing.T) {
	e := newEnv(t)
	_, ab := e.weakAdmin()
	na := rb(32)
	c := e.client()
	if _, out := c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], defaultKDF(), na), false); out["kdf_upgrade"] != true {
		t.Fatalf("sign-in: %v", out)
	}
	// the raising session itself changes the password (another session's change would sign it out)
	nb := bundle()
	if code, out := c.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
		"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true); code != 200 {
		t.Fatalf("password change: %d %v", code, out)
	}
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("after the change: %d", code)
	}
	if u := mustUser(t, e); !verifySecret(u.AuthHash, nb["auth"].(string)) || u.WrappedMasterPW != nb["wrapped_master_pw"] {
		t.Fatal("the change was undone")
	}
	if raises(e) != 0 {
		t.Fatal("raise stored")
	}
}

// A raise goes only to the default where the account is weaker: a stronger part is kept, nothing beyond is taken.
func TestPasswordHashRaiseGoesExactlyToTheDefault(t *testing.T) {
	e := newEnv(t)
	c := e.client()
	b := with(bundle(), "kdf", with(weakKDF(), "ops", 4), "setup_token", e.knownSetupToken(), "email", "admin@x.org")
	if code, out := c.do("POST", "/api/setup", b, false); code != 201 {
		t.Fatalf("setup: %d %v", code, out)
	}
	for name, want := range map[string]bool{"default": false, "kept ops": true} {
		nk := defaultKDF()
		if want {
			nk = with(nk, "ops", 4)
		}
		_, out := e.client().do("POST", "/api/auth/login", raiseLogin(b["auth"], nk, rb(32)), false)
		if (out["kdf_upgrade"] == true) != want {
			t.Fatalf("%s: %v", name, out)
		}
	}
}

// A raise opened by a sign-in without a second step isn't finished once two-step sign-in was turned on meanwhile.
func TestPasswordHashRaiseStopsWhenTwoStepWasTurnedOn(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	_, ab := e.weakAdmin()
	na := rb(32)
	c := e.client()
	if _, out := c.do("POST", "/api/auth/login", raiseLogin(ab["auth"], defaultKDF(), na), false); out["kdf_upgrade"] != true {
		t.Fatalf("sign-in: %v", out)
	}
	e.enable2FA(c, ab)
	before := mustUser(t, e)
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("finished after two-step was turned on: %d", code)
	}
	unchanged(t, e, before, "two-step turned on")
}

// An account at the default of 2.17 and before (3, 64 MiB) is raised at its next password sign-in to today's (3,
// 128 MiB), and only to exactly that; unknown addresses are answered with today's default, as accounts made now are.
func TestSignInRaisesTheOldDefault(t *testing.T) {
	e := newEnv(t)
	c := e.client()
	b := with(bundle(), "kdf", oldDefaultKDF(), "setup_token", e.knownSetupToken(), "email", "admin@x.org")
	if code, out := c.do("POST", "/api/setup", b, false); code != 201 {
		t.Fatalf("setup: %d %v", code, out)
	}
	if code, out := e.client().do("POST", "/api/auth/login", raiseLogin(b["auth"], oldDefaultKDF(), rb(32)), false); code != 200 || out["kdf_upgrade"] != nil {
		t.Fatalf("raise to the old default: %d %v", code, out)
	}
	nk, na, nw := defaultKDF(), rb(32), rb(wrappedLen)
	c = e.client()
	if code, out := c.do("POST", "/api/auth/login", raiseLogin(b["auth"], nk, na), false); code != 200 || out["kdf_upgrade"] != true {
		t.Fatalf("sign-in: %d %v", code, out)
	}
	if code, out := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": nw}, true); code != 200 {
		t.Fatalf("finish: %d %v", code, out)
	}
	if k := kdfOf(t, mustUser(t, e)); k.Ops != 3 || k.Mem != 128<<20 {
		t.Fatalf("raised to %d, %d", k.Ops, k.Mem)
	}
	_, p := e.client().do("GET", "/api/auth/params?email=nobody@x.org", nil, false)
	if p["ops"].(float64) != 3 || p["mem"].(float64) != 128<<20 {
		t.Fatalf("unknown address: %v", p)
	}
}

// With "SSO counts as the second step", a sign-in of an account with two-step sign-in on gave no step of the
// account's own: it raises no password hash (a raise stores a new proof, which is what a password change needs that
// step for).
func TestSSOSecondStepSignInRaisesNoPasswordHash(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.weakAdmin()
	e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	p := newFakeIdP(t, e.app.now)
	p.claims["email"] = "admin@x.org"
	e.useIdP(p, func(c *ssoConfig) { c.SecondStep = true })
	if err := e.app.ssoLink(ssoUser(e, "admin@x.org").ID, p.issuer, "u-1"); err != nil {
		t.Fatal(err)
	}
	before := mustUser(t, e)
	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, _ := e.ssoClaimWeb(c)
	na := rb(32)
	login := raiseLogin(ab["auth"], defaultKDF(), na)
	login["sso"] = tok
	code, out := c.do("POST", "/api/auth/login", login, false)
	if code != 200 || out["kdf_upgrade"] != nil {
		t.Fatalf("sign-in: %d %v", code, out)
	}
	if code, _ := c.do("POST", "/api/auth/kdf-upgrade", map[string]any{"new_auth": na, "new_wrapped_master_pw": rb(wrappedLen)}, true); code != 409 {
		t.Fatalf("finished a raise: %d", code)
	}
	unchanged(t, e, before, "an SSO sign-in that counted as the second step")
}
