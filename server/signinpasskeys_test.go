package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func wrappedPRF() string { return b64.EncodeToString(append([]byte{1}, randBytes(wrappedPRFLen-1)...)) }

// plainAdmin sets up the first account, without two-step sign-in.
func (e *env) plainAdmin() (*client, map[string]any) {
	e.t.Helper()
	c := e.hostClient()
	b := with(bundle(), "setup_token", e.knownSetupToken(), "email", "admin@x.org")
	if code, out := c.do("POST", "/api/setup", b, false); code != 201 {
		e.t.Fatalf("setup: %d %v", code, out)
	}
	return c, b
}

// signinBegin starts adding a sign-in passkey: the password and, with two-step sign-in on, extra (a code or passkey).
func (e *env) signinBegin(c *client, auth any, extra ...any) map[string]any {
	e.t.Helper()
	code, out := c.do("POST", "/api/me/signin-passkeys/begin", with(map[string]any{"current_auth": auth}, extra...), true)
	if code != 200 {
		e.t.Fatalf("signin begin: %d %v", code, out)
	}
	return out["options"].(map[string]any)
}

// signinCheck makes the passkey and gets the challenge it answers with the PRF salt.
func (e *env) signinCheck(c *client, k *softKey, opts map[string]any) map[string]any {
	e.t.Helper()
	code, out := c.do("POST", "/api/me/signin-passkeys/check", map[string]any{"name": "My phone", "credential": k.create(opts)}, true)
	if code != 200 {
		e.t.Fatalf("signin check: %d %v", code, out)
	}
	return out
}

// addSignin adds k as a sign-in passkey and returns its wrapped copy.
func (e *env) addSignin(c *client, auth any, k *softKey, extra ...any) string {
	e.t.Helper()
	chk := e.signinCheck(c, k, e.signinBegin(c, auth, extra...))
	w := wrappedPRF()
	if code, out := c.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": w}, true); code != 200 {
		e.t.Fatalf("signin add: %d %v", code, out)
	}
	return w
}

func signinIDs(t *testing.T, c *client) []string {
	t.Helper()
	_, l := c.do("GET", "/api/me/signin-passkeys", nil, false)
	var ids []string
	for _, x := range l["passkeys"].([]any) {
		ids = append(ids, x.(map[string]any)["id"].(string))
	}
	return ids
}

func (e *env) passkeySignIn(c *client, k *softKey) rawResp {
	e.t.Helper()
	r := c.post("/api/auth/passkey/begin", map[string]any{})
	if r.code != 200 {
		e.t.Fatalf("begin: %d %v", r.code, r.body)
	}
	return c.post("/api/auth/passkey", map[string]any{"token": r.body["token"], "credential": k.get(r.body["options"].(map[string]any))})
}

func TestSigninPasskeySignsInWithoutThePassword(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	k := newSoftKey(t)

	// the password first; the new passkey must be discoverable, with verification, and PRF is asked for
	if code, _ := admin.do("POST", "/api/me/signin-passkeys/begin", map[string]any{"current_auth": rb(32)}, true); code != 403 {
		t.Fatalf("wrong password: %d", code)
	}
	opts := e.signinBegin(admin, ab["auth"])
	sel := opts["authenticatorSelection"].(map[string]any)
	if sel["residentKey"] != "required" || sel["userVerification"] != "required" {
		t.Fatalf("selection: %v", sel)
	}
	if _, ok := opts["extensions"].(map[string]any)["prf"]; !ok {
		t.Fatalf("no prf: %v", opts["extensions"])
	}
	// made, then a challenge only it can answer, with the salt
	chk := e.signinCheck(admin, k, opts)
	o := chk["options"].(map[string]any)
	if o["userVerification"] != "required" || len(o["allowCredentials"].([]any)) != 1 || chk["salt_v"] != float64(1) || chk["cred_id"] != b64u.EncodeToString(k.id) {
		t.Fatalf("check: %v", chk)
	}
	if prf := o["extensions"].(map[string]any)["prf"].(map[string]any)["eval"].(map[string]any)["first"]; prf != b64u.EncodeToString(prfSalt[:]) {
		t.Fatalf("salt: %v", prf)
	}
	// nothing stored until the copy comes
	if len(signinIDs(t, admin)) != 0 {
		t.Fatal("stored before its copy")
	}
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(o), "wrapped_master_prf": "AAAA"}, true); code != 400 {
		t.Fatalf("a wrap of the wrong form: %d", code)
	}
	e.addSignin(admin, ab["auth"], newSoftKey(t))
	w := e.addSignin(admin, ab["auth"], k)
	if len(signinIDs(t, admin)) != 2 {
		t.Fatal("list")
	}
	// apart from two-step sign-in: no second-step passkey, two-step sign-in still off
	if len(passkeyIDsOf(t, admin)) != 0 {
		t.Fatal("it became a second step")
	}
	if _, me := admin.do("GET", "/api/me", nil, false); me["two_factor"] == true {
		t.Fatal("two-step sign-in turned on")
	}

	// signing in with it alone: no e-mail, no password, a discoverable challenge
	c := e.hostClient()
	b := c.post("/api/auth/passkey/begin", map[string]any{})
	bo := b.body["options"].(map[string]any)
	if _, ok := bo["allowCredentials"]; ok || bo["userVerification"] != "required" {
		t.Fatalf("discoverable options: %v", bo)
	}
	r := c.post("/api/auth/passkey", map[string]any{"token": b.body["token"], "credential": k.get(bo)})
	if r.code != 200 || r.body["wrapped_master_prf"] != w || r.body["cred_id"] != b64u.EncodeToString(k.id) || r.body["wrapped_privkey"] == nil || r.body["prf_salt_v"] != float64(1) {
		t.Fatalf("sign-in: %d %v", r.code, r.body)
	}
	if code, _ := c.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatalf("session: %d", code)
	}
	if r := c.post("/api/auth/passkey", map[string]any{"token": b.body["token"], "credential": k.get(bo)}); r.code != 401 || r.body["code"] != "passkey_expired" {
		t.Fatalf("replay: %d %v", r.code, r.body)
	}

	// the admin overview counts them; the activity log has it; a notice went out
	_, users := admin.do("GET", "/api/admin/users", nil, false)
	if !strings.Contains(mustJSON(users), `"passkey_unlock":2`) {
		t.Fatalf("admin: %v", users)
	}
	_, audit := admin.do("GET", "/api/admin/audit", nil, false)
	if !strings.Contains(mustJSON(audit), "added a sign-in passkey") {
		t.Fatalf("audit: %v", audit)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE kind='passkey_unlock'`).Scan(&n)
	if n != 2 {
		t.Fatalf("notices: %d", n)
	}

	// renamed, then removed: it signs in no more
	var id string
	for _, id = range signinIDs(t, admin) {
		if code, _ := admin.do("PATCH", "/api/me/signin-passkeys/"+id, map[string]any{"name": "Laptop"}, true); code != 200 {
			t.Fatalf("rename: %d", code)
		}
		if code, _ := admin.do("DELETE", "/api/me/signin-passkeys/"+id, nil, true); code != 200 {
			t.Fatalf("remove: %d", code)
		}
	}
	if code, _ := admin.do("DELETE", "/api/me/signin-passkeys/"+id, nil, true); code != 404 {
		t.Fatalf("removed twice: %d", code)
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 {
		t.Fatalf("after removing: %d %v", r.code, r.body)
	}
}

func passkeyIDsOf(t *testing.T, c *client) []string {
	t.Helper()
	_, l := c.do("GET", "/api/me/passkeys", nil, false)
	var ids []string
	for _, x := range l["passkeys"].([]any) {
		ids = append(ids, x.(map[string]any)["id"].(string))
	}
	return ids
}

func TestSigninPasskeyIsApartFromTwoStep(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, codes := e.adminWithPasskey()

	// with two-step sign-in on, adding one needs a second step too: it skips both at sign-in
	if code, out := admin.do("POST", "/api/me/signin-passkeys/begin", map[string]any{"current_auth": ab["auth"]}, true); code != 403 || out["code"] != "wrong_code" {
		t.Fatalf("no second step: %d %v", code, out)
	}
	s := newSoftKey(t)
	e.addSignin(admin, ab["auth"], s, "code", codes[0])
	s2 := newSoftKey(t)
	e.addSignin(admin, ab["auth"], s2, "passkey", e.proofPasskey(admin, k))

	// the second-step passkey doesn't sign in alone; it is told so (no session)
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 403 || r.body["code"] != "passkey_no_unlock" || len(r.header.Values("Set-Cookie")) != 0 {
		t.Fatalf("second step alone: %d %v", r.code, r.body)
	}
	// and a sign-in passkey isn't a second step: after the password it is refused
	c := e.hostClient()
	r := c.post("/api/auth/login", map[string]any{"email": "admin@x.org", "auth": ab["auth"]})
	pending, _ := r.body["pending"].(string)
	if pending == "" {
		t.Fatalf("login: %d %v", r.code, r.body)
	}
	opts := e.passkeyChallenge(c, pending)
	if r := c.post("/api/auth/login/2fa", map[string]any{"pending": pending, "passkey": s.get(opts)}); r.code == 200 {
		t.Fatalf("sign-in passkey as a second step: %d %v", r.code, r.body)
	}
	// removing the second-step passkey leaves the sign-in ones
	if code, out := admin.do("DELETE", "/api/me/passkeys/"+passkeyIDsOf(t, admin)[0], map[string]any{"current_auth": ab["auth"], "code": codes[1]}, true); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	if len(signinIDs(t, admin)) != 2 {
		t.Fatal("the sign-in passkeys went with it")
	}
	if r := e.passkeySignIn(e.hostClient(), s); r.code != 200 {
		t.Fatalf("sign-in after: %d %v", r.code, r.body)
	}
}

func TestSigninPasskeyAnswersAreCheckedStrictly(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	k := newSoftKey(t)

	// the PRF output must never come to the server, at either step
	k.leak = true
	opts := e.signinBegin(admin, ab["auth"])
	cr := k.create(opts)
	cr["clientExtensionResults"] = map[string]any{"prf": map[string]any{"enabled": true, "results": map[string]any{"first": b64u.EncodeToString(randBytes(32))}}}
	if code, _ := admin.do("POST", "/api/me/signin-passkeys/check", map[string]any{"credential": cr}, true); code != 400 {
		t.Fatalf("PRF output at check: %d", code)
	}
	chk := e.signinCheck(admin, k, e.signinBegin(admin, ab["auth"]))
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 400 {
		t.Fatalf("PRF output at add: %d", code)
	}
	k.leak = false
	// no verification at the answer
	chk = e.signinCheck(admin, k, e.signinBegin(admin, ab["auth"]))
	k.noUV = true
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 403 {
		t.Fatalf("no verification: %d", code)
	}
	k.noUV = false
	// another passkey's answer can't stand in for the new one
	k2 := newSoftKey(t)
	chk = e.signinCheck(admin, k, e.signinBegin(admin, ab["auth"]))
	k2.user = k.user
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k2.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 403 {
		t.Fatalf("another passkey: %d", code)
	}
	// the steps in order, once each
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 409 {
		t.Fatalf("answered twice: %d", code)
	}
	opts = e.signinBegin(admin, ab["auth"])
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(map[string]any{"rpId": rpHost, "challenge": opts["challenge"]}), "wrapped_master_prf": wrappedPRF()}, true); code != 409 {
		t.Fatalf("add before check: %d", code)
	}
	// a password changed in between ends it
	chk = e.signinCheck(admin, k, e.signinBegin(admin, ab["auth"]))
	nb := bundle()
	if code, out := admin.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true); code != 200 {
		t.Fatalf("password change: %d %v", code, out)
	}
	if code, _ := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 409 {
		t.Fatalf("after a password change: %d", code)
	}
	e.addSignin(admin, nb["auth"], k)
	// the same passkey twice
	opts = e.signinBegin(admin, nb["auth"])
	if code, _ := admin.do("POST", "/api/me/signin-passkeys/check", map[string]any{"credential": k.create(opts)}, true); code != 409 {
		t.Fatalf("added twice: %d", code)
	}

	// sign-in: no verification, PRF output sent along, an unknown passkey, an old counter: all refused
	for name, setup := range map[string]func(){
		"no verification": func() { k.noUV = true },
		"PRF output sent": func() { k.leak = true },
	} {
		setup()
		if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 || r.body["code"] != "wrong_passkey" || len(r.header.Values("Set-Cookie")) != 0 {
			t.Fatalf("%s: %d %v", name, r.code, r.body)
		}
		k.noUV, k.leak = false, false
	}
	if r := e.passkeySignIn(e.hostClient(), k2); r.code != 401 {
		t.Fatalf("unknown passkey: %d %v", r.code, r.body)
	}
	saved := k.count
	k.count = 0
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 {
		t.Fatalf("counter back: %d %v", r.code, r.body)
	}
	k.count = saved + 100
	c := e.hostClient()
	b := c.post("/api/auth/passkey/begin", map[string]any{})
	k.origin = "https://evil.test"
	if r := c.post("/api/auth/passkey", map[string]any{"token": b.body["token"], "credential": k.get(b.body["options"].(map[string]any))}); r.code != 401 {
		t.Fatalf("other origin: %d", r.code)
	}
	k.origin = "https://" + rpHost
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 200 {
		t.Fatalf("right: %d %v", r.code, r.body)
	}
	e.app.db.Exec(`UPDATE users SET status='disabled'`)
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 {
		t.Fatalf("disabled: %d", r.code)
	}
}

// Begun without two-step sign-in, it can't be finished once two-step sign-in was turned on meanwhile.
func TestSigninPasskeyBegunBeforeTwoStepEndsWithIt(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	k := newSoftKey(t)
	chk := e.signinCheck(admin, k, e.signinBegin(admin, ab["auth"]))
	e.addPasskey(admin, ab, newSoftKey(t)) // two-step sign-in on now
	if code, out := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 409 || out["code"] != "passkey_expired" {
		t.Fatalf("finished past two-step sign-in: %d %v", code, out)
	}
	if len(signinIDs(t, admin)) != 0 {
		t.Fatal("stored")
	}
}

// Begun with a second step, it can't be finished once that second step is gone, also when two-step sign-in is on again
// with another one (turned off and set up anew, or reset by the console in a process of its own).
func TestSigninPasskeyEndsWithTheSecondStepItWasCheckedWith(t *testing.T) {
	for name, meanwhile := range map[string]func(e *env, admin *client, ab map[string]any, secret string, clk *clock){
		"turned off and on again here": func(e *env, admin *client, ab map[string]any, secret string, clk *clock) {
			if code, out := admin.do("POST", "/api/me/2fa/disable", map[string]any{"current_auth": ab["auth"], "code": codeAt(e.t, secret, clk.at)}, true); code != 200 {
				e.t.Fatalf("disable: %d %v", code, out)
			}
			clk.tick(30 * time.Second)
			e.enable2FA(admin, ab)
		},
		"replaced by another process": func(e *env, admin *client, ab map[string]any, secret string, clk *clock) {
			e.app.db.Exec(`UPDATE users SET totp_secret='another'`)
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			clk := e.pinClock()
			admin, ab := e.plainAdmin()
			secret, _ := e.enable2FA(admin, ab)
			clk.tick(30 * time.Second)
			k := newSoftKey(t)
			chk := e.signinCheck(admin, k, e.signinBegin(admin, ab["auth"], "code", codeAt(t, secret, clk.at)))
			clk.tick(30 * time.Second)
			meanwhile(e, admin, ab, secret, clk)
			if code, out := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": k.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 409 || out["code"] != "passkey_expired" {
				t.Fatalf("finished past the second step it was checked with: %d %v", code, out)
			}
			if len(signinIDs(t, admin)) != 0 {
				t.Fatal("stored")
			}
		})
	}
	// with the second step it was checked with still there, it is stored
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.plainAdmin()
	secret, _ := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	e.addSignin(admin, ab["auth"], newSoftKey(t), "code", codeAt(t, secret, clk.at))
}

// The owner's choice: a password change or a recovery keeps the sign-in passkeys (the master key stays the same).
func TestSigninPasskeysStayAfterPasswordChangeAndRecovery(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	k := newSoftKey(t)
	w := e.addSignin(admin, ab["auth"], k)
	nb := bundle()
	if code, out := admin.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true); code != 200 {
		t.Fatalf("password change: %d %v", code, out)
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 200 || r.body["wrapped_master_prf"] != w {
		t.Fatalf("after the password change: %d %v", r.code, r.body)
	}
	c := e.hostClient()
	_, out := c.do("POST", "/api/auth/recover/start", map[string]string{"email": "admin@x.org", "recovery_auth": ab["recovery_verifier"].(string)}, false)
	rb := bundle()
	fin := map[string]any{"ticket": out["ticket"], "new_auth": rb["auth"], "new_kdf": rb["kdf"], "new_wrapped_master_pw": rb["wrapped_master_pw"],
		"new_wrapped_master_recovery": rb["wrapped_master_recovery"], "new_recovery_verifier": rb["recovery_verifier"]}
	if code, out := c.do("POST", "/api/auth/recover/finish", fin, false); code != 200 {
		t.Fatalf("recover: %d %v", code, out)
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 200 {
		t.Fatalf("after the recovery: %d %v", r.code, r.body)
	}
}

// 2.12.0's unlocks (a second-step passkey with a copy) become sign-in passkeys and keep working.
func TestUnlocksOf2120BecomeSigninPasskeys(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, _, k, _ := e.adminWithPasskey()
	id := passkeyIDsOf(t, admin)[0]
	w := wrappedPRF()
	for _, q := range []string{
		`CREATE TABLE passkey_unlock (passkey_id TEXT PRIMARY KEY REFERENCES passkeys(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, salt_v INTEGER NOT NULL, wrapped TEXT NOT NULL, created_at INTEGER NOT NULL)`,
		`INSERT INTO passkey_unlock SELECT id,user_id,1,'` + w + `',5 FROM passkeys`,
	} {
		if _, err := e.app.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrateSigninPasskeys(e.app.db); err != nil {
		t.Fatal(err)
	}
	if err := migrateSigninPasskeys(e.app.db); err != nil { // once moved, nothing more
		t.Fatal(err)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name='passkey_unlock'`).Scan(&n)
	if n != 0 || len(signinIDs(t, admin)) != 1 || passkeyIDsOf(t, admin)[0] != id {
		t.Fatalf("moved: table %d, sign-in %v", n, signinIDs(t, admin))
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 200 || r.body["wrapped_master_prf"] != w {
		t.Fatalf("sign-in: %d %v", r.code, r.body)
	}
}

func TestOldUnlockRoutesSayUpdate(t *testing.T) {
	e := newEnv(t)
	admin, ab, _, _ := e.adminWithPasskey()
	id := passkeyIDsOf(t, admin)[0]
	if code, out := admin.do("POST", "/api/me/passkeys/"+id+"/unlock/begin", map[string]any{"current_auth": ab["auth"]}, true); code != 410 || out["code"] != "update_app" {
		t.Fatalf("old route: %d %v", code, out)
	}
}

func TestPasswordlessSignInFreesItselfWhenFull(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	// full, every source (this one too) holding one: no source holds more than this one, so nothing is taken
	for i := 0; i < unlockPending-1; i++ {
		e.app.waLogin.put(randToken(), &waChallenge{source: itoa(int64(i)), expires: clk.at.Add(waTTL)}, clk.at)
	}
	e.app.waLogin.put(randToken(), &waChallenge{source: "127.0.0.1", expires: clk.at.Add(waTTL)}, clk.at)
	if r := e.hostClient().post("/api/auth/passkey/begin", map[string]any{}); r.code != 503 {
		t.Fatalf("full: %d", r.code)
	}
	clk.tick(waTTL + time.Second)
	if r := e.hostClient().post("/api/auth/passkey/begin", map[string]any{}); r.code != 200 {
		t.Fatalf("once the open ones expired: %d %v", r.code, r.body)
	}
}

func TestPasskeySignInTellsNothingAboutAccounts(t *testing.T) {
	e := newEnv(t)
	c := e.hostClient()
	r := c.post("/api/auth/passkey/begin", map[string]any{})
	if r.code != 200 || r.body["token"] == "" {
		t.Fatalf("begin: %d %v", r.code, r.body)
	}
	if strings.Contains(mustJSON(r.body), "@") {
		t.Fatalf("names an account: %v", r.body)
	}
	if r := e.client().post("/api/auth/passkey/begin", map[string]any{}); r.code != 409 {
		t.Fatalf("no name: %d", r.code)
	}
	if r := c.post("/api/auth/passkey", map[string]any{"token": "x", "credential": map[string]any{}}); r.code != 401 || r.body["code"] != "passkey_expired" {
		t.Fatalf("unknown token: %d %v", r.code, r.body)
	}
}

func TestSignedInBrowserUnlocksWithASigninPasskey(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k2fa, _ := e.adminWithPasskey()
	if code, out := admin.do("POST", "/api/me/unlock/passkey/begin", map[string]any{}, true); code != 409 || out["code"] != "no_passkey" {
		t.Fatalf("none unlocks yet: %d %v", code, out)
	}
	k := newSoftKey(t)
	w := e.addSignin(admin, ab["auth"], k, "passkey", e.proofPasskey(admin, k2fa))
	code, b := admin.do("POST", "/api/me/unlock/passkey/begin", map[string]any{}, true)
	if code != 200 || len(b["options"].(map[string]any)["allowCredentials"].([]any)) != 1 {
		t.Fatalf("begin: %d %v", code, b)
	}
	// the second-step passkey can't answer it
	k2fa.user = k.user
	if code, _ := admin.do("POST", "/api/me/unlock/passkey", map[string]any{"credential": k2fa.get(b["options"].(map[string]any))}, true); code != 403 {
		t.Fatalf("second-step passkey: %d", code)
	}
	_, b = admin.do("POST", "/api/me/unlock/passkey/begin", map[string]any{}, true)
	k.noUV = true
	if code, _ := admin.do("POST", "/api/me/unlock/passkey", map[string]any{"credential": k.get(b["options"].(map[string]any))}, true); code != 403 {
		t.Fatalf("no verification: %d", code)
	}
	k.noUV = false
	_, b = admin.do("POST", "/api/me/unlock/passkey/begin", map[string]any{}, true)
	code, out := admin.do("POST", "/api/me/unlock/passkey", map[string]any{"credential": k.get(b["options"].(map[string]any))}, true)
	if code != 200 || out["wrapped_master_prf"] != w || out["cred_id"] != b64u.EncodeToString(k.id) {
		t.Fatalf("reopen: %d %v", code, out)
	}
	if code, _ := admin.do("POST", "/api/me/unlock/passkey", map[string]any{"credential": k.get(b["options"].(map[string]any))}, true); code != 409 {
		t.Fatalf("answered twice: %d", code)
	}
}

// Removing a sign-in passkey ends the sessions it started (signed out on purpose: they delete what they keep), not the
// others, and not the session that removes it.
func TestRemovingASigninPasskeyEndsItsSessions(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	k, mine := newSoftKey(t), newSoftKey(t)
	e.addSignin(admin, ab["auth"], k)
	e.addSignin(admin, ab["auth"], mine)
	intruder := e.hostClient()
	if r := e.passkeySignIn(intruder, k); r.code != 200 {
		t.Fatalf("passkey sign-in: %d %v", r.code, r.body)
	}
	self := e.hostClient()
	if r := e.passkeySignIn(self, mine); r.code != 200 {
		t.Fatalf("passkey sign-in: %d %v", r.code, r.body)
	}
	pw := e.login("admin@x.org", ab)
	keyOf := func(c *client) (id string) {
		e.app.db.QueryRow(`SELECT signin_key FROM sessions WHERE id_hash=?`, sessionHashOf(t, c)).Scan(&id)
		return
	}
	ids := []string{keyOf(intruder), keyOf(self)}
	if ids[0] == "" || ids[1] == "" || ids[0] == ids[1] {
		t.Fatalf("sessions not linked to their passkeys: %v", ids)
	}
	if code, out := admin.do("DELETE", "/api/me/signin-passkeys/"+ids[0], nil, true); code != 200 {
		t.Fatalf("remove: %d %v", code, out)
	}
	if code, _ := intruder.do("GET", "/api/me", nil, false); code != 401 {
		t.Fatalf("the session the passkey started stays: %d", code)
	}
	if r := intruder.post("/api/auth/logout", nil); r.code != 401 || r.header.Get("X-CF-Session") != "revoked" {
		t.Fatal("not told it was signed out on purpose")
	}
	for _, c := range []*client{admin, pw, self} {
		if code, _ := c.do("GET", "/api/me", nil, false); code != 200 {
			t.Fatalf("another session ended: %d", code)
		}
	}
	// removing the passkey a session was started with, from that session, keeps it
	if code, out := self.do("DELETE", "/api/me/signin-passkeys/"+ids[1], nil, true); code != 200 {
		t.Fatalf("remove own: %d %v", code, out)
	}
	if code, _ := self.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatalf("the removing session ended: %d", code)
	}
}

// One source holds at most unlockPerSource open passwordless sign-ins (a newer one replaces its oldest), so a few
// sources can't fill the server's store.
func TestPasswordlessChallengesAreCappedPerSource(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	c := e.hostClient()
	var first string
	for i := 0; i < 3*unlockPerSource; i++ {
		r := c.post("/api/auth/passkey/begin", map[string]any{})
		if r.code != 200 {
			t.Fatalf("begin %d: %d %v", i, r.code, r.body)
		}
		if i == 0 {
			first = r.body["token"].(string)
		}
		clk.tick(time.Millisecond)
	}
	if n := e.app.waLogin.live(clk.at); n != unlockPerSource {
		t.Fatalf("%d open from one source", n)
	}
	if r := c.post("/api/auth/passkey", map[string]any{"token": first, "credential": map[string]any{}}); r.code != 401 || r.body["code"] != "passkey_expired" {
		t.Fatalf("the oldest wasn't replaced: %d %v", r.code, r.body)
	}
	// over the server's cap, a source at its own cap still replaces its oldest: the store doesn't grow
	for i := 0; i < unlockPending; i++ {
		e.app.waLogin.put(randToken(), &waChallenge{source: itoa(int64(i)), expires: clk.at.Add(waTTL)}, clk.at)
	}
	n := e.app.waLogin.live(clk.at)
	if r := c.post("/api/auth/passkey/begin", map[string]any{}); r.code != 200 {
		t.Fatalf("replacing its own oldest over the server's cap: %d", r.code)
	}
	if e.app.waLogin.live(clk.at) != n {
		t.Fatal("the store grew")
	}
}

// A full store of open passwordless sign-ins, filled from many sources, never shuts a new source out: the new one
// takes the place of the oldest of the source that holds the most. Only when no source holds more than the new one's
// is it refused.
func TestPasswordlessChallengesDegradeGracefullyWhenFull(t *testing.T) {
	now := time.Now()
	st := newChallengeStore()
	put := func(src string) bool {
		return st.putFrom(randToken(), &waChallenge{source: src, expires: now.Add(waTTL)}, now, unlockPending, unlockPerSource)
	}
	for i := 0; i < unlockPending/unlockPerSource; i++ { // about 100 sources fill it, each at its own cap
		for j := 0; j < unlockPerSource; j++ {
			if !put(fmt.Sprintf("attacker%d", i)) {
				t.Fatal("filling")
			}
		}
	}
	if !put("person") {
		t.Fatal("a new source was shut out of a full store")
	}
	if n := st.live(now); n != unlockPending {
		t.Fatalf("%d open, want %d", n, unlockPending)
	}
	counts := map[string]int{}
	for _, x := range st.m {
		counts[x.source]++
	}
	if counts["person"] != 1 || counts["attacker0"] != unlockPerSource-1 {
		t.Fatalf("taken from the wrong source: %v", counts["attacker0"])
	}
	// renewing from the many sources doesn't push the new source's one out: it holds the fewest
	for i := 0; i < 10*unlockPending; i++ {
		put(fmt.Sprintf("attacker%d", i%(unlockPending/unlockPerSource)))
	}
	counts = map[string]int{}
	for _, x := range st.m {
		counts[x.source]++
	}
	if counts["person"] != 1 {
		t.Fatal("the attacker's renewals pushed the person's sign-in out")
	}
}

// An IPv6 source counts by its /48 for the open passwordless sign-ins, IPv4 by its address.
func TestChallengeSourceWidensIPv6(t *testing.T) {
	a := challengeSource(limiterIP("2001:db8:1:1::1"))
	b := challengeSource(limiterIP("2001:db8:1:ffff::1"))
	c := challengeSource(limiterIP("2001:db8:2::1"))
	if a != b || a == c || challengeSource("192.0.2.1") != "192.0.2.1" {
		t.Fatalf("%s %s %s", a, b, c)
	}
}

// Wrong answers to a sign-in with a passkey alone, from clients sharing one source address with the person (one proxy
// in front), never turn the person's right answer away: a passkey's signature can't be guessed. The wrong ones are
// still counted and, past the limit, told so.
func TestWrongPasskeyAnswersDontBlockARightOneFromTheSameSource(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	k := newSoftKey(t)
	e.addSignin(admin, ab["auth"], k)
	stranger := e.hostClient()
	bogus := newSoftKey(t)
	bogus.user = k.user // names the account, with a credential it doesn't have
	codes := map[int]int{}
	for i := 0; i < 40; i++ {
		r := stranger.post("/api/auth/passkey/begin", map[string]any{})
		if r.code != 200 {
			t.Fatalf("begin %d: %d", i, r.code)
		}
		var cred any = map[string]any{"id": "x"} // malformed
		if i%2 == 0 {
			cred = bogus.get(r.body["options"].(map[string]any))
		}
		codes[stranger.post("/api/auth/passkey", map[string]any{"token": r.body["token"], "credential": cred}).code]++
	}
	if codes[401] != 30 || codes[429] != 10 {
		t.Fatalf("wrong answers: %v", codes)
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 200 {
		t.Fatalf("the right passkey from the same source: %d %v", r.code, r.body)
	}
}
