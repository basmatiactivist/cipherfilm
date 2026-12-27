package main

import (
	"fmt"
	"regexp"
	"testing"
	"time"
)

// /api/auth/params answers a real account in exactly the form it answers an unknown address, whatever the stored
// text looks like, so the form doesn't tell that an account exists.
func TestParamsOfRealAndUnknownLookAlike(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	e.app.db.Exec(`UPDATE users SET kdf=? WHERE email='admin@x.org'`,
		`{ "salt": "AAAAAAAAAAAAAAAAAAAAAA", "mem": 134217728, "ops": 3, "v": 1, "alg": "argon2id13" }`)
	c := e.client()
	_, known := c.getRaw("/api/auth/params?email=admin@x.org")
	_, unknown := c.getRaw("/api/auth/params?email=nobody@x.org")
	salt := regexp.MustCompile(`"salt":"[^"]*"`)
	if salt.ReplaceAll(known, nil) == nil || string(salt.ReplaceAll(known, nil)) != string(salt.ReplaceAll(unknown, nil)) {
		t.Fatalf("forms differ:\n%s\n%s", known, unknown)
	}
}

// Each source gets paramsPerSource answers per 15 minutes; a browser the account knows is not counted.
func TestParamsAreLimitedPerSource(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	e.app.paramsIP.now = func() time.Time { return clk.at }
	admin, _ := e.setupAdmin("admin@x.org")
	c := e.client()
	for i := 0; i < paramsPerSource; i++ {
		if code, _ := c.getRaw(fmt.Sprintf("/api/auth/params?email=p%d@x.org", i)); code != 200 {
			t.Fatalf("answer %d: %d", i, code)
		}
	}
	if code, _ := c.getRaw("/api/auth/params?email=more@x.org"); code != 429 {
		t.Fatalf("over the limit: %d", code)
	}
	if code, _ := c.getRaw("/api/auth/params?email=admin@x.org"); code != 429 {
		t.Fatalf("a real account without its device cookie, over the limit: %d", code)
	}
	if code, _ := admin.getRaw("/api/auth/params?email=admin@x.org"); code != 200 {
		t.Fatalf("a browser the account knows: %d", code)
	}
	clk.tick(15*time.Minute + time.Second)
	if code, _ := c.getRaw("/api/auth/params?email=more@x.org"); code != 200 {
		t.Fatalf("after the window: %d", code)
	}
}

// AUTH_PARAMS_PER_SOURCE: empty is the default (300, so many people behind one address can sign in new browsers),
// a whole number from 10 to 100000 replaces it, anything else stops the start.
func TestParamsSetting(t *testing.T) {
	if paramsPerSource < 300 {
		t.Fatalf("default %d: too few for an office or a carrier's NAT", paramsPerSource)
	}
	for v, want := range map[string]int{"": paramsPerSource, " ": paramsPerSource, "10": 10, "5000": 5000, "100000": 100000} {
		if n, err := paramsSetting(v); err != nil || n != want {
			t.Fatalf("%q: %d %v, want %d", v, n, err, want)
		}
	}
	for _, v := range []string{"9", "0", "-1", "100001", "abc", "3.5"} {
		if _, err := paramsSetting(v); err == nil {
			t.Fatalf("%q taken", v)
		}
	}
}

// One address many people share: the answers counted for one are counted for all, known and unknown addresses alike,
// and IPv6 sources of one /64 share their budget.
func TestParamsBudgetIsPerSourceForKnownAndUnknown(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	e.app.paramsIP = newSourceLimiter(15*time.Minute, 10)
	c := e.client()
	for i := 0; i < 10; i++ {
		email := fmt.Sprintf("p%d@x.org", i)
		if i%2 == 0 {
			email = "admin@x.org"
		}
		if code, _ := c.getRaw("/api/auth/params?email=" + email); code != 200 {
			t.Fatalf("answer %d: %d", i, code)
		}
	}
	codeKnown, bodyKnown := c.getRaw("/api/auth/params?email=admin@x.org")
	codeUnknown, bodyUnknown := c.getRaw("/api/auth/params?email=nobody@x.org")
	if codeKnown != 429 || codeUnknown != 429 || string(bodyKnown) != string(bodyUnknown) {
		t.Fatalf("over the budget: %d %s / %d %s, want the same 429", codeKnown, bodyKnown, codeUnknown, bodyUnknown)
	}
	if limiterIP("2001:db8::1") != limiterIP("2001:db8::ffff:2") {
		t.Fatal("one /64 counts as one source")
	}
}
