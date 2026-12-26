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
		`{ "salt": "AAAAAAAAAAAAAAAAAAAAAA", "mem": 67108864, "ops": 3, "v": 1, "alg": "argon2id13" }`)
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
