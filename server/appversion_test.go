package main

import "testing"

func TestAppBelow(t *testing.T) {
	for v, want := range map[string]bool{
		"2.15.0": false, "2.15.1": false, "2.16.0": false, "3.0.0": false, "2.15.0-rc1": false, "10.0.0": false,
		"2.14.9": true, "2.9.99": true, "1.99.0": true, "": true, "2.15": true, "x": true, "2.15.0 extra": true,
	} {
		if appBelow(v, v3Readers) != want {
			t.Errorf("appBelow(%q) = %v", v, !want)
		}
	}
	for d, want := range map[string]bool{"Pixel 9 (Android app)": true, "Android app": true, "Chrome on Android": false, "Upload tool": false, "": false} {
		if isAndroidApp(d, "") != want {
			t.Errorf("isAndroidApp(%q) = %v", d, !want)
		}
	}
}

// old_android_apps in the account bundle: true while a live session of the account is the Android app older than
// 2.15.0 or one that never said its version (2.15.0 and before); browsers and the upload tool don't count.
func TestOldAndroidApps(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	old := func(c *client) any {
		code, out := c.do("GET", "/api/me", nil, false)
		if code != 200 {
			t.Fatalf("me: %d", code)
		}
		return out["old_android_apps"]
	}
	if old(admin) != false {
		t.Fatal("a browser alone counts as an old app")
	}
	// another account's old app doesn't count
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	bobPhone := e.client()
	bobPhone.hdr = map[string]string{"X-CF-Device": "Android app"}
	if code, _ := bobPhone.do("POST", "/api/auth/login", map[string]string{"email": "bob@x.org", "auth": bb["auth"].(string)}, false); code != 200 {
		t.Fatal("bob's login")
	}
	if old(admin) != false || old(bob) != true {
		t.Fatal("another account's app counted")
	}
	bobPhone.do("POST", "/api/auth/logout", map[string]any{}, true)
	// an Android app that says nothing about its version (2.15.0 and before): old
	phone := e.client()
	phone.hdr = map[string]string{"X-CF-Device": "Pixel 9 (Android app)"}
	if code, out := phone.do("POST", "/api/auth/login", map[string]string{"email": "admin@x.org", "auth": ab["auth"].(string)}, false); code != 200 {
		t.Fatalf("login: %d %v", code, out)
	}
	if old(admin) != true || old(phone) != true {
		t.Fatal("an app without a version doesn't count as old")
	}
	// the same session after the app was updated: its next request says so
	phone.hdr["X-CF-App"] = "2.16.0"
	if old(phone) != false || old(admin) != false {
		t.Fatal("an updated app still counts as old")
	}
	// a version of the wrong form is not stored; an older one counts
	phone.hdr["X-CF-App"] = "2.16.0; drop"
	old(phone)
	if old(admin) != false {
		t.Fatal("a malformed version replaced the stored one")
	}
	phone.hdr["X-CF-App"] = "2.14.3"
	if old(phone) != true {
		t.Fatal("2.14.3 doesn't count as old")
	}
	// signed out: it no longer counts
	if code, _ := phone.do("POST", "/api/auth/logout", map[string]any{}, true); code != 200 && code != 204 {
		t.Fatalf("logout: %d", code)
	}
	if old(admin) != false {
		t.Fatal("a signed-out app still counts")
	}
	// one unused for longer than the account allows doesn't count either
	idle := e.client()
	idle.hdr = map[string]string{"X-CF-Device": "Android app"}
	if code, _ := idle.do("POST", "/api/auth/login", map[string]string{"email": "admin@x.org", "auth": ab["auth"].(string)}, false); code != 200 {
		t.Fatal("login")
	}
	if old(admin) != true {
		t.Fatal("an okhttp app doesn't count")
	}
	e.app.db.Exec(`UPDATE sessions SET last_seen=last_seen-? WHERE device='Android app' AND user_id=(SELECT id FROM users WHERE email='admin@x.org')`, idleLimit(0)+3600)
	if old(admin) != false {
		t.Fatal("an unused session still counts")
	}
	// a session that says it is the app at sign-in already
	fresh := e.client()
	fresh.hdr = map[string]string{"X-CF-Device": "Pixel 9 (Android app)", "X-CF-App": "2.16.1"}
	if code, _ := fresh.do("POST", "/api/auth/login", map[string]string{"email": "admin@x.org", "auth": ab["auth"].(string)}, false); code != 200 {
		t.Fatal("login")
	}
	if old(admin) != false {
		t.Fatal("an app that said its version at sign-in counts as old")
	}
}
