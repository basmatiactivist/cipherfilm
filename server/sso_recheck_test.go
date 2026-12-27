package main

import "testing"

// A result is used only while the settings it was decided under are in force, and a sign-in only while the account is
// still linked to that IdP account: an administrator narrowing the groups, or removing the link, also ends a round
// trip under way.
func TestSSOResultIsCheckedAgainWhenUsed(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	_, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, func(c *ssoConfig) { c.AdminGroups = []string{"photos"} })
	if err := e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1"); err != nil {
		t.Fatal(err)
	}
	login := func(c *client, tok string) (int, map[string]any) {
		return c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false)
	}

	// admin groups changed after the callback: the result (it says "administrator") is not used
	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, kind := e.ssoClaimWeb(c)
	if kind != "signin" {
		t.Fatal(kind)
	}
	e.useIdP(p, func(c *ssoConfig) { c.AdminGroups = []string{"photo-admins"} })
	if code, out := login(c, tok); code != 401 || out["code"] != "sso_expired" {
		t.Fatalf("after the admin groups changed: %d %v", code, out)
	}
	if ssoUser(e, "bob@x.org").Role != "user" {
		t.Fatal("made an administrator by an old result")
	}

	// the link removed after the callback
	c = e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, _ = e.ssoClaimWeb(c)
	e.app.db.Exec(`DELETE FROM sso_links`)
	if code, out := login(c, tok); code != 401 || out["code"] != "sso_expired" {
		t.Fatalf("after the link was removed: %d %v", code, out)
	}

	// linked to another IdP account meanwhile
	e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1")
	c = e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, _ = e.ssoClaimWeb(c)
	e.app.db.Exec(`UPDATE sso_links SET subject='u-9'`)
	if code, out := login(c, tok); code != 401 || out["code"] != "sso_expired" {
		t.Fatalf("after the link changed: %d %v", code, out)
	}

	// unchanged: it signs in
	e.app.db.Exec(`UPDATE sso_links SET subject='u-1'`)
	c = e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, _ = e.ssoClaimWeb(c)
	if code, out := login(c, tok); code != 200 {
		t.Fatalf("unchanged: %d %v", code, out)
	}

	// another account's sign-up result, made while sign-up was on: not used once it is off and on again with other groups
	e.useIdP(p, func(c *ssoConfig) { c.Signup = true })
	p.claims["sub"], p.claims["email"] = "u-7", "carol@x.org"
	c = e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, kind = e.ssoClaimWeb(c)
	if kind != "signup" {
		t.Fatal(kind)
	}
	e.useIdP(p, func(c *ssoConfig) { c.Signup = true; c.AllowedGroups = []string{"others"} })
	if code, out := c.do("POST", "/api/auth/sso/signup", with(bundle(), "token", tok), false); code != 401 || out["code"] != "sso_expired" {
		t.Fatalf("sign-up after the groups changed: %d %v", code, out)
	}
}
