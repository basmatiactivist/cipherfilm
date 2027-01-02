package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- a fake OpenID Connect provider: discovery, keys, token endpoint, user info ----

type idpCode struct{ nonce, challenge, redirect string }

type fakeIdP struct {
	t        *testing.T
	srv      *httptest.Server
	issuer   string // what its tokens and discovery say it is (srv.URL unless a test changes it)
	tokIss   string // what its tokens say, when not issuer
	key      *rsa.PrivateKey
	kid      string
	signKey  *rsa.PrivateKey // signs the tokens: key, unless a test signs with one not in the JWKS
	signKid  string
	clientID string
	secret   string
	now      func() time.Time
	mu       sync.Mutex
	codes    map[string]idpCode
	claims   map[string]any // what the next token says besides iss, aud, exp, iat, nonce
	tamper   func(map[string]any)
	userinfo map[string]any // nil: no user info endpoint answers
	jwksHits int
	badPKCE  int // token requests whose verifier didn't fit
}

func newFakeIdP(t *testing.T, now func() time.Time) *fakeIdP {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	p := &fakeIdP{t: t, key: k, kid: "k1", signKey: k, signKid: "k1", clientID: "cipherfilm", secret: "s3cret-value",
		now: now, codes: map[string]idpCode{},
		claims: map[string]any{"sub": "u-1", "email": "bob@x.org", "email_verified": true, "groups": []any{"photos"}}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		doc := map[string]any{"issuer": p.issuer, "authorization_endpoint": p.srv.URL + "/authorize",
			"token_endpoint": p.srv.URL + "/token", "jwks_uri": p.srv.URL + "/jwks",
			"id_token_signing_alg_values_supported": []string{"RS256"}, "code_challenge_methods_supported": []string{"S256"}}
		if p.userinfo != nil {
			doc["userinfo_endpoint"] = p.srv.URL + "/userinfo"
		}
		json.NewEncoder(w).Encode(doc)
	})
	mux.HandleFunc("GET /jwks", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		p.jwksHits++
		k, kid := p.key, p.kid
		p.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"keys": []any{map[string]any{"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
			"n": b64.EncodeToString(k.N.Bytes()), "e": b64.EncodeToString(big.NewInt(int64(k.E)).Bytes())}}})
	})
	mux.HandleFunc("POST /token", p.token)
	mux.HandleFunc("GET /userinfo", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer at-1" {
			w.WriteHeader(401)
			return
		}
		json.NewEncoder(w).Encode(p.userinfo)
	})
	p.srv = httptest.NewServer(mux)
	p.issuer = p.srv.URL
	t.Cleanup(p.srv.Close)
	return p
}

func (p *fakeIdP) sign(claims map[string]any) string {
	h, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": p.signKid})
	c, _ := json.Marshal(claims)
	in := b64.EncodeToString(h) + "." + b64.EncodeToString(c)
	d := sha256.Sum256([]byte(in))
	sig, err := rsa.SignPKCS1v15(rand.Reader, p.signKey, crypto.SHA256, d[:])
	if err != nil {
		p.t.Fatal(err)
	}
	return in + "." + b64.EncodeToString(sig)
}

func (p *fakeIdP) token(w http.ResponseWriter, r *http.Request) {
	r.ParseForm()
	id, sec, ok := r.BasicAuth()
	if !ok {
		id, sec = r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	}
	if u, err := url.QueryUnescape(id); err == nil {
		id = u
	}
	if u, err := url.QueryUnescape(sec); err == nil {
		sec = u
	}
	p.mu.Lock()
	c, found := p.codes[r.PostForm.Get("code")]
	delete(p.codes, r.PostForm.Get("code"))
	p.mu.Unlock()
	bad := func() { w.WriteHeader(400); w.Write([]byte(`{"error":"invalid_grant"}`)) }
	if id != p.clientID || sec != p.secret || r.PostForm.Get("grant_type") != "authorization_code" || !found ||
		r.PostForm.Get("redirect_uri") != c.redirect {
		bad()
		return
	}
	if s256(r.PostForm.Get("code_verifier")) != c.challenge {
		p.mu.Lock()
		p.badPKCE++
		p.mu.Unlock()
		bad()
		return
	}
	now := p.now()
	iss := p.issuer
	if p.tokIss != "" {
		iss = p.tokIss
	}
	cl := map[string]any{"iss": iss, "aud": p.clientID, "exp": now.Add(5 * time.Minute).Unix(), "iat": now.Unix(), "nonce": c.nonce}
	for k, v := range p.claims {
		cl[k] = v
	}
	if p.tamper != nil {
		p.tamper(cl)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"access_token": "at-1", "token_type": "Bearer", "expires_in": 300, "id_token": p.sign(cl)})
}

// authorize plays the IdP's sign-in page: checks the request the server sent the browser with, and makes a code.
func (p *fakeIdP) authorize(loc string) (code, state, redirect string) {
	p.t.Helper()
	u, err := url.Parse(loc)
	if err != nil || !strings.HasPrefix(loc, p.srv.URL+"/authorize?") {
		p.t.Fatalf("not sent to the IdP: %q", loc)
	}
	q := u.Query()
	if q.Get("response_type") != "code" || q.Get("client_id") != p.clientID || q.Get("code_challenge_method") != "S256" ||
		len(q.Get("code_challenge")) != 43 || q.Get("state") == "" || q.Get("nonce") == "" || !strings.Contains(q.Get("scope"), "openid") {
		p.t.Fatalf("authorization request: %v", q)
	}
	code = randToken()
	p.mu.Lock()
	p.codes[code] = idpCode{nonce: q.Get("nonce"), challenge: q.Get("code_challenge"), redirect: q.Get("redirect_uri")}
	p.mu.Unlock()
	return code, q.Get("state"), q.Get("redirect_uri")
}

// ---- helpers ----

// useIdP turns SSO on with this IdP (as Admin would store it), http allowed for the test's loopback IdP.
func (e *env) useIdP(p *fakeIdP, edit func(*ssoConfig)) {
	e.t.Helper()
	e.app.ssoEnv.allowHTTP = true
	c := ssoDefaults()
	c.Enabled, c.Issuer, c.ClientID, c.AllowedGroups = true, p.issuer, p.clientID, []string{"photos"}
	if edit != nil {
		edit(&c)
	}
	b, _ := json.Marshal(c)
	e.app.db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, settingSSO, string(b))
	e.app.db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, settingSSOSecret, e.app.sealSSOSecret(p.secret))
	e.app.ssoForget()
}

// get sends a GET without following redirects; returns the status and Location.
func (c *client) get(path string) (int, string) {
	c.e.t.Helper()
	hc := *c.c
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	u := path
	if strings.HasPrefix(path, "/") {
		u = c.e.srv.URL + path
	}
	req, _ := http.NewRequest("GET", u, nil)
	if c.host != "" {
		req.Host = c.host
	}
	resp, err := hc.Do(req)
	if err != nil {
		c.e.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode, resp.Header.Get("Location")
}

// ssoRound runs a round trip in client c's browser: start, the IdP's page, the callback. Returns where the callback
// sent the browser.
func (e *env) ssoRound(c *client, p *fakeIdP, start string) string {
	e.t.Helper()
	code, loc := c.get(start)
	if code != 303 {
		e.t.Fatalf("start: %d %q", code, loc)
	}
	if strings.HasPrefix(loc, "/sso#") {
		return loc // ended at once
	}
	ac, state, _ := p.authorize(loc)
	code, loc = c.get("/api/auth/sso/callback?code=" + url.QueryEscape(ac) + "&state=" + url.QueryEscape(state))
	if code != 303 {
		e.t.Fatalf("callback: %d %q", code, loc)
	}
	return loc
}

// ssoClaim exchanges a web round trip's result (in c's cookie) for its token.
func (e *env) ssoClaimWeb(c *client) (string, string) {
	e.t.Helper()
	code, out := c.do("POST", "/api/auth/sso/claim", map[string]any{}, false)
	if code != 200 {
		e.t.Fatalf("claim: %d %v", code, out)
	}
	return out["token"].(string), out["kind"].(string)
}

func (e *env) auditHas(action, target string) bool {
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action=? AND (?='' OR target=? OR actor=?)`, action, target, target, target).Scan(&n)
	return n > 0
}

func linkedTo(e *env, email string) (iss, sub string) {
	e.app.db.QueryRow(`SELECT l.issuer,l.subject FROM sso_links l JOIN users u ON u.id=l.user_id WHERE u.email=?`, email).Scan(&iss, &sub)
	return
}

// ---- the tests ----

func TestSSOSignInLinksByPasswordThenSignsIn(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	_, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)

	if code, out := e.client().do("GET", "/api/auth/sso", nil, false); code != 200 || out["enabled"] != true || out["display_name"] != "single sign-on" {
		t.Fatalf("info: %d %v", code, out)
	}
	// first time: an account with this verified e-mail, not linked: the password must say yes
	c := e.client()
	if loc := e.ssoRound(c, p, "/api/auth/sso/start"); loc != "/sso#done" {
		t.Fatalf("callback: %q", loc)
	}
	if p.badPKCE != 0 {
		t.Fatal("the server's verifier didn't fit its challenge")
	}
	tok, kind := e.ssoClaimWeb(c)
	if kind != "link" {
		t.Fatalf("kind %q", kind)
	}
	// the cookie is single use
	if code, _ := c.do("POST", "/api/auth/sso/claim", map[string]any{}, false); code != 401 {
		t.Fatalf("second claim: %d", code)
	}
	if iss, _ := linkedTo(e, "bob@x.org"); iss != "" {
		t.Fatal("linked before the password")
	}
	// a wrong password: no session, the token stays for the right one
	if code, _ := c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": rb(32), "sso": tok}, false); code != 401 {
		t.Fatalf("wrong password: %d", code)
	}
	code, out := c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false)
	if code != 200 || out["wrapped_master_pw"] != bob["wrapped_master_pw"] {
		t.Fatalf("login: %d %v", code, out)
	}
	if iss, sub := linkedTo(e, "bob@x.org"); iss != p.issuer || sub != "u-1" {
		t.Fatalf("link: %q %q", iss, sub)
	}
	if !e.auditHas("linked single sign-on", "bob@x.org") || !e.auditHas("signed in with single sign-on", "bob@x.org") {
		t.Fatal("not in the activity log")
	}
	// the token was used up
	if code, out := c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false); code != 401 || out["code"] != "sso_expired" {
		t.Fatalf("token again: %d %v", code, out)
	}
	// next time: signed in through the link, still with the password
	c2 := e.client()
	if loc := e.ssoRound(c2, p, "/api/auth/sso/start"); loc != "/sso#done" {
		t.Fatalf("callback: %q", loc)
	}
	tok, kind = e.ssoClaimWeb(c2)
	if kind != "signin" {
		t.Fatalf("kind %q", kind)
	}
	if code, out := c2.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false); code != 200 {
		t.Fatalf("login: %d %v", code, out)
	}
	if code, out := c2.do("GET", "/api/me/sso", nil, false); code != 200 || out["linked"] != true || out["can_unlink"] != true {
		t.Fatalf("me: %d %v", code, out)
	}
}

func TestSSORefusesBadAnswers(t *testing.T) {
	cases := []struct {
		name string
		set  func(*fakeIdP)
		want string
	}{
		{"wrong nonce", func(p *fakeIdP) { p.tamper = func(c map[string]any) { c["nonce"] = "other" } }, ssoErrFailed},
		{"no nonce", func(p *fakeIdP) { p.tamper = func(c map[string]any) { delete(c, "nonce") } }, ssoErrFailed},
		{"wrong audience", func(p *fakeIdP) { p.tamper = func(c map[string]any) { c["aud"] = "another-client" } }, ssoErrFailed},
		{"wrong issuer", func(p *fakeIdP) { p.tokIss = "https://evil.example" }, ssoErrFailed},
		{"expired", func(p *fakeIdP) {
			p.tamper = func(c map[string]any) { c["exp"] = p.now().Add(-time.Minute).Unix() }
		}, ssoErrFailed},
		{"issued long ago", func(p *fakeIdP) {
			p.tamper = func(c map[string]any) { c["iat"] = p.now().Add(-time.Hour).Unix() }
		}, ssoErrFailed},
		{"issued in the future", func(p *fakeIdP) {
			p.tamper = func(c map[string]any) { c["iat"] = p.now().Add(time.Hour).Unix() }
		}, ssoErrFailed},
		{"azp of another client", func(p *fakeIdP) { p.tamper = func(c map[string]any) { c["azp"] = "another-client" } }, ssoErrFailed},
		{"two audiences without azp", func(p *fakeIdP) {
			p.tamper = func(c map[string]any) { c["aud"] = []string{p.clientID, "another"} }
		}, ssoErrFailed},
		{"signed by an unknown key", func(p *fakeIdP) {
			k, _ := rsa.GenerateKey(rand.Reader, 2048)
			p.signKey, p.signKid = k, "k1"
		}, ssoErrFailed},
		{"wrong client secret", func(p *fakeIdP) { p.secret = "changed" }, ssoErrFailed},
		{"unverified e-mail", func(p *fakeIdP) { p.claims["email_verified"] = false }, ssoErrUnverified},
		{"not in the group", func(p *fakeIdP) { p.claims["groups"] = []any{"others"} }, ssoErrNotAllowed},
		{"no groups at all", func(p *fakeIdP) { delete(p.claims, "groups") }, ssoErrNotAllowed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			admin, _ := e.setupAdmin("admin@x.org")
			e.acceptInvite(e.invite(admin, "bob@x.org"))
			p := newFakeIdP(t, e.app.now)
			e.useIdP(p, nil)
			e.app.db.Exec(`UPDATE settings SET value=? WHERE key=?`, e.app.sealSSOSecret("s3cret-value"), settingSSOSecret)
			tc.set(p)
			if got := e.ssoRound(e.client(), p, "/api/auth/sso/start"); got != "/sso#error="+tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if iss, _ := linkedTo(e, "bob@x.org"); iss != "" {
				t.Fatal("linked")
			}
		})
	}
}

func TestSSOStateIsBoundToTheBrowserAndSingleUse(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)

	c := e.client()
	_, loc := c.get("/api/auth/sso/start")
	ac, state, _ := p.authorize(loc)
	cb := "/api/auth/sso/callback?code=" + url.QueryEscape(ac) + "&state=" + url.QueryEscape(state)
	// another browser (no cookie of this round trip) gets nothing, and the round trip is used up
	if _, got := e.client().get(cb); got != "/sso#error="+ssoErrExpired {
		t.Fatalf("other browser: %q", got)
	}
	if _, got := c.get(cb); got != "/sso#error="+ssoErrExpired {
		t.Fatalf("after the other browser: %q", got)
	}
	// an unknown state
	if _, got := c.get("/api/auth/sso/callback?code=x&state=nothing"); got != "/sso#error="+ssoErrExpired {
		t.Fatalf("unknown state: %q", got)
	}
	// a round trip expires
	clk := e.pinClock()
	_, loc = c.get("/api/auth/sso/start")
	ac, state, _ = p.authorize(loc)
	clk.tick(ssoFlowTTL + time.Second)
	if _, got := c.get("/api/auth/sso/callback?code=" + url.QueryEscape(ac) + "&state=" + url.QueryEscape(state)); got != "/sso#error="+ssoErrExpired {
		t.Fatalf("expired: %q", got)
	}
	// the IdP said no
	_, loc = c.get("/api/auth/sso/start")
	_, state, _ = p.authorize(loc)
	if _, got := c.get("/api/auth/sso/callback?error=access_denied&state=" + url.QueryEscape(state)); got != "/sso#error="+ssoErrCancelled {
		t.Fatalf("denied: %q", got)
	}
	// a different host than the round trip started on (redirect URI must be exact)
	_, loc = c.get("/api/auth/sso/start")
	ac, state, _ = p.authorize(loc)
	c.host = "other.example"
	if _, got := c.get("/api/auth/sso/callback?code=" + url.QueryEscape(ac) + "&state=" + url.QueryEscape(state)); got != "/sso#error="+ssoErrExpired {
		t.Fatalf("other host: %q", got)
	}
}

func TestSSOGroupsAreCheckedAtEverySignIn(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bobC, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, func(c *ssoConfig) { c.Mode = ssoModeRequired })
	if err := e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1"); err != nil {
		t.Fatal(err)
	}
	if code, _ := bobC.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("bob's session")
	}
	p.claims["groups"] = []any{"former"}
	if got := e.ssoRound(e.client(), p, "/api/auth/sso/start"); got != "/sso#error="+ssoErrNotAllowed {
		t.Fatalf("got %q", got)
	}
	if !e.auditHas("single sign-on refused (groups)", "bob@x.org") {
		t.Fatal("refusal not logged")
	}
	// required mode: the IdP decides, so bob's devices were signed out (as if from another device)
	if code, _ := bobC.do("GET", "/api/me", nil, false); code != 401 {
		t.Fatalf("bob's session after the refusal: %d", code)
	}
	// and the password alone doesn't get past it
	if code, out := e.client().do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"]}, false); code != 403 || out["code"] != "sso_required" {
		t.Fatalf("password: %d %v", code, out)
	}
}

func ssoUser(e *env, email string) *user {
	u, err := e.app.userByEmail(email)
	if err != nil {
		e.t.Fatal(err)
	}
	return u
}

// A refused IdP account that is linked to no account is never logged under the e-mail the IdP sends: that e-mail may
// be unverified or another account's, and entries under it would trim that account's own sign-in entries.
func TestSSORefusalOfAnUnlinkedAccountIsNotLoggedUnderItsEmail(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	e.app.audit("bob@x.org", "made a new recovery key", "bob@x.org", "")
	var before int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE actor='bob@x.org'`).Scan(&before)
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	p.claims["sub"], p.claims["email"], p.claims["groups"] = "outsider", "bob@x.org", []any{"others"}
	for _, verified := range []bool{false, true} {
		p.claims["email_verified"] = verified
		for i := 0; i < 3; i++ {
			if got := e.ssoRound(e.client(), p, "/api/auth/sso/start"); got != "/sso#error="+ssoErrNotAllowed {
				t.Fatalf("got %q", got)
			}
		}
		var n int
		e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE actor='bob@x.org'`).Scan(&n)
		if n != before {
			t.Fatalf("bob's entries (verified %v): %d, want only his own %d", verified, n, before)
		}
		e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='single sign-on refused (groups)' AND target='bob@x.org'`).Scan(&n)
		if (n > 0) != verified {
			t.Fatalf("the e-mail logged with the refusal (verified %v): %d", verified, n)
		}
	}
}

func TestSSORequiredModeAndBreakGlass(t *testing.T) {
	e := newEnv(t)
	admin, adminB := e.setupAdmin("admin@x.org")
	bobC, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	_, carol := e.acceptInvite(e.invite(admin, "carol@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, func(c *ssoConfig) { c.Mode = ssoModeRequired })
	e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1")

	// a wrong password says nothing about the link
	if code, out := e.client().do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": rb(32)}, false); code != 401 || out["code"] == "sso_required" {
		t.Fatalf("wrong password: %d %v", code, out)
	}
	if code, out := e.client().do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"]}, false); code != 403 || out["code"] != "sso_required" {
		t.Fatalf("linked: %d %v", code, out)
	}
	// an account without a link signs in with its password (the way back in when the IdP is gone)
	e.login("carol@x.org", carol)
	e.login("admin@x.org", adminB)
	// bob can't unlink himself while SSO is required
	if code, out := bobC.do("POST", "/api/me/sso/unlink", map[string]any{"current_auth": bob["auth"]}, true); code != 403 || out["code"] != "sso_required" {
		t.Fatalf("self unlink: %d %v", code, out)
	}
	// SSO sign-in (with the password) works
	c := e.client()
	if loc := e.ssoRound(c, p, "/api/auth/sso/start"); loc != "/sso#done" {
		t.Fatal(loc)
	}
	tok, _ := e.ssoClaimWeb(c)
	if code, _ := c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false); code != 200 {
		t.Fatal("sso sign-in")
	}
	// the server console removes the link: the password signs in again
	if out, err := e.cli("sso-unlink", "bob@x.org"); err != nil || !strings.Contains(out, "password") {
		t.Fatalf("cli: %v %q", err, out)
	}
	e.login("bob@x.org", bob)
	if _, err := e.cli("sso-unlink", "bob@x.org"); err == nil {
		t.Fatal("unlinked twice")
	}
	// an administrator can remove a link too
	e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1")
	if code, _ := bobC.do("DELETE", "/api/admin/users/"+ssoUser(e, "bob@x.org").ID+"/sso", nil, true); code != 404 {
		t.Fatal("a regular account removed a link")
	}
	if code, _ := admin.do("DELETE", "/api/admin/users/"+ssoUser(e, "bob@x.org").ID+"/sso", nil, true); code != 200 {
		t.Fatal("admin unlink")
	}
	if !e.auditHas("single sign-on link removed", "bob@x.org") {
		t.Fatal("not logged")
	}
	e.login("bob@x.org", bob)
	// the console turns SSO off
	e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1")
	if _, err := e.cli("sso-off"); err != nil {
		t.Fatal(err)
	}
	e.login("bob@x.org", bob)
}

func TestSSORequiredOnlyForLinksToTheIdPInForce(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, func(c *ssoConfig) { c.Mode = ssoModeRequired })
	bobU := ssoUser(e, "bob@x.org")
	e.app.ssoLink(bobU.ID, p.issuer, "u-1")
	if !e.app.ssoRequired(bobU) || e.app.ssoRequired(ssoUser(e, "admin@x.org")) {
		t.Fatal("ssoRequired")
	}
	// a link to an IdP configured before doesn't bind
	e.app.db.Exec(`UPDATE sso_links SET issuer='https://old.example' WHERE user_id=?`, bobU.ID)
	if e.app.ssoRequired(bobU) {
		t.Fatal("a stale link binds")
	}
}

func TestSSOLinkByEmailNeedsTheSecondStep(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bobC, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	clk := e.pinClock()
	secret, _ := e.enable2FA(bobC, bob)
	clk.tick(30 * time.Second) // the code that turned it on can't be used again
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, func(c *ssoConfig) { c.SecondStep = true })

	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, kind := e.ssoClaimWeb(c)
	if kind != "link" {
		t.Fatal(kind)
	}
	// linking by e-mail: the account's own second step, even with SSO counting as one
	r := c.post("/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok})
	if r.code != 401 || r.body["code"] != twoFactorRequired {
		t.Fatalf("link: %d %v", r.code, r.body)
	}
	if iss, _ := linkedTo(e, "bob@x.org"); iss != "" {
		t.Fatal("linked before the second step")
	}
	r2 := c.post("/api/auth/login/2fa", map[string]any{"pending": r.body["pending"], "code": codeAt(t, secret, e.app.now())})
	if r2.code != 200 {
		t.Fatalf("2fa: %d %v", r2.code, r2.body)
	}
	if iss, _ := linkedTo(e, "bob@x.org"); iss != p.issuer {
		t.Fatal("not linked after the second step")
	}
	// once linked: SSO counts as the second step (the option), so the password alone finishes
	c2 := e.client()
	e.ssoRound(c2, p, "/api/auth/sso/start")
	tok, _ = e.ssoClaimWeb(c2)
	if r := c2.post("/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}); r.code != 200 {
		t.Fatalf("second step skipped: %d %v", r.code, r.body)
	}
	// without the option, the second step is still asked for after SSO
	e.useIdP(p, nil)
	c3 := e.client()
	e.ssoRound(c3, p, "/api/auth/sso/start")
	tok, _ = e.ssoClaimWeb(c3)
	if r := c3.post("/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}); r.code != 401 || r.body["code"] != twoFactorRequired {
		t.Fatalf("default: %d %v", r.code, r.body)
	}
}

func TestSSOTokenIsBoundToItsAccount(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	_, carol := e.acceptInvite(e.invite(admin, "carol@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, _ := e.ssoClaimWeb(c) // for bob
	// carol's right password with bob's token: no session, and no link of bob's IdP account to carol
	if code, out := c.do("POST", "/api/auth/login", map[string]any{"email": "carol@x.org", "auth": carol["auth"], "sso": tok}, false); code != 401 || out["code"] != "sso_expired" {
		t.Fatalf("cross-account: %d %v", code, out)
	}
	if iss, _ := linkedTo(e, "carol@x.org"); iss != "" {
		t.Fatal("linked to carol")
	}
}

func TestSSOIssuerSubjectCollision(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bobC, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	e.acceptInvite(e.invite(admin, "carol@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	// u-1 is carol's
	e.app.ssoLink(ssoUser(e, "carol@x.org").ID, p.issuer, "u-1")
	if err := e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-1"); err == nil {
		t.Fatal("one IdP account linked to two accounts")
	}
	// bob links from Account: the IdP account is carol's
	code, out := bobC.do("POST", "/api/me/sso/link", map[string]any{"current_auth": bob["auth"]}, true)
	if code != 200 {
		t.Fatalf("link start: %d %v", code, out)
	}
	if got := e.ssoRound(bobC, p, out["url"].(string)); got != "/sso#error="+ssoErrElsewhere {
		t.Fatalf("got %q", got)
	}
	// an IdP account with bob's e-mail but another subject: signs in as carol? Never: by (issuer, subject) only
	p.claims["sub"] = "u-1"
	p.claims["email"] = "bob@x.org"
	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, kind := e.ssoClaimWeb(c)
	if code, out := c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false); kind != "signin" || code != 401 {
		t.Fatalf("subject of carol's, e-mail of bob's: %s %d %v", kind, code, out)
	}
}

func TestSSOLinkFromAccount(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bobC, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	carolC, _ := e.acceptInvite(e.invite(admin, "carol@x.org"))
	p := newFakeIdP(t, e.app.now)
	p.claims["email"] = "bob.private@y.org" // the IdP may know another address
	e.useIdP(p, nil)
	if code, _ := bobC.do("POST", "/api/me/sso/link", map[string]any{"current_auth": rb(32)}, true); code != 403 {
		t.Fatal("link without the password")
	}
	code, out := bobC.do("POST", "/api/me/sso/link", map[string]any{"current_auth": bob["auth"]}, true)
	if code != 200 {
		t.Fatalf("%d %v", code, out)
	}
	link := out["url"].(string)
	// another account's session can't use bob's intent
	if got := e.ssoRound(carolC, p, link); got != "/sso#error="+ssoErrExpired {
		t.Fatalf("carol with bob's intent: %q", got)
	}
	code, out = bobC.do("POST", "/api/me/sso/link", map[string]any{"current_auth": bob["auth"]}, true)
	if got := e.ssoRound(bobC, p, out["url"].(string)); got != "/sso#linked" {
		t.Fatalf("got %q", got)
	}
	if iss, sub := linkedTo(e, "bob@x.org"); iss != p.issuer || sub != "u-1" {
		t.Fatal("not linked")
	}
	// and unlinks (optional mode), with the password
	if code, _ := bobC.do("POST", "/api/me/sso/unlink", map[string]any{"current_auth": rb(32)}, true); code != 403 {
		t.Fatal("unlink without the password")
	}
	if code, _ := bobC.do("POST", "/api/me/sso/unlink", map[string]any{"current_auth": bob["auth"]}, true); code != 200 {
		t.Fatal("unlink")
	}
	if iss, _ := linkedTo(e, "bob@x.org"); iss != "" || !e.auditHas("unlinked single sign-on", "bob@x.org") {
		t.Fatal("still linked")
	}
}

func TestSSOSignup(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	p := newFakeIdP(t, e.app.now)
	p.claims["email"] = "dora@x.org"
	e.useIdP(p, nil)
	// sign-up off: no account
	if got := e.ssoRound(e.client(), p, "/api/auth/sso/start"); got != "/sso#error="+ssoErrNoAccount {
		t.Fatalf("got %q", got)
	}
	e.useIdP(p, func(c *ssoConfig) { c.Signup = true; c.AdminGroups = []string{"photo-admins"} })
	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, kind := e.ssoClaimWeb(c)
	if kind != "signup" {
		t.Fatal(kind)
	}
	if code, _ := c.do("POST", "/api/auth/sso/signup", with(bundle(), "token", "wrong"), false); code != 401 {
		t.Fatal("wrong token")
	}
	b := bundle()
	code, out := c.do("POST", "/api/auth/sso/signup", with(b, "token", tok), false)
	if code != 201 || out["user"].(map[string]any)["email"] != "dora@x.org" || out["user"].(map[string]any)["role"] != "user" {
		t.Fatalf("signup: %d %v", code, out)
	}
	var quota int64
	e.app.db.QueryRow(`SELECT quota_bytes FROM users WHERE email='dora@x.org'`).Scan(&quota)
	if quota != e.app.defaultQuota() {
		t.Fatalf("quota %d", quota)
	}
	if iss, sub := linkedTo(e, "dora@x.org"); iss != p.issuer || sub != "u-1" || !e.auditHas("joined with single sign-on", "dora@x.org") {
		t.Fatal("link or log")
	}
	if code, _ := c.do("POST", "/api/auth/sso/signup", with(bundle(), "token", tok), false); code != 401 {
		t.Fatal("token used twice")
	}
	// another IdP account in the admin group signs up as an administrator
	p.claims["sub"], p.claims["email"], p.claims["groups"] = "u-2", "eve@x.org", []any{"photos", "photo-admins"}
	c2 := e.client()
	e.ssoRound(c2, p, "/api/auth/sso/start")
	tok, _ = e.ssoClaimWeb(c2)
	if code, out := c2.do("POST", "/api/auth/sso/signup", with(bundle(), "token", tok), false); code != 201 || out["user"].(map[string]any)["role"] != "admin" {
		t.Fatalf("admin signup: %d %v", code, out)
	}
	// no sign-up before the server is set up
	e2 := newEnv(t)
	p2 := newFakeIdP(t, e2.app.now)
	e2.useIdP(p2, func(c *ssoConfig) { c.Signup = true })
	if got := e2.ssoRound(e2.client(), p2, "/api/auth/sso/start"); got != "/sso#error="+ssoErrSetup {
		t.Fatalf("before setup: %q", got)
	}
}

func TestSSOAdminGroupsKeptInSync(t *testing.T) {
	e := newEnv(t)
	_, adminB := e.setupAdmin("admin@x.org")
	p := newFakeIdP(t, e.app.now)
	p.claims["email"] = "admin@x.org"
	e.useIdP(p, func(c *ssoConfig) { c.AdminGroups = []string{"photo-admins"} })
	e.app.ssoLink(ssoUser(e, "admin@x.org").ID, p.issuer, "u-1")
	signIn := func() {
		c := e.client()
		e.ssoRound(c, p, "/api/auth/sso/start")
		tok, _ := e.ssoClaimWeb(c)
		if code, out := c.do("POST", "/api/auth/login", map[string]any{"email": "admin@x.org", "auth": adminB["auth"], "sso": tok}, false); code != 200 {
			t.Fatalf("%d %v", code, out)
		}
	}
	// not in the admin group, but the only administrator: stays one
	signIn()
	if ssoUser(e, "admin@x.org").Role != "admin" {
		t.Fatal("the last administrator was demoted")
	}
	admin2, _ := e.setupAdminFallback("admin@x.org", adminB)
	bobC, bob := e.acceptInvite(e.invite(admin2, "bob@x.org"))
	_ = bobC
	e.app.ssoLink(ssoUser(e, "bob@x.org").ID, p.issuer, "u-2")
	p.claims["sub"], p.claims["email"], p.claims["groups"] = "u-2", "bob@x.org", []any{"photos", "photo-admins"}
	c := e.client()
	e.ssoRound(c, p, "/api/auth/sso/start")
	tok, _ := e.ssoClaimWeb(c)
	if code, out := c.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": tok}, false); code != 200 || out["user"].(map[string]any)["role"] != "admin" {
		t.Fatalf("promoted: %d %v", code, out)
	}
	// now admin@ isn't the last one: out of the group, demoted at the next SSO sign-in
	p.claims["sub"], p.claims["email"], p.claims["groups"] = "u-1", "admin@x.org", []any{"photos"}
	signIn()
	if u := ssoUser(e, "admin@x.org"); u.Role != "user" {
		t.Fatal("not demoted")
	}
	if !e.auditHas("role changed", "admin@x.org") {
		t.Fatal("not logged")
	}
}

// setupAdminFallback signs the administrator in with the password (the setup ran already).
func (e *env) setupAdminFallback(email string, b map[string]any) (*client, map[string]any) {
	return e.login(email, b), b
}

func TestSSOAndroidHandoff(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	_, bob := e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	verifier := randToken() // 43 characters
	ch := s256(verifier)
	state := "0123456789abcdef0123456789abcdef"
	// malformed requests are refused before anything is kept
	begin := func(app, st, c string) (int, string) {
		code, out := e.client().do("POST", "/api/auth/sso/app", map[string]any{"app": app, "state": st, "challenge": c}, false)
		t, _ := out["t"].(string)
		return code, t
	}
	for _, q := range [][3]string{{"ios", state, ch}, {"android", "short", ch}, {"android", state, "short"}} {
		if code, _ := begin(q[0], q[1], q[2]); code != 400 {
			t.Fatalf("%v: %d", q, code)
		}
	}
	// the app's request in the start address is refused: any page could send it, with a challenge of its own
	for _, q := range []string{"app=android&s=" + state + "&c=" + ch, "app=android", "s=" + state, "c=" + ch} {
		if code, _ := e.client().get("/api/auth/sso/start?" + q); code != 400 {
			t.Fatalf("%s: %d", q, code)
		}
	}
	// a start token from another site's page is blocked (sameOrigin), and an unknown one is refused
	req, _ := http.NewRequest("POST", e.srv.URL+"/api/auth/sso/app", strings.NewReader(`{"app":"android","state":"`+state+`","challenge":"`+ch+`"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	if res, err := e.srv.Client().Do(req); err != nil || res.StatusCode != 403 {
		t.Fatalf("cross-site start: %v %v", res, err)
	}
	if code, _ := e.client().get("/api/auth/sso/start?t=" + randToken()); code != 400 {
		t.Fatal("unknown start token")
	}
	_, tok := begin("android", state, ch)
	browser := e.client()
	loc := e.ssoRound(browser, p, "/api/auth/sso/start?t="+tok)
	prefix := "/sso#to=android&s=" + state + "&c=" // the page sends the browser on to cipherfilm://sso#s=…&c=…
	if !strings.HasPrefix(loc, prefix) {
		t.Fatalf("back to the app: %q", loc)
	}
	code := strings.TrimPrefix(loc, prefix)
	// the /sso page asks which account it is before it hands the code on; that leaves the result as it is
	if c, out := browser.do("POST", "/api/auth/sso/app/check", map[string]any{"code": code}, false); c != 200 || out["email"] != "bob@x.org" || out["kind"] != "link" {
		t.Fatalf("check: %d %v", c, out)
	}
	if c, _ := browser.do("POST", "/api/auth/sso/app/check", map[string]any{"code": randToken()}, false); c != 401 {
		t.Fatal("checked an unknown code")
	}
	app := e.client() // the app's own client: no browser cookie
	if c, out := app.do("POST", "/api/auth/sso/claim", map[string]any{"code": code, "verifier": randToken()}, false); c != 401 {
		t.Fatalf("wrong verifier: %d %v", c, out)
	}
	// the browser's cookie doesn't claim an app's result
	if c, _ := browser.do("POST", "/api/auth/sso/claim", map[string]any{}, false); c != 401 {
		t.Fatal("claimed by the browser")
	}
	c, out := app.do("POST", "/api/auth/sso/claim", map[string]any{"code": code, "verifier": verifier}, false)
	if c != 200 || out["kind"] != "link" || out["email"] != "bob@x.org" {
		t.Fatalf("claim: %d %v", c, out)
	}
	if c, _ := app.do("POST", "/api/auth/sso/claim", map[string]any{"code": code, "verifier": verifier}, false); c != 401 {
		t.Fatal("code used twice")
	}
	if c, _ := browser.do("POST", "/api/auth/sso/app/check", map[string]any{"code": code}, false); c != 401 {
		t.Fatal("checked a claimed code")
	}
	if c, out := app.do("POST", "/api/auth/login", map[string]any{"email": "bob@x.org", "auth": bob["auth"], "sso": out["token"]}, false); c != 200 {
		t.Fatalf("login: %d %v", c, out)
	}
	// Cancel on the /sso page drops the result: nobody can claim it afterwards
	_, tok = begin("android", state, ch)
	loc = e.ssoRound(e.client(), p, "/api/auth/sso/start?t="+tok)
	code = strings.TrimPrefix(loc, prefix)
	if c, _ := e.client().do("POST", "/api/auth/sso/app/cancel", map[string]any{"code": code}, false); c != 200 {
		t.Fatal("cancel")
	}
	if c, _ := app.do("POST", "/api/auth/sso/claim", map[string]any{"code": code, "verifier": verifier}, false); c != 401 {
		t.Fatal("claimed after cancel")
	}
	// the test build's address, and errors go back to the app too
	p.claims["groups"] = []any{"x"}
	if code, _ := e.client().get("/api/auth/sso/start?t=" + tok); code != 400 {
		t.Fatal("start token used twice")
	}
	_, tok = begin("android-test", state, ch)
	if loc := e.ssoRound(e.client(), p, "/api/auth/sso/start?t="+tok); loc != "/sso#to=android-test&s="+state+"&error="+ssoErrNotAllowed {
		t.Fatalf("error to the app: %q", loc)
	}
}

func TestSSOAdminSettings(t *testing.T) {
	e := newEnv(t)
	admin, adminB := e.setupAdmin("admin@x.org")
	bobC, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.app.ssoEnv.allowHTTP = true
	if code, _ := bobC.do("GET", "/api/admin/sso", nil, false); code != 404 {
		t.Fatal("a regular account read the settings")
	}
	if code, _ := bobC.do("PUT", "/api/admin/sso", map[string]any{}, true); code != 404 {
		t.Fatal("a regular account changed the settings")
	}
	settings := map[string]any{"enabled": true, "issuer": p.issuer, "client_id": "cipherfilm", "scopes": []string{"email"},
		"display_name": "Company account", "groups_claim": "groups", "allowed_groups": []string{"photos"}, "admin_groups": []string{},
		"signup": false, "mode": "optional", "second_step": false}
	// the password is needed
	if code, _ := admin.do("PUT", "/api/admin/sso", map[string]any{"settings": settings, "client_secret": "s3cret-value", "current_auth": rb(32)}, true); code != 403 {
		t.Fatal("changed without the password")
	}
	code, out := admin.do("PUT", "/api/admin/sso", map[string]any{"settings": settings, "client_secret": "s3cret-value", "current_auth": adminB["auth"]}, true)
	if code != 200 || out["active"] != true || out["secret_set"] != true {
		t.Fatalf("put: %d %v", code, out)
	}
	if !e.auditHas("single sign-on settings changed", "") {
		t.Fatal("not logged")
	}
	// the secret never goes back, and is stored sealed
	_, raw := admin.do("GET", "/api/admin/sso", nil, false)
	if b, _ := json.Marshal(raw); strings.Contains(string(b), "s3cret-value") {
		t.Fatal("secret returned")
	}
	if b, _ := json.Marshal(out); strings.Contains(string(b), "s3cret-value") {
		t.Fatal("secret returned by put")
	}
	if strings.Contains(e.app.setting(settingSSOSecret), "s3cret-value") || e.app.openSSOSecret(e.app.setting(settingSSOSecret)) != "s3cret-value" {
		t.Fatal("secret not sealed")
	}
	if sc := raw["settings"].(map[string]any)["scopes"].([]any); sc[0] != "openid" {
		t.Fatalf("openid not added: %v", sc)
	}
	// it works with what was stored
	if code, out := e.client().do("GET", "/api/auth/sso", nil, false); code != 200 || out["display_name"] != "Company account" {
		t.Fatalf("info: %v", out)
	}
	// saving again without a secret keeps it
	admin.do("PUT", "/api/admin/sso", map[string]any{"settings": settings, "current_auth": adminB["auth"]}, true)
	if e.app.openSSOSecret(e.app.setting(settingSSOSecret)) != "s3cret-value" {
		t.Fatal("secret lost")
	}
	// invalid settings are refused
	for _, bad := range []map[string]any{with(settings, "issuer", "ftp://x"), with(settings, "mode", "always"), with(settings, "display_name", ""),
		with(settings, "groups_claim", "a b"), with(settings, "client_id", "")} {
		if code, _ := admin.do("PUT", "/api/admin/sso", map[string]any{"settings": bad, "current_auth": adminB["auth"]}, true); code != 400 {
			t.Fatalf("accepted %v", bad)
		}
	}
	// test connection: the issuer answers, and a wrong one is explained
	if code, out := admin.do("POST", "/api/admin/sso/test", map[string]any{}, true); code != 200 || out["ok"] != true {
		t.Fatalf("test: %d %v", code, out)
	}
	if code, out := admin.do("POST", "/api/admin/sso/test", map[string]any{"issuer": p.srv.URL + "/nothing"}, true); code != 200 || out["ok"] != false {
		t.Fatalf("test wrong: %d %v", code, out)
	}
	if code, _ := bobC.do("POST", "/api/admin/sso/test", map[string]any{}, true); code != 404 {
		t.Fatal("a regular account tested")
	}
	for i := 0; i < ssoTestsMax; i++ {
		admin.do("POST", "/api/admin/sso/test", map[string]any{}, true)
	}
	if code, _ := admin.do("POST", "/api/admin/sso/test", map[string]any{}, true); code != 429 {
		t.Fatal("tests not limited")
	}
}

func TestSSOEnvironmentWinsAndLocks(t *testing.T) {
	env := map[string]string{"SSO_ENABLED": "1", "SSO_ISSUER": "https://id.example.org", "SSO_CLIENT_ID": "photos",
		"SSO_ALLOWED_GROUPS": "Photo Users, family", "SSO_MODE": "required", "SSO_CLIENT_SECRET": "from-env"}
	se, err := readSSOEnv(func(k string) string { return env[k] }, nil)
	if err != nil {
		t.Fatal(err)
	}
	e := newEnv(t)
	admin, adminB := e.setupAdmin("admin@x.org")
	e.app.ssoEnv = se
	code, out := admin.do("GET", "/api/admin/sso", nil, false)
	if code != 200 {
		t.Fatal(code)
	}
	locked := out["locked"].(map[string]any)
	if locked["issuer"] != true || locked["mode"] != true || locked["client_secret"] != true || locked["signup"] == true {
		t.Fatalf("locked: %v", locked)
	}
	s := out["settings"].(map[string]any)
	if s["issuer"] != "https://id.example.org" || s["mode"] != "required" || len(s["allowed_groups"].([]any)) != 2 || s["allowed_groups"].([]any)[0] != "Photo Users" {
		t.Fatalf("settings: %v", s)
	}
	if b, _ := json.Marshal(out); strings.Contains(string(b), "from-env") {
		t.Fatal("secret returned")
	}
	// a locked setting can't be changed in Admin; the others can
	s["issuer"] = "https://other.example.org"
	if code, out := admin.do("PUT", "/api/admin/sso", map[string]any{"settings": s, "current_auth": adminB["auth"]}, true); code != 400 || out["code"] != "locked" || out["field"] != "issuer" {
		t.Fatalf("locked change: %d %v", code, out)
	}
	s["issuer"] = "https://id.example.org"
	if code, out := admin.do("PUT", "/api/admin/sso", map[string]any{"settings": s, "client_secret": "x", "current_auth": adminB["auth"]}, true); code != 400 || out["field"] != "client_secret" {
		t.Fatalf("locked secret: %d %v", code, out)
	}
	s["signup"] = true
	if code, out := admin.do("PUT", "/api/admin/sso", map[string]any{"settings": s, "current_auth": adminB["auth"]}, true); code != 200 {
		t.Fatalf("unlocked change: %d %v", code, out)
	}
	if c, secret := e.app.ssoConf(); !c.Signup || secret != "from-env" || c.Issuer != "https://id.example.org" {
		t.Fatalf("conf: %+v %q", c, secret)
	}
	// malformed environment values stop the start
	for k, v := range map[string]string{"SSO_ENABLED": "maybe", "SSO_ALLOW_HTTP": "yes"} {
		if _, err := readSSOEnv(func(x string) string {
			if x == k {
				return v
			}
			return ""
		}, nil); err == nil {
			t.Fatalf("%s=%s accepted", k, v)
		}
	}
	// the secret from a file, not both
	fe := map[string]string{"SSO_CLIENT_SECRET_FILE": "/run/secrets/sso"}
	se, err = readSSOEnv(func(k string) string { return fe[k] }, func(string) ([]byte, error) { return []byte("filesecret\n"), nil })
	if err != nil || se.secret != "filesecret" {
		t.Fatalf("file: %v %q", err, se.secret)
	}
	fe["SSO_CLIENT_SECRET"] = "x"
	if _, err := readSSOEnv(func(k string) string { return fe[k] }, func(string) ([]byte, error) { return nil, errors.New("x") }); err == nil {
		t.Fatal("both accepted")
	}
}

func TestSSOIssuerMustBeHTTPS(t *testing.T) {
	for _, tc := range []struct {
		iss   string
		allow bool
		ok    bool
	}{
		{"https://id.example.org", false, true},
		{"https://id.example.org/realms/photos", false, true},
		{"http://id.example.org", false, false},
		{"http://id.example.org", true, false}, // the flag is for test hosts only
		{"http://localhost:8080", false, false},
		{"http://localhost:8080", true, true},
		{"http://127.0.0.1:9000", true, true},
		{"http://fakeidp:9400", true, true},
		{"https://id.example.org?x=1", false, false},
		{"https://user@id.example.org", false, false},
		{"id.example.org", false, false},
	} {
		if err := ssoIssuerOK(tc.iss, tc.allow); (err == nil) != tc.ok {
			t.Errorf("%s (allow http %v): %v", tc.iss, tc.allow, err)
		}
	}
}

func TestSSOStartsAreRateLimited(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	c := e.client()
	for i := 0; i < ssoStartsMax; i++ {
		if code, loc := c.get("/api/auth/sso/start"); code != 303 || !strings.HasPrefix(loc, p.srv.URL) {
			t.Fatalf("start %d: %d %q", i, code, loc)
		}
	}
	if _, loc := c.get("/api/auth/sso/start"); loc != "/sso#error="+ssoErrBusy {
		t.Fatalf("not limited: %q", loc)
	}
	// wrong claims are counted too
	e2 := newEnv(t)
	c2 := e2.client()
	for i := 0; i < 30; i++ {
		c2.do("POST", "/api/auth/sso/claim", map[string]any{"code": randToken(), "verifier": randToken()}, false)
	}
	if code, _ := c2.do("POST", "/api/auth/sso/claim", map[string]any{"code": randToken(), "verifier": randToken()}, false); code != 429 {
		t.Fatalf("claims not limited: %d", code)
	}
}

func TestSSOOffMeansOff(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	if code, out := e.client().do("GET", "/api/auth/sso", nil, false); code != 200 || out["enabled"] != false {
		t.Fatalf("info: %v", out)
	}
	if _, loc := e.client().get("/api/auth/sso/start"); loc != "/sso#error="+ssoErrOff {
		t.Fatalf("start: %q", loc)
	}
	// turned off between start and callback
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	c := e.client()
	_, loc := c.get("/api/auth/sso/start")
	ac, state, _ := p.authorize(loc)
	e.useIdP(p, func(c *ssoConfig) { c.Enabled = false })
	if _, got := c.get("/api/auth/sso/callback?code=" + url.QueryEscape(ac) + "&state=" + url.QueryEscape(state)); got != "/sso#error="+ssoErrOff {
		t.Fatalf("got %q", got)
	}
}

func TestSSOKeyRotationAndUserInfo(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	p := newFakeIdP(t, e.app.now)
	e.useIdP(p, nil)
	if loc := e.ssoRound(e.client(), p, "/api/auth/sso/start"); loc != "/sso#done" {
		t.Fatal(loc)
	}
	// the IdP rotates its key: the new key id is fetched
	k, _ := rsa.GenerateKey(rand.Reader, 2048)
	p.mu.Lock()
	p.key, p.kid, p.signKey, p.signKid = k, "k2", k, "k2"
	p.mu.Unlock()
	hits := p.jwksHits
	if loc := e.ssoRound(e.client(), p, "/api/auth/sso/start"); loc != "/sso#done" {
		t.Fatalf("after rotation: %q", loc)
	}
	if p.jwksHits <= hits {
		t.Fatal("keys not fetched again")
	}
	// e-mail and groups only from the user info endpoint, for the same subject
	delete(p.claims, "email")
	delete(p.claims, "email_verified")
	delete(p.claims, "groups")
	p.userinfo = map[string]any{"sub": "u-1", "email": "bob@x.org", "email_verified": true, "groups": []any{"photos"}}
	e.app.ssoForget()
	c := e.client()
	if loc := e.ssoRound(c, p, "/api/auth/sso/start"); loc != "/sso#done" {
		t.Fatalf("user info: %q", loc)
	}
	if _, kind := e.ssoClaimWeb(c); kind != "link" {
		t.Fatal(kind)
	}
	p.userinfo["sub"] = "someone-else"
	if loc := e.ssoRound(e.client(), p, "/api/auth/sso/start"); loc != "/sso#error="+ssoErrNotAllowed {
		t.Fatalf("user info of another subject: %q", loc)
	}
}

func TestSSOCapsWhatTheIdPSends(t *testing.T) {
	big := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"issuer":"`))
		w.Write([]byte(strings.Repeat("a", ssoBodyMax+10)))
	}))
	defer big.Close()
	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, big.URL+r.URL.Path, http.StatusFound)
	}))
	defer redir.Close()
	c := newSSOClient(nil)
	for _, u := range []string{big.URL, redir.URL} {
		resp, err := c.Get(u + "/.well-known/openid-configuration")
		if err == nil {
			_, err = io.ReadAll(resp.Body)
			resp.Body.Close()
		}
		if err == nil {
			t.Fatalf("%s: read without error", u)
		}
	}
}
