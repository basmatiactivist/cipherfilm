package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLoginSessionNeedsTheCheckedPasswordStillCurrent(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	u, _ := e.app.userByEmail("admin@x.org")
	// the password changed while this login's check ran: u.AuthHash is the old one
	e.app.db.Exec(`UPDATE users SET auth_hash='changed' WHERE id=?`, u.ID)
	if _, err := e.app.startSession(httptest.NewRecorder(), httptest.NewRequest("POST", "/api/auth/login", nil), u.ID, u.AuthHash); err != errCredentialsChanged {
		t.Fatalf("session started with a password that is no longer the account's: %v", err)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE user_id=?`, u.ID).Scan(&n)
	if n != 1 { // only the one from setup
		t.Fatalf("%d sessions", n)
	}
}

func TestOnlyThePublicHostIsServed(t *testing.T) {
	e := newEnv(t)
	e.app.hosts = publicHosts("photos.example.org, other.example.org")
	h := e.app.handler()
	for host, want := range map[string]int{"photos.example.org": 200, "PHOTOS.example.org:443": 200, "other.example.org": 200, "rebind.attacker.test": 421, "127.0.0.1:8080": 421} {
		req := httptest.NewRequest("GET", "/api/setup/status", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("%s: %d, want %d", host, rec.Code, want)
		}
	}
	req := httptest.NewRequest("GET", "/healthz", nil)
	req.Host = "127.0.0.1:8080"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("healthz: %d", rec.Code)
	}
}

// slowBody sends a little, then stalls.
type slowBody struct{ sent bool }

func (b *slowBody) Read(p []byte) (int, error) {
	if !b.sent {
		b.sent = true
		return copy(p, `{"email":`), nil
	}
	time.Sleep(time.Hour)
	return 0, io.EOF
}

func TestStalledRequestBodyIsCutOff(t *testing.T) {
	old := jsonReadTime
	jsonReadTime = 300 * time.Millisecond
	defer func() { jsonReadTime = old }()
	e := newEnv(t)
	req, _ := http.NewRequest("POST", e.srv.URL+"/api/auth/login", &slowBody{})
	req.ContentLength = 1000
	req.Header.Set("Content-Type", "application/json")
	c := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	start := time.Now()
	resp, err := c.Do(req)
	if err == nil {
		resp.Body.Close()
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("the handler waited %v for a stalled body (%v)", d, fmt.Sprint(err))
	}
}

func TestStalledBodyOfARefusedRequestIsCutOff(t *testing.T) {
	old := jsonReadTime
	jsonReadTime = 300 * time.Millisecond
	defer func() { jsonReadTime = old }()
	e := newEnv(t)
	// not signed in: the server answers 401 without reading the body, then drains what is left of it
	req, _ := http.NewRequest("POST", e.srv.URL+"/api/items", &slowBody{})
	req.ContentLength = 1 << 20
	req.Header.Set("Content-Type", "application/json")
	c := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	start := time.Now()
	if resp, err := c.Do(req); err == nil {
		resp.Body.Close()
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("a refused request held its connection for %v", d)
	}
}

// The setup token mints an admin only while there is no account: one made on the console first ends the setup.
func TestSetupEndsOnceAnAccountExists(t *testing.T) {
	e := newEnv(t)
	tok := e.knownSetupToken()
	var kb keyBundle
	raw, _ := json.Marshal(bundle())
	json.Unmarshal(raw, &kb)
	tx, _ := e.app.db.Begin()
	if _, err := insertUser(context.Background(), tx, "first@x.org", "admin", 0, kb, e.app.now()); err != nil {
		t.Fatal(err)
	}
	tx.Commit()
	if code, _ := e.client().do("POST", "/api/setup", with(bundle(), "setup_token", tok, "email", "late@x.org"), false); code == 200 || code == 201 {
		t.Fatalf("setup after an account exists: %d", code)
	}
}

// A malformed finish does not use up the recovery ticket.
func TestMalformedRecoveryFinishKeepsTheTicket(t *testing.T) {
	e := newEnv(t)
	_, ab := e.setupAdmin("admin@x.org")
	c := e.client()
	_, out := c.do("POST", "/api/auth/recover/start", map[string]string{"email": "admin@x.org", "recovery_auth": ab["recovery_verifier"].(string)}, false)
	nb := bundle()
	fin := map[string]any{"ticket": out["ticket"], "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"],
		"new_wrapped_master_recovery": nb["wrapped_master_recovery"], "new_recovery_verifier": "short"}
	if code, _ := c.do("POST", "/api/auth/recover/finish", fin, false); code != 400 {
		t.Fatalf("malformed finish: %d", code)
	}
	fin["new_recovery_verifier"] = nb["recovery_verifier"]
	if code, out := c.do("POST", "/api/auth/recover/finish", fin, false); code != 200 {
		t.Fatalf("finish after a malformed one: %d %v", code, out)
	}
}

// Signing in again in a browser ends the session it had, instead of leaving it valid without its cookie.
func TestSignInAgainEndsThePreviousSession(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	before := len(sessionList(t, admin))
	admin.do("POST", "/api/auth/login", map[string]string{"email": "admin@x.org", "auth": ab["auth"].(string)}, false)
	if after := len(sessionList(t, admin)); after != before {
		t.Fatalf("sessions: %d before, %d after signing in again", before, after)
	}
}

// An expired session does not keep the indexer role.
func TestExpiredSessionIsNoIndexer(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	i1 := e.readyItem(admin)
	put := func(c *client) int {
		code, _ := c.do("PUT", "/api/items/"+i1+"/index", map[string]any{"data_enc": rb(200), "model": "laionb32/1"}, true)
		return code
	}
	if put(phone) != 200 || put(admin) != 409 {
		t.Fatal("phone should be the indexer")
	}
	u, _ := e.app.userByEmail("admin@x.org")
	e.app.db.Exec(`UPDATE sessions SET expires_at=? WHERE pub=?`, e.app.now().Add(-time.Hour).Unix(), u.Indexer)
	if code := put(admin); code != 200 {
		t.Fatalf("an expired session kept the indexer role: %d", code)
	}
}

// Half-written files a crash left behind are removed at startup; files of uploads running now are not.
func TestCrashLeftoversAreSweptAtStart(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	id := e.readyItem(admin)
	old, fresh := filepath.Join(e.app.testItemDir(id), ".tmp-1"), filepath.Join(e.app.testItemDir(id), ".tmp-2")
	os.WriteFile(old, []byte("x"), 0o600)
	os.WriteFile(fresh, []byte("x"), 0o600)
	started := time.Now()
	os.Chtimes(old, started.Add(-time.Hour), started.Add(-time.Hour))
	os.Chtimes(fresh, started.Add(time.Second), started.Add(time.Second))
	e.app.sweepTemps(started)
	if _, err := os.Stat(old); err == nil {
		t.Fatal("a crash leftover was kept")
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatal("a file of a running upload was removed")
	}
}

// The last-administrator rule is part of the UPDATE or DELETE itself.
func TestLastAdminRuleHoldsInTheDatabase(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	u, _ := e.app.userByEmail("admin@x.org")
	res, err := e.app.db.Exec(`UPDATE users SET status='disabled' WHERE id=? AND `+keepsAdmin, u.ID)
	if rowsAffected(res, err) != 0 {
		t.Fatal("the only active administrator was disabled")
	}
	res, err = e.app.db.Exec(`DELETE FROM users WHERE id=? AND `+keepsAdmin, u.ID)
	if rowsAffected(res, err) != 0 {
		t.Fatal("the only active administrator was deleted")
	}
}

// A forwarded address that is not an address does not become a limiter key of its own.
func TestForwardedForMustBeAnAddress(t *testing.T) {
	a := &App{trustProxy: true}
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "127.0.0.1:1"
	r.Header.Set("X-Forwarded-For", "anything-goes-1")
	if got := a.clientIP(r); got != "127.0.0.1" {
		t.Fatalf("clientIP = %q", got)
	}
}

// With many sources the limiter sweeps expired entries at most once a minute, not on every request.
func TestLimiterSweepsAtMostOnceAMinute(t *testing.T) {
	now := time.Now()
	l := newLimiter(time.Second, 10)
	l.now = func() time.Time { return now }
	fill := func(from int) {
		for i := from; i < from+10001; i++ {
			l.m[fmt.Sprint(i)] = &entry{count: 1, reset: now.Add(-time.Second)}
		}
	}
	fill(0)
	l.take("a")
	if len(l.m) != 1 {
		t.Fatalf("not swept: %d", len(l.m))
	}
	fill(20000)
	l.take("b")
	if len(l.m) < 10000 {
		t.Fatal("swept again within the minute")
	}
	now = now.Add(time.Minute)
	l.take("c")
	if len(l.m) > 3 {
		t.Fatalf("not swept after a minute: %d", len(l.m))
	}
}

// A source-keyed limiter keeps at most its number of keys: when full, expired ones go first, then the oldest, so a new
// key is always counted (a flood of keys can't turn everyone else away) and the newest counts stay. A refunded
// attempt leaves no key behind. Limiters keyed by account or session have no such bound and never drop a count.
func TestLimiterKeysAreBounded(t *testing.T) {
	now := time.Now()
	l := newSourceLimiter(time.Minute, 3)
	l.now = func() time.Time { return now }
	l.keys = 100
	for i := 0; i < 100; i++ {
		now = now.Add(time.Millisecond)
		if !l.take(fmt.Sprint(i)) {
			t.Fatalf("key %d refused", i)
		}
	}
	l.take("99")
	l.take("99")
	now = now.Add(time.Millisecond)
	if !l.take("new") {
		t.Fatal("a new key was refused when the limiter was full")
	}
	if len(l.m) > 100 || l.m["0"] != nil || l.m["new"] == nil {
		t.Fatalf("not the oldest dropped: %d keys", len(l.m))
	}
	if l.take("99") {
		t.Fatal("a newer key's count was dropped")
	}
	// the same with every window ending at the same moment
	same := newSourceLimiter(time.Minute, 3)
	same.now = func() time.Time { return now }
	same.keys = 100
	for i := 0; i < 1000; i++ {
		if !same.take(fmt.Sprint(i)) || len(same.m) > 100 {
			t.Fatalf("key %d: %d keys", i, len(same.m))
		}
	}
	// refunds leave nothing behind
	at, ok := reserve(slot{l, "r", false})
	if !ok {
		t.Fatal("reserve")
	}
	at.refund()
	if l.m["r"] != nil {
		t.Fatal("a refunded reservation stayed")
	}
	// keyed by account: no bound, nothing dropped
	acct := newLimiter(time.Minute, 3)
	for i := 0; i < limiterKeys+10; i++ {
		acct.take(fmt.Sprint(i))
	}
	if len(acct.m) != limiterKeys+10 {
		t.Fatalf("an account-keyed limiter dropped counts: %d", len(acct.m))
	}
}

// A flood of sign-in attempts from many sources, each with another e-mail address, fills the source-keyed limiters,
// but a person signing in from a new browser afterwards is still let in.
func TestALimiterFloodDoesntBlockAFreshSignIn(t *testing.T) {
	e := newEnv(t)
	_, ab := e.setupAdmin("admin@x.org")
	e.app.loginIP.keys, e.app.loginAcct.keys = 1000, 1000
	for i := 0; i < 1000; i++ {
		src := fmt.Sprintf("2001:db8:%x::/64", i)
		e.app.loginIP.take("login|" + src)
		e.app.loginAcct.take(fmt.Sprintf("login|nobody%d@x.org|%s", i, src))
	}
	e.login("admin@x.org", ab)
	if len(e.app.loginIP.m) > 1000 || len(e.app.loginAcct.m) > 1000 {
		t.Fatalf("over the bound: %d %d", len(e.app.loginIP.m), len(e.app.loginAcct.m))
	}
}

// The HEIC policy (which allows eval) goes only to files under /heic/ after the path is resolved; frames are refused.
func TestHeicPolicyOnlyForHeicFiles(t *testing.T) {
	e := newEnv(t)
	for _, p := range []string{"/heic/..%2findex.html", "/heic/..%2fsw.js", "/"} {
		req, _ := http.NewRequest("GET", e.srv.URL+p, nil)
		resp, err := e.srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.Header.Get("Content-Security-Policy") != csp {
			t.Fatalf("%s: %q", p, resp.Header.Get("Content-Security-Policy"))
		}
		if resp.Header.Get("X-Frame-Options") != "DENY" {
			t.Fatalf("%s: no X-Frame-Options", p)
		}
	}
}

// A secret file of the wrong length is not replaced by a new secret (that would make every account's two-step
// sign-in and passkeys unusable): the server doesn't start.
func TestShortSecretFileIsNotReplaced(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "secret")
	if err := os.WriteFile(p, []byte("short"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadSecret(p); err == nil {
		t.Fatal("a short secret file was accepted")
	}
	if b, _ := os.ReadFile(p); string(b) != "short" {
		t.Fatal("the secret file was replaced")
	}
	if b, err := loadSecret(filepath.Join(dir, "new")); err != nil || len(b) != 32 {
		t.Fatalf("a missing one is made: %v", err)
	}
}

// A refund lands only in the window its attempt was counted in: a request that waited across the window's end (for an
// Argon2 place) and is then refunded doesn't lower the new window's count, which holds other guesses.
func TestLimiterRefundAfterTheWindowEndedGivesNothingBack(t *testing.T) {
	now := time.Now()
	l := newLimiter(15*time.Minute, 2)
	l.now = func() time.Time { return now }
	late, ok := reserve(slot{l: l, key: "k"})
	if !ok {
		t.Fatal("first")
	}
	now = now.Add(16 * time.Minute) // the window ended while it waited
	for i := 0; i < 2; i++ {
		if !l.take("k") {
			t.Fatalf("new window, try %d", i+1)
		}
	}
	late.refund()
	if l.take("k") {
		t.Fatal("the late refund gave the new window a try more")
	}
	// within the window, a refund gives the try back as before
	in, _ := l.takeIn("j")
	l.giveIn("j", in)
	at, ok := reserve(slot{l: l, key: "j"}, slot{l: l, key: "j"})
	if !ok {
		t.Fatal("refunded tries not given back")
	}
	at.refund()
	if _, held := l.m["j"]; held {
		t.Fatal("a refunded entry stays")
	}
}
