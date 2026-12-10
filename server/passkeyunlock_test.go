package main

import (
	"strings"
	"testing"
	"time"
)

// unlockable adds the passkey's unlock for a signed-in client: the password, then that passkey's answer.
func (e *env) unlockable(c *client, ab map[string]any, k *softKey, id string) map[string]any {
	e.t.Helper()
	code, begin := c.do("POST", "/api/me/passkeys/"+id+"/unlock/begin", map[string]any{"current_auth": ab["auth"]}, true)
	if code != 200 {
		e.t.Fatalf("unlock begin: %d %v", code, begin)
	}
	return begin
}

func wrappedPRF() string { return b64.EncodeToString(append([]byte{1}, randBytes(wrappedPRFLen-1)...)) }

func passkeyIDs(t *testing.T, c *client) []string {
	t.Helper()
	_, l := c.do("GET", "/api/me/passkeys", nil, false)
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

func TestPasskeyUnlocksWithoutThePassword(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, _ := e.adminWithPasskey()
	id := passkeyIDs(t, admin)[0]

	// before: the right passkey, but only a second step; no session, nothing of the keys
	c := e.hostClient()
	r := e.passkeySignIn(c, k)
	if r.code != 403 || r.body["code"] != "passkey_no_unlock" || r.body["wrapped_master_pw"] != nil || len(r.header.Values("Set-Cookie")) != 0 {
		t.Fatalf("second step only: %d %v", r.code, r.body)
	}

	// adding the unlock: the password first, then a challenge only this passkey can answer, with verification and PRF
	if code, _ := admin.do("POST", "/api/me/passkeys/"+id+"/unlock/begin", map[string]any{"current_auth": rb(32)}, true); code != 403 {
		t.Fatalf("wrong password: %d", code)
	}
	begin := e.unlockable(admin, ab, k, id)
	opts := begin["options"].(map[string]any)
	if opts["userVerification"] != "required" || len(opts["allowCredentials"].([]any)) != 1 || begin["salt_v"] != float64(1) {
		t.Fatalf("options: %v", begin)
	}
	prf := opts["extensions"].(map[string]any)["prf"].(map[string]any)["eval"].(map[string]any)["first"]
	if prf != b64u.EncodeToString(prfSalt[:]) {
		t.Fatalf("salt: %v", prf)
	}
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(opts), "wrapped_master_prf": "AAAA"}, true); code != 400 {
		t.Fatalf("a wrap of the wrong form: %d", code)
	}
	w := wrappedPRF()
	begin = e.unlockable(admin, ab, k, id)
	if code, out := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": w}, true); code != 200 {
		t.Fatalf("unlock: %d %v", code, out)
	}
	if _, l := admin.do("GET", "/api/me/passkeys", nil, false); !strings.Contains(mustJSON(l), `"unlock":true`) {
		t.Fatalf("list: %v", l)
	}

	// signing in with it alone: no e-mail, no password, a discoverable challenge
	c = e.hostClient()
	b := c.post("/api/auth/passkey/begin", map[string]any{})
	o := b.body["options"].(map[string]any)
	if _, ok := o["allowCredentials"]; ok || o["userVerification"] != "required" {
		t.Fatalf("discoverable options: %v", o)
	}
	r = c.post("/api/auth/passkey", map[string]any{"token": b.body["token"], "credential": k.get(o)})
	if r.code != 200 || r.body["wrapped_master_prf"] != w || r.body["cred_id"] != b64u.EncodeToString(k.id) || r.body["wrapped_privkey"] == nil || r.body["prf_salt_v"] != float64(1) {
		t.Fatalf("sign-in: %d %v", r.code, r.body)
	}
	if code, _ := c.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatalf("session: %d", code)
	}
	// the challenge was used up
	if r := c.post("/api/auth/passkey", map[string]any{"token": b.body["token"], "credential": k.get(o)}); r.code != 401 || r.body["code"] != "passkey_expired" {
		t.Fatalf("replay: %d %v", r.code, r.body)
	}

	// the admin overview counts it; the activity log has it
	_, users := admin.do("GET", "/api/admin/users", nil, false)
	if !strings.Contains(mustJSON(users), `"passkey_unlock":1`) {
		t.Fatalf("admin: %v", users)
	}
	_, audit := admin.do("GET", "/api/admin/audit", nil, false)
	if !strings.Contains(mustJSON(audit), "let a passkey unlock the library") {
		t.Fatalf("audit: %v", audit)
	}

	// turned off again: a second step only
	if code, _ := admin.do("DELETE", "/api/me/passkeys/"+id+"/unlock", nil, true); code != 200 {
		t.Fatalf("remove unlock: %d", code)
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 403 || r.body["code"] != "passkey_no_unlock" {
		t.Fatalf("after removing: %d %v", r.code, r.body)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM passkeys`).Scan(&n)
	if n != 1 {
		t.Fatal("the passkey itself went")
	}
}

func TestPasskeyUnlockAnswersAreCheckedStrictly(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, _ := e.adminWithPasskey()
	id := passkeyIDs(t, admin)[0]
	begin := e.unlockable(admin, ab, k, id)

	// the answer must not carry the PRF output, and must have user verification
	k.leak = true
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 400 {
		t.Fatalf("PRF output sent: %d", code)
	}
	k.leak = false
	k.noUV = true
	begin = e.unlockable(admin, ab, k, id)
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 403 {
		t.Fatalf("no verification: %d", code)
	}
	k.noUV = false
	// another passkey's answer can't add this one's unlock (nor its own through this one's challenge)
	k2 := newSoftKey(t)
	k2.user = k.user
	begin = e.unlockable(admin, ab, k, id)
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k2.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 403 {
		t.Fatalf("another passkey: %d", code)
	}
	// a challenge is for one passkey id
	begin = e.unlockable(admin, ab, k, id)
	if code, _ := admin.do("PUT", "/api/me/passkeys/other/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 409 {
		t.Fatalf("another id: %d", code)
	}
	begin = e.unlockable(admin, ab, k, id)
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 200 {
		t.Fatalf("unlock: %d", code)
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
	k.count = 0
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 {
		t.Fatalf("counter back: %d %v", r.code, r.body)
	}
	k.count = 100
	// another name (relying party): the challenge was made on this one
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
	// a disabled account doesn't sign in
	e.app.db.Exec(`UPDATE users SET status='disabled'`)
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 {
		t.Fatalf("disabled: %d", r.code)
	}
}

func TestPasskeyUnlockGoesWithItsPasskey(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, codes := e.adminWithPasskey()
	id := passkeyIDs(t, admin)[0]
	turnOn := func(c *client, auth any) {
		t.Helper()
		begin := e.unlockable(c, map[string]any{"auth": auth}, k, id)
		if code, _ := c.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 200 {
			t.Fatalf("unlock: %d", code)
		}
	}
	count := func() (n int) {
		e.app.db.QueryRow(`SELECT COUNT(*) FROM passkey_unlock`).Scan(&n)
		return
	}
	turnOn(admin, ab["auth"])

	// a password change takes the unlock away (whoever turned it on may have had the old password); the passkey stays
	nb := bundle()
	if code, out := admin.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "code": codes[0], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"]}, true); code != 200 {
		t.Fatalf("password change: %d %v", code, out)
	}
	if count() != 0 || len(passkeyIDs(t, admin)) != 1 {
		t.Fatal("the password change kept the unlock, or took the passkey")
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 403 || r.body["code"] != "passkey_no_unlock" {
		t.Fatalf("after the password change: %d %v", r.code, r.body)
	}

	// so does taking the account back with the recovery key
	turnOn(admin, nb["auth"])
	c := e.hostClient()
	_, out := c.do("POST", "/api/auth/recover/start", map[string]string{"email": "admin@x.org", "recovery_auth": ab["recovery_verifier"].(string)}, false)
	rb := bundle()
	fin := map[string]any{"ticket": out["ticket"], "new_auth": rb["auth"], "new_kdf": rb["kdf"], "new_wrapped_master_pw": rb["wrapped_master_pw"],
		"new_wrapped_master_recovery": rb["wrapped_master_recovery"], "new_recovery_verifier": rb["recovery_verifier"]}
	if code, out := c.do("POST", "/api/auth/recover/finish", fin, false); code != 200 {
		t.Fatalf("recover: %d %v", code, out)
	}
	if count() != 0 {
		t.Fatal("the recovery kept the unlock")
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 403 || r.body["code"] != "passkey_no_unlock" {
		t.Fatalf("after the recovery: %d %v", r.code, r.body)
	}
}

func TestPasskeyUnlockIsAnnounced(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, _ := e.adminWithPasskey()
	id := passkeyIDs(t, admin)[0]
	begin := e.unlockable(admin, ab, k, id)
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 200 {
		t.Fatalf("unlock: %d", code)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE kind='passkey_unlock'`).Scan(&n)
	if n != 1 {
		t.Fatalf("passkey_unlock notices: %d", n)
	}
}

func TestPasskeyDeletedTakesItsUnlock(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, codes := e.adminWithPasskey()
	id := passkeyIDs(t, admin)[0]
	begin := e.unlockable(admin, ab, k, id)
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF()}, true); code != 200 {
		t.Fatalf("unlock: %d", code)
	}
	if code, out := admin.do("DELETE", "/api/me/passkeys/"+id, map[string]any{"current_auth": ab["auth"], "code": codes[1]}, true); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM passkey_unlock`).Scan(&n)
	if n != 0 {
		t.Fatal("the wrapped copy stayed")
	}
	if r := e.passkeySignIn(e.hostClient(), k); r.code != 401 {
		t.Fatalf("deleted passkey: %d", r.code)
	}
}

func TestPasswordlessSignInFreesItselfWhenFull(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	for i := 0; i < unlockPending; i++ {
		e.app.waLogin.put(randToken(), &waChallenge{expires: clk.at.Add(waTTL)}, clk.at)
	}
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
	// without the https name there is no relying party
	if r := e.client().post("/api/auth/passkey/begin", map[string]any{}); r.code != 409 {
		t.Fatalf("no name: %d", r.code)
	}
	// a token never handed out
	if r := c.post("/api/auth/passkey", map[string]any{"token": "x", "credential": map[string]any{}}); r.code != 401 || r.body["code"] != "passkey_expired" {
		t.Fatalf("unknown token: %d %v", r.code, r.body)
	}
}

func TestSignedInBrowserUnlocksWithAPasskey(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, _ := e.adminWithPasskey()
	id := passkeyIDs(t, admin)[0]
	if code, out := admin.do("POST", "/api/me/unlock/passkey/begin", map[string]any{}, true); code != 409 || out["code"] != "no_passkey" {
		t.Fatalf("none unlocks yet: %d %v", code, out)
	}
	begin := e.unlockable(admin, ab, k, id)
	w := wrappedPRF()
	if code, _ := admin.do("PUT", "/api/me/passkeys/"+id+"/unlock", map[string]any{"credential": k.get(begin["options"].(map[string]any)), "wrapped_master_prf": w}, true); code != 200 {
		t.Fatalf("unlock: %d", code)
	}
	code, b := admin.do("POST", "/api/me/unlock/passkey/begin", map[string]any{}, true)
	if code != 200 || len(b["options"].(map[string]any)["allowCredentials"].([]any)) != 1 {
		t.Fatalf("begin: %d %v", code, b)
	}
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
