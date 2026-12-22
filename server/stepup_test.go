package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"
)

// With two-step sign-in on, changing the password, making a new recovery key and deleting the account take the second
// step too, as turning two-step sign-in off does: a session and the password alone can't do them. An app that sends
// none is told so plainly (second_step_required); a wrong code is refused and counted.
func TestCredentialChangesNeedTheSecondStep(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	secret, codes := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	u, _ := e.app.userByEmail("admin@x.org")
	nb := bundle()
	pw := func(extra ...any) (int, map[string]any) {
		return admin.do("POST", "/api/auth/password", with(map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
			"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, extra...), true)
	}
	rk := func(extra ...any) (int, map[string]any) {
		return admin.do("POST", "/api/auth/recovery-key", with(map[string]any{"current_auth": ab["auth"],
			"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": rb(32)}, extra...), true)
	}
	del := func(c *client, auth any, extra ...any) (int, map[string]any) {
		return c.do("DELETE", "/api/me", with(map[string]any{"current_auth": auth}, extra...), true)
	}
	for name, call := range map[string]func(...any) (int, map[string]any){"password": pw, "recovery key": rk} {
		if code, out := call(); code != 403 || out["code"] != stepUpRequired || out["error"] == "" {
			t.Fatalf("%s without a second step: %d %v", name, code, out)
		}
		if code, out := call("code", "000000"); code != 403 || out["code"] != "wrong_code" {
			t.Fatalf("%s with a wrong code: %d %v", name, code, out)
		}
	}
	cur, _ := e.app.userByID(u.ID)
	if cur.AuthHash != u.AuthHash || cur.RecoveryHash != u.RecoveryHash {
		t.Fatal("changed without the second step")
	}
	// with it: an authenticator code, a recovery code
	if code, out := rk("code", codeAt(t, secret, clk.at)); code != 200 {
		t.Fatalf("recovery key with a code: %d %v", code, out)
	}
	if code, out := pw("code", codes[0]); code != 200 {
		t.Fatalf("password with a recovery code: %d %v", code, out)
	}

	// deleting an account with two-step sign-in
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	bobSecret, _ := e.enable2FA(bob, bb)
	clk.tick(30 * time.Second)
	if code, out := del(bob, bb["auth"]); code != 403 || out["code"] != stepUpRequired {
		t.Fatalf("delete without a second step: %d %v", code, out)
	}
	if code, out := del(bob, bb["auth"], "code", "000000"); code != 403 || out["code"] != "wrong_code" {
		t.Fatalf("delete with a wrong code: %d %v", code, out)
	}
	if code, out := del(bob, bb["auth"], "code", codeAt(t, bobSecret, clk.at)); code != 200 {
		t.Fatalf("delete with a code: %d %v", code, out)
	}
	if _, err := e.app.userByEmail("bob@x.org"); err == nil {
		t.Fatal("still there")
	}
}

// A passkey answers the second step of these changes as it does for turning two-step sign-in off.
func TestCredentialChangesTakeAPasskey(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, _ := e.adminWithPasskey()
	nb := bundle()
	if code, out := admin.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
		"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true); code != 403 || out["code"] != stepUpRequired {
		t.Fatalf("without: %d %v", code, out)
	}
	if code, out := admin.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
		"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"], "passkey": e.proofPasskey(admin, k)}, true); code != 200 {
		t.Fatalf("with a passkey: %d %v", code, out)
	}
}

// Without two-step sign-in nothing changes: the password alone, as before.
func TestCredentialChangesWithoutTwoStepNeedOnlyThePassword(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	if code, out := admin.do("POST", "/api/auth/recovery-key", map[string]any{"current_auth": ab["auth"],
		"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": rb(32)}, true); code != 200 {
		t.Fatalf("recovery key: %d %v", code, out)
	}
}

// The step-up codes are counted per session: another session of the account that has the password and fills its own
// buckets with wrong codes doesn't keep the person's session from changing the password.
func TestStepUpCodesAreCountedPerSession(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	secret, _ := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	other := e.client()
	p := e.passwordStep(other, "admin@x.org", ab)
	if r := other.post("/api/auth/login/2fa", map[string]any{"pending": p, "code": codeAt(t, secret, clk.at)}); r.code != 200 {
		t.Fatalf("second session: %d %v", r.code, r.body)
	}
	clk.tick(30 * time.Second)
	for i := 0; i < totpAcctMax; i++ {
		if code, _ := other.do("POST", "/api/me/2fa/disable", map[string]any{"current_auth": ab["auth"], "code": "000000"}, true); code != 403 {
			t.Fatalf("wrong code %d: %d", i, code)
		}
	}
	if code, _ := other.do("POST", "/api/me/2fa/disable", map[string]any{"current_auth": ab["auth"], "code": codeAt(t, secret, clk.at)}, true); code != 429 {
		t.Fatalf("that session over its limit: %d", code)
	}
	nb := bundle()
	if code, out := admin.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"],
		"new_wrapped_master_pw": nb["wrapped_master_pw"], "code": codeAt(t, secret, clk.at)}, true); code != 200 {
		t.Fatalf("the person's own session: %d %v", code, out)
	}
}

// Finishing an authenticator setup asks no password, so wrong codes there are counted for that session only: a
// session without the password can't use up the person's step-up codes while their setup is open.
func TestAuthenticatorEnableIsCountedPerSession(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab, k, _ := e.adminWithPasskey()
	other := e.hostClient()
	p := e.passwordStep(other, "admin@x.org", ab)
	if r := other.post("/api/auth/login/2fa", map[string]any{"pending": p, "passkey": k.get(e.passkeyChallenge(other, p))}); r.code != 200 {
		t.Fatalf("second session: %d %v", r.code, r.body)
	}
	code, setup := admin.do("POST", "/api/me/2fa/setup", map[string]any{"current_auth": ab["auth"], "passkey": e.proofPasskey(admin, k)}, true)
	if code != 200 {
		t.Fatalf("setup: %d %v", code, setup)
	}
	for i := 0; i < totpAcctMax; i++ {
		if code, _ := other.do("POST", "/api/me/2fa/enable", map[string]any{"code": "000000"}, true); code != 403 {
			t.Fatalf("wrong code %d: %d", i, code)
		}
	}
	if code, _ := other.do("POST", "/api/me/2fa/enable", map[string]any{"code": "000000"}, true); code != 429 {
		t.Fatalf("that session over its limit: %d", code)
	}
	if code, out := admin.do("POST", "/api/me/2fa/enable", map[string]any{"code": codeAt(t, setup["secret"].(string), clk.at)}, true); code != 200 {
		t.Fatalf("the person's own session: %d %v", code, out)
	}
}

// sessionHashOf is the server's key of a client's session (the hash of its cookie).
func sessionHashOf(t *testing.T, c *client) string {
	t.Helper()
	u := mustURL(c.e.srv.URL)
	if c.host != "" {
		u = mustURL("https://" + c.host)
	}
	for _, x := range c.c.Jar.Cookies(u) {
		if x.Name == cookieName {
			return sha256hex(x.Value)
		}
	}
	t.Fatal("no session cookie")
	return ""
}

// Besides each session's own buckets, the account has a daily ceiling of step-up codes across its sessions
// (stepDayMax): sessions from before two-step sign-in was turned on can't each guess a day's worth.
func TestStepUpCodesHaveAnAccountCeiling(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	old := e.login("admin@x.org", ab) // signed in before two-step sign-in was on
	secret, _ := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	u, _ := e.app.userByEmail("admin@x.org")
	if code, _ := old.do("POST", "/api/me/2fa/disable", map[string]any{"current_auth": ab["auth"], "code": "000000"}, true); code != 403 {
		t.Fatalf("wrong code: %d", code)
	}
	if e.app.stepDay.m["stepup|"+u.ID] == nil || e.app.stepDay.m["stepup|"+u.ID].count != 1 {
		t.Fatal("a session's wrong code isn't counted for the account")
	}
	for i := 1; i < stepDayMax; i++ {
		e.app.stepDay.take("stepup|" + u.ID)
	}
	nb := bundle()
	pw := map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"],
		"code": codeAt(t, secret, clk.at)}
	if code, _ := admin.do("POST", "/api/auth/password", pw, true); code != 429 {
		t.Fatalf("over the account's ceiling: %d", code)
	}
	e.app.stepDay.clear("stepup|" + u.ID)
	if code, out := admin.do("POST", "/api/auth/password", pw, true); code != 200 {
		t.Fatalf("below it: %d %v", code, out)
	}
}

// sendDuring sends a JSON body straight into the handler chain and runs hook while the body is being read, after the
// session was checked; it returns the status and the answer.
func (c *client) sendDuring(method, path string, body any, hook func()) (int, map[string]any) {
	b, _ := json.Marshal(body)
	req := httptest.NewRequest(method, path, &hookReader{bytes.NewReader(b), hook})
	req.ContentLength = int64(len(b))
	req.Host = "example.org"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-CSRF-Token", c.csrf)
	req.Header.Set("Cookie", c.cookieHeader())
	rec := httptest.NewRecorder()
	c.e.app.handler().ServeHTTP(rec, req)
	var out map[string]any
	json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

// Two-step sign-in turned on while a password change, a new recovery key or the account's deletion is on its way (its
// body still being read): the change, let in without a second step, isn't stored, and the app is asked for one.
func TestCredentialChangesDontSkipTwoStepTurnedOnMeanwhile(t *testing.T) {
	for _, on := range []string{`UPDATE users SET totp_secret='on now'`,
		`INSERT INTO passkeys(id,user_id,cred_id,rp_id,cred,name,created_at,last_used_at) SELECT 'p'||id,id,'c'||id,'x.test','','k',0,0 FROM users`} {
		e := newEnv(t)
		owner, _ := e.setupAdmin("admin@x.org")
		admin, ab := e.acceptInvite(e.invite(owner, "bob@x.org")) // not the only administrator, so it may delete itself
		before, _ := e.app.userByEmail("bob@x.org")
		nb := bundle()
		turnOn := func() {
			if _, err := e.app.db.Exec(on); err != nil {
				t.Fatal(err)
			}
		}
		undo := func() {
			e.app.db.Exec(`UPDATE users SET totp_secret=''`)
			e.app.db.Exec(`DELETE FROM passkeys`)
		}
		for name, call := range map[string]func() (int, map[string]any){
			"password": func() (int, map[string]any) {
				return admin.sendDuring("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"],
					"new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, turnOn)
			},
			"recovery key": func() (int, map[string]any) {
				return admin.sendDuring("POST", "/api/auth/recovery-key", map[string]any{"current_auth": ab["auth"],
					"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": rb(32)}, turnOn)
			},
			"delete": func() (int, map[string]any) {
				return admin.sendDuring("DELETE", "/api/me", map[string]any{"current_auth": ab["auth"]}, turnOn)
			},
		} {
			if code, out := call(); code != 403 || out["code"] != stepUpRequired {
				t.Fatalf("%s: %d %v", name, code, out)
			}
			undo()
			cur, err := e.app.userByID(before.ID)
			if err != nil || cur.AuthHash != before.AuthHash || cur.RecoveryHash != before.RecoveryHash {
				t.Fatalf("%s: stored without the second step", name)
			}
		}
		// still off: as before, the password alone
		if code, out := admin.sendDuring("POST", "/api/auth/recovery-key", map[string]any{"current_auth": ab["auth"],
			"wrapped_master_recovery": rb(wrappedLen), "recovery_verifier": rb(32)}, nil); code != 200 {
			t.Fatalf("with two-step sign-in off: %d %v", code, out)
		}
	}
}
