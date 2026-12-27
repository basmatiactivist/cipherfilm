package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

// at moves the server's clock to this many days after now.
func (e *env) at(days float64) {
	d := time.Duration(days * float64(24*time.Hour))
	base := time.Now()
	e.app.now = func() time.Time { return base.Add(d) }
}

func revokedHeader(t *testing.T, e *env, c *client) string {
	t.Helper()
	req, _ := http.NewRequest("GET", e.srv.URL+"/api/items", nil)
	resp, err := c.c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.Header.Get("X-CF-Session")
}

func sessionByID(l []map[string]any, id string) map[string]any {
	for _, s := range l {
		if s["id"] == id {
			return s
		}
	}
	return nil
}

func TestUnusedDevicesAreSignedOutAfterTheAccountsChoice(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	bobPhone := e.login("bob@x.org", bb)
	_, pm := phone.do("GET", "/api/me", nil, false)
	if _, me := admin.do("GET", "/api/me", nil, false); me["idle_days"].(float64) != 30 {
		t.Fatalf("default: %v", me["idle_days"])
	}
	for _, d := range []any{0, 1, 10, 31, 365, -7, "7"} {
		if code, _ := admin.do("PUT", "/api/me/device-idle", map[string]any{"days": d}, true); code != 400 {
			t.Fatalf("%v days accepted: %d", d, code)
		}
	}
	if code, _ := admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 7}, false); code != 403 {
		t.Fatalf("without csrf: %d", code)
	}
	if code, out := admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 7}, true); code != 200 || out["idle_days"].(float64) != 7 {
		t.Fatalf("set 7: %d %v", code, out)
	}
	// day 5: this browser and bob's are used, the phone isn't
	e.at(5)
	admin.do("GET", "/api/me", nil, false)
	bob.do("GET", "/api/me", nil, false)
	// day 8: the phone, unused for 8 days, is shown as unused and signed out when it comes back
	e.at(8)
	l := sessionList(t, admin)
	if p := sessionByID(l, pm["session_id"].(string)); p == nil || p["unused"] != true {
		t.Fatalf("phone not unused: %v", l)
	}
	for _, s := range l {
		if s["current"] == true && s["unused"] != false {
			t.Fatal("this device shown as unused")
		}
	}
	if _, out := admin.do("GET", "/api/me/sessions", nil, false); out["idle_days"].(float64) != 7 {
		t.Fatalf("list idle_days: %v", out["idle_days"])
	}
	if h := revokedHeader(t, e, phone); h != "revoked" {
		t.Fatalf("unused device not told it was signed out: %q", h)
	}
	if len(sessionList(t, admin)) != 1 {
		t.Fatal("ended device still listed")
	}
	// bob's account keeps 30 days: his phone, unused for 8 days, is still in
	if code, _ := bobPhone.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatalf("another account's choice applied: %d", code)
	}
	// raising the limit again keeps a device in that is unused for longer than the old one
	admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 30}, true)
	p2 := e.login("admin@x.org", ab)
	admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 14}, true)
	e.at(18)
	admin.do("GET", "/api/me", nil, false)
	e.at(30)
	if code, _ := p2.do("GET", "/api/me", nil, false); code != 401 {
		t.Fatalf("14 days: unused for 22 days still in: %d", code)
	}
	if code, _ := admin.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatalf("used 12 days ago: %d", code)
	}
}

func TestDefaultIdleEndIsARevocation(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	tablet := e.login("admin@x.org", ab)
	e.at(31)
	if h := revokedHeader(t, e, phone); h != "revoked" {
		t.Fatalf("30 days unused: %q", h)
	}
	// a sign-in sweeps the ended sessions: the tablet, unused too, is remembered as signed out as well
	e.login("admin@x.org", ab)
	if h := revokedHeader(t, e, tablet); h != "revoked" {
		t.Fatalf("swept unused device: %q", h)
	}
	// a session that reached the year's end is not one: it only signs in again
	e.at(0)
	old := e.login("admin@x.org", ab)
	_, om := old.do("GET", "/api/me", nil, false)
	now := time.Now().Unix()
	e.app.db.Exec(`UPDATE sessions SET created_at=?, last_seen=?, expires_at=? WHERE pub=?`, now-int64(sessionAbs.Seconds())-10, now-5, now-10, om["session_id"])
	if h := revokedHeader(t, e, old); h != "" {
		t.Fatalf("a year's end marked as revoked: %q", h)
	}
	_ = admin
}

func TestSignOutUnusedDevicesNow(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	recent := e.login("admin@x.org", ab)
	unused := e.login("admin@x.org", ab)
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	_, bm := bob.do("GET", "/api/me", nil, false)
	admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 14}, true)
	e.at(10)
	recent.do("GET", "/api/me", nil, false)
	admin.do("GET", "/api/me", nil, false)
	// bob's session is old too, but it isn't this account's
	e.at(20)
	if code, _ := admin.do("POST", "/api/me/sessions/end-unused", nil, false); code != 403 {
		t.Fatalf("without csrf: %d", code)
	}
	if code, out := admin.do("POST", "/api/me/sessions/end-unused", nil, true); code != 200 || out["ended"].(float64) != 1 {
		t.Fatalf("end unused: %d %v", code, out)
	}
	if h := revokedHeader(t, e, unused); h != "revoked" {
		t.Fatalf("not told: %q", h)
	}
	if code, _ := recent.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatalf("used 10 days ago: %d", code)
	}
	if code, _ := admin.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("this device ended")
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE pub=?`, bm["session_id"]).Scan(&n)
	if n != 1 {
		t.Fatal("another account's device ended")
	}
	if _, out := admin.do("POST", "/api/me/sessions/end-unused", nil, true); out["ended"].(float64) != 0 {
		t.Fatalf("again: %v", out)
	}
	if code, _ := e.client().do("POST", "/api/me/sessions/end-unused", nil, true); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
}

func TestUnusedIndexerGivesWay(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	phone.do("PUT", "/api/me/indexer", nil, true)
	admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 7}, true)
	e.at(5)
	admin.do("GET", "/api/me", nil, false)
	e.at(8)
	if _, me := admin.do("GET", "/api/me", nil, false); me["indexer"] != "" {
		t.Fatalf("unused indexer still indexes: %v", me["indexer"])
	}
}

func lastUploadOf(e *env, pub any) int64 {
	var v int64
	e.app.db.QueryRow(`SELECT last_upload_at FROM sessions WHERE pub=?`, pub).Scan(&v)
	return v
}

func TestBackfillLastUpload(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	tablet := e.login("admin@x.org", ab)
	old := e.login("admin@x.org", ab)
	_, am := admin.do("GET", "/api/me", nil, false)
	_, pm := phone.do("GET", "/api/me", nil, false)
	_, tm := tablet.do("GET", "/api/me", nil, false)
	_, om := old.do("GET", "/api/me", nil, false)
	now := time.Now().Unix()
	path := "/api/me/sessions/current/last-upload"
	if code, _ := e.client().do("POST", path, map[string]any{"at": now}, true); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
	if code, _ := phone.do("POST", path, map[string]any{"at": now - 3600}, false); code != 403 {
		t.Fatalf("without csrf: %d", code)
	}
	for _, b := range []any{map[string]any{"at": 0}, map[string]any{"at": -5}, map[string]any{}, map[string]any{"at": "x"}, map[string]any{"at": 1, "session": am["session_id"]}} {
		if code, _ := phone.do("POST", path, b, true); code != 400 {
			t.Fatalf("%v: %d", b, code)
		}
	}
	code, out := phone.do("POST", path, map[string]any{"at": now - 3600}, true)
	if code != 200 || out["set"] != true || lastUploadOf(e, pm["session_id"]) != now-3600 {
		t.Fatalf("set: %d %v", code, out)
	}
	// only this session
	if lastUploadOf(e, am["session_id"]) != 0 || lastUploadOf(e, tm["session_id"]) != 0 {
		t.Fatal("another session changed")
	}
	// only once
	if _, out := phone.do("POST", path, map[string]any{"at": now - 60}, true); out["set"] != false || lastUploadOf(e, pm["session_id"]) != now-3600 {
		t.Fatalf("set twice: %v", out)
	}
	// clamped: never in the future, never more than a year back
	tablet.do("POST", path, map[string]any{"at": now + 86400*30}, true)
	if v := lastUploadOf(e, tm["session_id"]); v < now || v > now+60 {
		t.Fatalf("future: %d", v)
	}
	old.do("POST", path, map[string]any{"at": 1000}, true)
	if v := lastUploadOf(e, om["session_id"]); v < now-365*86400 || v > now-365*86400+60 {
		t.Fatalf("too old: %d", v)
	}
	// a time the server recorded itself is never replaced
	e.readyItem(admin)
	got := lastUploadOf(e, am["session_id"])
	if got == 0 {
		t.Fatal("upload not recorded")
	}
	if _, out := admin.do("POST", path, map[string]any{"at": now - 7200}, true); out["set"] != false || lastUploadOf(e, am["session_id"]) != got {
		t.Fatalf("recorded upload replaced: %v", out)
	}
	// the storage overview shows it
	_, st := phone.do("GET", "/api/me/storage", nil, false)
	for _, d := range st["devices"].([]any) {
		dm := d.(map[string]any)
		if dm["id"] == pm["session_id"] && dm["last_upload_at"].(float64) != float64(now-3600) {
			t.Fatalf("overview: %v", dm)
		}
	}
}

// devCookie is the device cookie a client holds.
func devCookie(e *env, c *client) string {
	for _, x := range c.c.Jar.Cookies(mustURL(e.srv.URL)) {
		if x.Name == deviceCookie {
			return x.Value
		}
	}
	return ""
}

func knownWith(e *env, value string) bool {
	u, _ := e.app.userByEmail("admin@x.org")
	r, _ := http.NewRequest("POST", e.srv.URL+"/api/auth/login", nil)
	r.AddCookie(&http.Cookie{Name: deviceCookie, Value: value})
	return e.app.knownDevice(r, u)
}

// A browser signed out from another device is no longer a known browser: its device cookie can't use (and fill) the
// account's known lane at sign-in and recovery. The account's devices that are still signed in stay known.
func TestSignedOutDeviceIsNoLongerKnown(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	tablet := e.login("admin@x.org", ab)
	stolen := devCookie(e, phone)
	if stolen == "" || !knownWith(e, stolen) || !knownWith(e, devCookie(e, tablet)) {
		t.Fatal("not known after sign-in")
	}
	var pub string
	for _, s := range sessionList(t, phone) {
		if s["current"] == true {
			pub = s["id"].(string)
		}
	}
	if code, out := admin.do("DELETE", "/api/me/sessions/"+pub, nil, true); code != 200 {
		t.Fatalf("sign out: %d %v", code, out)
	}
	if knownWith(e, stolen) {
		t.Fatal("the signed-out browser is still known")
	}
	if !knownWith(e, devCookie(e, admin)) {
		t.Fatal("the browser that signed it out isn't known")
	}
	// the tablet, still signed in, gets a current cookie with its next request
	if knownWith(e, devCookie(e, tablet)) {
		t.Fatal("expected the tablet's cookie to be out of date")
	}
	if code, _ := tablet.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("tablet signed out")
	}
	if !knownWith(e, devCookie(e, tablet)) {
		t.Fatal("the signed-in tablet isn't known again")
	}
	// signing out all other devices does the same
	if code, _ := admin.do("POST", "/api/me/sessions/end-others", nil, true); code != 200 {
		t.Fatal("end others")
	}
	if knownWith(e, devCookie(e, tablet)) || !knownWith(e, devCookie(e, admin)) {
		t.Fatal("after signing out the others")
	}
	// a known browser that signs out itself stays known (it may sign in again)
	own := devCookie(e, admin)
	admin.do("POST", "/api/auth/logout", nil, true)
	if !knownWith(e, own) {
		t.Fatal("signing out itself made the browser unknown")
	}
}

// knows says whether the server takes c's device cookie for a known browser of the account (its own bucket at sign-in).
func (e *env) knows(c *client, email string) bool {
	e.t.Helper()
	u, err := e.app.userByEmail(email)
	if err != nil {
		e.t.Fatal(err)
	}
	req, _ := http.NewRequest("POST", e.srv.URL+"/api/auth/login", nil)
	for _, ck := range c.c.Jar.Cookies(mustURL(e.srv.URL)) {
		if ck.Name == deviceCookie {
			req.AddCookie(ck)
		}
	}
	return e.app.knownDevice(req, u)
}

// A device signed out because it went unused is signed out on purpose: its device cookie no longer counts as a known
// browser's, whether it comes back with its session cookie or only with its device cookie (a sign-in or recovery
// attempt). The account's devices that are still signed in stay known.
func TestDevicesSignedOutByTheIdleLimitAreNoLongerKnown(t *testing.T) {
	for _, how := range []string{"session cookie", "device cookie only, sign-in", "device cookie only, recovery"} {
		t.Run(how, func(t *testing.T) {
			e := newEnv(t)
			admin, ab := e.setupAdmin("admin@x.org")
			admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 7}, true)
			phone := e.login("admin@x.org", ab)
			if !e.knows(phone, "admin@x.org") {
				t.Fatal("not known after signing in")
			}
			e.at(5)
			admin.do("GET", "/api/me", nil, false)
			e.at(8)
			switch how {
			case "session cookie":
				if h := revokedHeader(t, e, phone); h != "revoked" {
					t.Fatalf("not told it was signed out: %q", h)
				}
			default:
				// only the device cookie: whoever holds the phone tries the password or a recovery key
				bare := e.client()
				for _, ck := range phone.c.Jar.Cookies(mustURL(e.srv.URL)) {
					if ck.Name == deviceCookie {
						bare.c.Jar.SetCookies(mustURL(e.srv.URL), []*http.Cookie{{Name: ck.Name, Value: ck.Value, Path: "/", Secure: true}})
					}
				}
				path, body := "/api/auth/login", map[string]string{"email": "admin@x.org", "auth": rb(32)}
				if how == "device cookie only, recovery" {
					path, body = "/api/auth/recover/start", map[string]string{"email": "admin@x.org", "recovery_auth": rb(32)}
				}
				if code, _ := bare.do("POST", path, body, false); code != 401 {
					t.Fatalf("wrong secret: %d", code)
				}
				if h := revokedHeader(t, e, phone); h != "revoked" {
					t.Fatalf("its session not ended as signed out on purpose: %q", h)
				}
			}
			if e.knows(phone, "admin@x.org") {
				t.Fatal("a device signed out by the idle limit is still a known browser")
			}
			if code, _ := admin.do("GET", "/api/me", nil, false); code != 200 || !e.knows(admin, "admin@x.org") {
				t.Fatalf("the device still signed in is no longer known: %d", code)
			}
		})
	}
}

// Signing out the other or the unused devices voids the device cookies also when no session was left to end: a device
// signed out some other way (by itself, or because it went unused) may still hold one.
func TestSigningOutDevicesForgetsThemEvenWithNoSessionLeft(t *testing.T) {
	for _, path := range []string{"/api/me/sessions/end-others", "/api/me/sessions/end-unused"} {
		e := newEnv(t)
		admin, ab := e.setupAdmin("admin@x.org")
		phone := e.login("admin@x.org", ab)
		if code, _ := phone.do("POST", "/api/auth/logout", nil, true); code != 200 {
			t.Fatalf("logout: %d", code)
		}
		if !e.knows(phone, "admin@x.org") {
			t.Fatal("signing out on the device itself keeps it known")
		}
		if code, out := admin.do("POST", path, nil, true); code != 200 || out["ended"].(float64) != 0 {
			t.Fatalf("%s: %d %v", path, code, out)
		}
		if e.knows(phone, "admin@x.org") {
			t.Fatalf("%s: the signed-out device is still a known browser", path)
		}
		if !e.knows(admin, "admin@x.org") {
			t.Fatalf("%s: this device is no longer known", path)
		}
	}
}

// An administrator disabling an account, or the console signing it out everywhere, ends its browsers' known status too.
func TestDisablingAnAccountForgetsItsDevices(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	if !e.knows(bob, "bob@x.org") {
		t.Fatal("not known")
	}
	id := e.userID("bob@x.org")
	if code, out := admin.do("PATCH", "/api/admin/users/"+id, map[string]any{"status": "disabled"}, true); code != 200 {
		t.Fatalf("disable: %d %v", code, out)
	}
	admin.do("PATCH", "/api/admin/users/"+id, map[string]any{"status": "active"}, true)
	if e.knows(bob, "bob@x.org") {
		t.Fatal("a browser of a disabled account is still known after it was enabled again")
	}
}

// A made-up device cookie (the account's id and anything) leads to no write: the idle sessions are ended only for a
// cookie that is right as it stands.
func TestAMadeUpDeviceCookieEndsNothing(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 7}, true)
	e.login("admin@x.org", ab)
	e.at(5)
	admin.do("GET", "/api/me", nil, false)
	e.at(8)
	forged := e.client()
	forged.c.Jar.SetCookies(mustURL(e.srv.URL), []*http.Cookie{{Name: deviceCookie, Value: e.userID("admin@x.org") + ".x", Path: "/", Secure: true}})
	forged.do("POST", "/api/auth/login", map[string]string{"email": "admin@x.org", "auth": rb(32)}, false)
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&n)
	if n != 2 {
		t.Fatalf("a made-up cookie ended sessions: %d left", n)
	}
}

// Raising the idle limit doesn't bring back a device the old limit had already signed out (it only hadn't come back
// to be told): it is still told to delete what it keeps, and its device cookie no longer counts. The browser that
// raised it keeps a current one.
func TestRaisingTheIdleLimitKeepsEndedDevicesOut(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	phone := e.login("admin@x.org", ab)
	admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 7}, true)
	e.at(5)
	admin.do("GET", "/api/me", nil, false)
	e.at(8) // the phone is unused for 8 days: signed out, it just doesn't know yet
	if code, _ := admin.do("PUT", "/api/me/device-idle", map[string]any{"days": 30}, true); code != 200 {
		t.Fatal("raise")
	}
	if h := revokedHeader(t, e, phone); h != "revoked" {
		t.Fatalf("a device the old limit had signed out came back: %q", h)
	}
	u, _ := e.app.userByEmail("admin@x.org")
	if !e.app.knownDevice(cookieReq(t, e, admin), u) {
		t.Fatal("the browser that raised the limit lost its device cookie")
	}
	if e.app.knownDevice(cookieReq(t, e, phone), u) {
		t.Fatal("the signed-out phone is still a known browser")
	}
}

// cookieReq is a request carrying c's cookies for the server, to check them directly.
func cookieReq(t *testing.T, e *env, c *client) *http.Request {
	t.Helper()
	req, _ := http.NewRequest("GET", e.srv.URL+"/", nil)
	u, _ := url.Parse(e.srv.URL)
	for _, ck := range c.c.Jar.Cookies(u) {
		req.AddCookie(ck)
	}
	return req
}

// A request already in flight when its browser is signed out from another device (it found its session before the
// sign-out, and reads the account after the device epoch moved on) gets no device cookie for the new epoch: the
// browser signed out on purpose doesn't stay a known one. A browser still signed in whose cookie is out of date
// still gets a current one.
func TestSignedOutBrowserGetsNoFreshDeviceCookieFromARequestInFlight(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	other := e.login("admin@x.org", ab)
	still := e.login("admin@x.org", ab)
	tokenOf := func(c *client) string {
		u, _ := url.Parse(e.srv.URL)
		for _, ck := range c.c.Jar.Cookies(u) {
			if ck.Name == cookieName {
				return ck.Value
			}
		}
		t.Fatal("no session cookie")
		return ""
	}
	_, os, _ := e.app.lookupSession(tokenOf(other), false) // the request in flight found its session
	_, ss, _ := e.app.lookupSession(tokenOf(still), false)
	_, om := other.do("GET", "/api/me", nil, false)
	if code, _ := admin.do("DELETE", "/api/me/sessions/"+om["session_id"].(string), nil, true); code != 200 {
		t.Fatal("sign out")
	}
	u, _ := e.app.userByEmail("admin@x.org") // ...and reads the account after the epoch moved on
	devCookie := func(c *client, s *session) bool {
		w := httptest.NewRecorder()
		e.app.refreshDevice(w, cookieReq(t, e, c), u, s)
		for _, ck := range w.Result().Cookies() {
			if ck.Name == deviceCookie {
				return true
			}
		}
		return false
	}
	if devCookie(other, os) {
		t.Fatal("the signed-out browser got a device cookie for the new epoch")
	}
	if !devCookie(still, ss) {
		t.Fatal("a browser still signed in got no current device cookie")
	}
}

// The same race for the sign-outs that give the calling browser a current cookie (end-unused, end-others, ending one
// device, removing a sign-in passkey): a request that found its session before another device signed it out gets no
// cookie for the epoch that sign-out moved on to; a browser still signed in does.
func TestSigningOutOthersGivesNoFreshDeviceCookieToABrowserSignedOutMeanwhile(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	other := e.login("admin@x.org", ab)
	tokenOf := func(c *client) string {
		u, _ := url.Parse(e.srv.URL)
		for _, ck := range c.c.Jar.Cookies(u) {
			if ck.Name == cookieName {
				return ck.Value
			}
		}
		t.Fatal("no session cookie")
		return ""
	}
	_, os, _ := e.app.lookupSession(tokenOf(other), false) // other's request in flight found its session
	_, as, _ := e.app.lookupSession(tokenOf(admin), false)
	_, om := other.do("GET", "/api/me", nil, false)
	if code, _ := admin.do("DELETE", "/api/me/sessions/"+om["session_id"].(string), nil, true); code != 200 {
		t.Fatal("sign out")
	}
	u, _ := e.app.userByEmail("admin@x.org")
	got := func(s *session) bool {
		w := httptest.NewRecorder()
		e.app.forgetDevices(w, u.ID, s)
		for _, ck := range w.Result().Cookies() {
			if ck.Name == deviceCookie {
				return true
			}
		}
		return false
	}
	if got(os) {
		t.Fatal("the signed-out browser got a device cookie for the new epoch")
	}
	if !got(as) {
		t.Fatal("a browser still signed in got no current device cookie")
	}
}
