package main

import "testing"

// One passkey for both uses (Account › Passkeys on the web): stored in both lists, with the same credential id, each
// use added with the proof it needs and removed on its own.

// credIDs lists the credential ids of one of the account's passkey lists.
func credIDs(t *testing.T, c *client, path string) map[string]string {
	t.Helper()
	code, l := c.do("GET", path, nil, false)
	if code != 200 {
		t.Fatalf("list %s: %d %v", path, code, l)
	}
	out := map[string]string{}
	for _, x := range l["passkeys"].([]any) {
		m := x.(map[string]any)
		cid, _ := m["cred_id"].(string)
		if cid == "" {
			t.Fatalf("%s: no cred_id in %v", path, m)
		}
		out[cid] = m["id"].(string)
	}
	return out
}

// secondStepLogin signs in with the password and k as the second step.
func (e *env) secondStepLogin(b map[string]any, email string, k *softKey) rawResp {
	e.t.Helper()
	c := e.hostClient()
	r := c.post("/api/auth/login", map[string]any{"email": email, "auth": b["auth"]})
	pending, _ := r.body["pending"].(string)
	if pending == "" {
		e.t.Fatalf("login: %d %v", r.code, r.body)
	}
	return c.post("/api/auth/login/2fa", map[string]any{"pending": pending, "passkey": k.get(e.passkeyChallenge(c, pending))})
}

func TestNewPasskeyForBothUses(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	admin.host = rpHost
	s := newSoftKey(t)
	chk := e.signinCheck(admin, s, e.signinBegin(admin, ab["auth"]))
	code, out := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": s.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF(), "second_step": true}, true)
	if code != 200 || out["second_step"] == nil || out["passkey"] == nil {
		t.Fatalf("add for both: %d %v", code, out)
	}
	// the account's first second step: two-step sign-in is on, with recovery codes shown once
	if codes, _ := out["recovery_codes"].([]any); len(codes) != 10 {
		t.Fatalf("recovery codes: %v", out["recovery_codes"])
	}
	if !e.auditHas("turned on two-step sign-in", "admin@x.org") || !e.auditHas("added a sign-in passkey", "admin@x.org") {
		t.Fatal("not in the log")
	}
	in, step := credIDs(t, admin, "/api/me/signin-passkeys"), credIDs(t, admin, "/api/me/passkeys")
	if len(in) != 1 || len(step) != 1 {
		t.Fatalf("lists: %v %v", in, step)
	}
	var cid string
	for k := range in {
		cid = k
	}
	if _, ok := step[cid]; !ok {
		t.Fatalf("not the same passkey in both lists: %v %v", in, step)
	}
	// it signs in alone, and it is the second step after the password
	if r := e.passkeySignIn(e.hostClient(), s); r.code != 200 {
		t.Fatalf("sign in alone: %d %v", r.code, r.body)
	}
	if r := e.secondStepLogin(ab, "admin@x.org", s); r.code != 200 {
		t.Fatalf("as the second step: %d %v", r.code, r.body)
	}
	// its second-step use goes on its own (with the password and a second step, this passkey too): two-step sign-in is
	// off again, and it still signs in alone
	if code, out := admin.do("DELETE", "/api/me/passkeys/"+step[cid], map[string]any{"current_auth": ab["auth"], "passkey": e.proofPasskey(admin, s)}, true); code != 200 {
		t.Fatalf("remove the second step: %d %v", code, out)
	}
	if _, st := admin.do("GET", "/api/me/2fa", nil, false); st["enabled"] != false {
		t.Fatalf("two-step sign-in still on: %v", st)
	}
	if r := e.passkeySignIn(e.hostClient(), s); r.code != 200 {
		t.Fatalf("sign in alone after: %d %v", r.code, r.body)
	}
}

func TestNewPasskeyForBothUsesNeedsRoomForBoth(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, codes := e.adminWithPasskey()
	for i := 1; i < passkeyMax; i++ {
		e.addPasskey(admin, ab, newSoftKey(t), "passkey", e.proofPasskey(admin, k))
	}
	s := newSoftKey(t)
	chk := e.signinCheck(admin, s, e.signinBegin(admin, ab["auth"], "code", codes[0]))
	if code, out := admin.do("PUT", "/api/me/signin-passkeys", map[string]any{"credential": s.get(chk["options"].(map[string]any)), "wrapped_master_prf": wrappedPRF(), "second_step": true}, true); code != 409 {
		t.Fatalf("no room for the second step: %d %v", code, out)
	}
	// nothing was stored: not even the sign-in use
	if len(signinIDs(t, admin)) != 0 {
		t.Fatal("the sign-in passkey was stored without its second step")
	}
}

func TestSigninPasskeyAlsoAsSecondStep(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab, k, codes := e.adminWithPasskey()
	s := newSoftKey(t)
	e.addSignin(admin, ab["auth"], s, "code", codes[0])
	id := signinIDs(t, admin)[0]
	path := "/api/me/signin-passkeys/" + id + "/second-step"

	// a sign-in passkey isn't a second step until it is added as one
	if r := e.secondStepLogin(ab, "admin@x.org", s); r.code == 200 {
		t.Fatalf("a second step before it was added: %d %v", r.code, r.body)
	}
	// it needs the password and, with two-step sign-in on, a second step
	if code, out := admin.do("POST", path, map[string]any{"current_auth": "wrong"}, true); code == 200 {
		t.Fatalf("wrong password: %d %v", code, out)
	}
	if code, out := admin.do("POST", path, map[string]any{"current_auth": ab["auth"]}, true); code != 403 || out["code"] != "wrong_code" {
		t.Fatalf("no second step: %d %v", code, out)
	}
	code, out := admin.do("POST", path, map[string]any{"current_auth": ab["auth"], "passkey": e.proofPasskey(admin, k)}, true)
	if code != 200 || out["passkey"] == nil || out["recovery_codes"] != nil {
		t.Fatalf("also as a second step: %d %v", code, out)
	}
	if !e.auditHas("added a passkey", "admin@x.org") {
		t.Fatal("not in the log")
	}
	in, step := credIDs(t, admin, "/api/me/signin-passkeys"), credIDs(t, admin, "/api/me/passkeys")
	for cid := range in {
		if _, ok := step[cid]; !ok {
			t.Fatalf("not in the two-step list: %v %v", in, step)
		}
	}
	if r := e.secondStepLogin(ab, "admin@x.org", s); r.code != 200 {
		t.Fatalf("as the second step: %d %v", r.code, r.body)
	}
	// once is enough
	if code, out := admin.do("POST", path, map[string]any{"current_auth": ab["auth"], "code": codes[1]}, true); code != 409 || out["code"] != "passkey_already_step" {
		t.Fatalf("twice: %d %v", code, out)
	}
	// its sign-in use goes on its own; the second step stays
	if code, out := admin.do("DELETE", "/api/me/signin-passkeys/"+id, map[string]any{}, true); code != 200 {
		t.Fatalf("remove the sign-in use: %d %v", code, out)
	}
	if r := e.passkeySignIn(e.hostClient(), s); r.code == 200 {
		t.Fatalf("still signs in alone: %d %v", r.code, r.body)
	}
	if r := e.secondStepLogin(ab, "admin@x.org", s); r.code != 200 {
		t.Fatalf("the second step went with it: %d %v", r.code, r.body)
	}
	// a sign-in passkey no longer there: not found
	if code, _ := admin.do("POST", path, map[string]any{"current_auth": ab["auth"], "code": codes[2]}, true); code != 404 {
		t.Fatalf("removed one: %d", code)
	}
}

func TestSigninPasskeyAsSecondStepWithoutTwoStep(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	admin.host = rpHost
	s := newSoftKey(t)
	e.addSignin(admin, ab["auth"], s)
	// two-step sign-in off: the password is the proof, and this turns it on, with recovery codes
	code, out := admin.do("POST", "/api/me/signin-passkeys/"+signinIDs(t, admin)[0]+"/second-step", map[string]any{"current_auth": ab["auth"]}, true)
	if code != 200 {
		t.Fatalf("also as a second step: %d %v", code, out)
	}
	if codes, _ := out["recovery_codes"].([]any); len(codes) != 10 {
		t.Fatalf("recovery codes: %v", out)
	}
	if _, st := admin.do("GET", "/api/me/2fa", nil, false); st["enabled"] != true {
		t.Fatalf("two-step sign-in off: %v", st)
	}
}

func TestSigninPasskeyAsSecondStepOnlyForOwnPasskeys(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	admin, ab := e.plainAdmin()
	admin.host = rpHost
	s := newSoftKey(t)
	e.addSignin(admin, ab["auth"], s)
	id := signinIDs(t, admin)[0]
	// another account, with its own password, can't make the admin's sign-in passkey its second step
	_, ob := e.acceptInvite(e.invite(admin, "other@x.org"))
	other := e.hostClient()
	if code, out := other.do("POST", "/api/auth/login", map[string]any{"email": "other@x.org", "auth": ob["auth"]}, false); code != 200 {
		t.Fatalf("login: %d %v", code, out)
	}
	if code, out := other.do("POST", "/api/me/signin-passkeys/"+id+"/second-step", map[string]any{"current_auth": ob["auth"]}, true); code != 404 {
		t.Fatalf("someone else's passkey: %d %v", code, out)
	}
	if ids := credIDs(t, other, "/api/me/passkeys"); len(ids) != 0 {
		t.Fatalf("it became the other account's: %v", ids)
	}
	if _, st := other.do("GET", "/api/me/2fa", nil, false); st["enabled"] != false {
		t.Fatalf("the other account's two-step sign-in changed: %v", st)
	}
	// and the lists show only the account's own
	if ids := credIDs(t, other, "/api/me/signin-passkeys"); len(ids) != 0 {
		t.Fatalf("the other account sees the admin's: %v", ids)
	}
	// not without a signed-in session either
	if r := e.hostClient().post("/api/me/signin-passkeys/"+id+"/second-step", map[string]any{"current_auth": ab["auth"]}); r.code != 401 {
		t.Fatalf("no session: %d %v", r.code, r.body)
	}
}
