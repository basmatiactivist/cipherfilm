package main

import (
	"crypto/sha256"
	"testing"
	"time"
)

// Connecting a phone with a QR code (pair.go). The server never sees the QR code's secret: the MAC, the code and the
// sealed box are opaque to it, so these tests send bytes of the right lengths and check what the server does with them.

type pairPhone struct {
	c      *client
	pubkey string
	mac    string
}

func (e *env) phone() *pairPhone {
	c := e.client()
	c.hdr = map[string]string{"X-CF-Device": "Test phone (Android app)"}
	return &pairPhone{c: c, pubkey: rb(kemPubkeyLen), mac: rb(32)}
}

func (p *pairPhone) join(id string) (int, map[string]any) {
	return p.c.do("POST", "/api/pair/"+id+"/join", map[string]any{"pubkey": p.pubkey, "device_name": "Test phone (Android app)", "mac": p.mac}, false)
}

func startPair(t *testing.T, c *client) string {
	t.Helper()
	code, out := c.do("POST", "/api/pair/start", nil, true)
	if code != 201 || out["ttl"] != float64(120) {
		t.Fatalf("start: %d %v", code, out)
	}
	return out["id"].(string)
}

// pairBox is a box of the right size and version (the server can't tell more).
func pairBox() string {
	b := randBytes(pairBoxLen)
	b[0] = 3
	return b64.EncodeToString(b)
}

func claimHash(claim []byte) string {
	h := sha256.Sum256(claim)
	return b64.EncodeToString(h[:])
}

func approve(c *client, id string, auth any, box, ch string, extra ...any) (int, map[string]any) {
	return c.do("POST", "/api/pair/"+id+"/approve", with(map[string]any{"current_auth": auth, "box": box, "claim_hash": ch}, extra...), true)
}

func gone(t *testing.T, what string, code int, out map[string]any) {
	t.Helper()
	if code != 404 || out["code"] != "pair_gone" || out["error"] != pairGoneMsg {
		t.Fatalf("%s: %d %v, want pair_gone", what, code, out)
	}
}

func TestPairingConnectsAPhone(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	u, _ := e.app.userByEmail("admin@x.org")
	id := startPair(t, web)
	if code, out := web.do("GET", "/api/pair/"+id, nil, false); code != 200 || out["state"] != "waiting" || out["pubkey"] != nil {
		t.Fatalf("waiting: %d %v", code, out)
	}
	ph := e.phone()
	if code, out := ph.join(id); code != 200 || out["expires_at"] == nil {
		t.Fatalf("join: %d %v", code, out)
	}
	// the browser gets exactly what the phone sent, to check the MAC with the secret
	code, out := web.do("GET", "/api/pair/"+id, nil, false)
	if code != 200 || out["state"] != "joined" || out["pubkey"] != ph.pubkey || out["mac"] != ph.mac || out["device_name"] != "Test phone (Android app)" {
		t.Fatalf("joined: %d %v", code, out)
	}
	// not allowed yet: the phone waits
	if code, out := ph.c.do("GET", "/api/pair/"+id+"/box", nil, false); code != 200 || out["state"] != "joined" || out["box"] != nil {
		t.Fatalf("poll: %d %v", code, out)
	}
	claim := randBytes(32)
	box := pairBox()
	// Allow takes the password, as a password change does
	if code, out := approve(web, id, rb(32), box, claimHash(claim)); code != 403 {
		t.Fatalf("wrong password: %d %v", code, out)
	}
	if code, out := approve(web, id, ab["auth"], box, claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	if code, out := ph.c.do("GET", "/api/pair/"+id+"/box", nil, false); code != 200 || out["state"] != "approved" || out["box"] != box {
		t.Fatalf("box: %d %v", code, out)
	}
	if code, _ := ph.c.do("GET", "/api/me", nil, false); code != 401 {
		t.Fatal("signed in before the claim")
	}
	code, out = ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	if code != 200 || out["user"].(map[string]any)["id"] != u.ID || out["wrapped_master_pw"] != ab["wrapped_master_pw"] || out["wrapped_privkey"] != ab["wrapped_privkey"] {
		t.Fatalf("claim: %d %v", code, out)
	}
	// a session of its own, as after a sign-in with the password
	if code, me := ph.c.do("GET", "/api/me", nil, false); code != 200 || me["session_id"] == "" || me["session_id"] == nil {
		t.Fatalf("phone's session: %d %v", code, me)
	}
	var device string
	e.app.db.QueryRow(`SELECT device FROM sessions WHERE pub=?`, out["session_id"]).Scan(&device)
	if device != "Test phone (Android app)" {
		t.Fatalf("device record: %q", device)
	}
	// the other devices are told, the activity log has it
	var notices int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind='sign_in' AND session_pub=?`, u.ID, out["session_id"]).Scan(&notices)
	if notices != 1 {
		t.Fatalf("sign-in notices: %d", notices)
	}
	var action, detail string
	e.app.db.QueryRow(`SELECT action, detail FROM audit_log WHERE actor=? ORDER BY id DESC LIMIT 1`, "admin@x.org").Scan(&action, &detail)
	if action != "connected a phone" || detail != "Test phone (Android app)" {
		t.Fatalf("audit: %q %q", action, detail)
	}
	// used once: all of it is gone
	code, out = ph.c.do("GET", "/api/pair/"+id+"/box", nil, false)
	gone(t, "box again", code, out)
	code, out = e.phone().c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	gone(t, "claim again", code, out)
	code, out = web.do("GET", "/api/pair/"+id, nil, false)
	gone(t, "web again", code, out)
	// the web's own session is untouched
	if code, _ := web.do("GET", "/api/me", nil, false); code != 200 {
		t.Fatal("the web was signed out")
	}
}

// A wrong claim ends the pairing at once: whoever polled the box can't try claims.
func TestPairingWrongClaimEndsIt(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	id := startPair(t, web)
	ph := e.phone()
	ph.join(id)
	claim := randBytes(32)
	if code, out := approve(web, id, ab["auth"], pairBox(), claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	stranger := e.phone()
	code, out := stranger.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(randBytes(32))}, false)
	gone(t, "wrong claim", code, out)
	code, out = ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	gone(t, "right claim after a wrong one", code, out)
	if code, _ := stranger.c.do("GET", "/api/me", nil, false); code != 401 {
		t.Fatal("stranger signed in")
	}
	if code, _ := ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": "short"}, false); code != 400 {
		t.Fatalf("malformed claim: %d", code)
	}
}

// Each step has two minutes: to join, to be allowed, to be claimed. Then the pairing is gone.
func TestPairingExpires(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	web, ab := e.setupAdmin("admin@x.org")
	ph := e.phone()

	id := startPair(t, web)
	clk.tick(pairTTL + time.Second)
	code, out := ph.join(id)
	gone(t, "join after two minutes", code, out)
	code, out = web.do("GET", "/api/pair/"+id, nil, false)
	gone(t, "web after two minutes", code, out)

	id = startPair(t, web)
	clk.tick(pairTTL - time.Second)
	if code, out := ph.join(id); code != 200 {
		t.Fatalf("join in time: %d %v", code, out)
	}
	clk.tick(pairTTL + time.Second)
	code, out = approve(web, id, ab["auth"], pairBox(), claimHash(randBytes(32)))
	gone(t, "approve after two minutes", code, out)

	id = startPair(t, web)
	ph = e.phone()
	ph.join(id)
	claim := randBytes(32)
	if code, out := approve(web, id, ab["auth"], pairBox(), claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	clk.tick(pairTTL + time.Second)
	code, out = ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	gone(t, "claim after two minutes", code, out)
	e.app.pairs.mu.Lock()
	n := len(e.app.pairs.m)
	e.app.pairs.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d pairings kept after expiry", n)
	}
}

// One phone per code: a second join is refused (someone with a photo of the QR code who came first shows on the web
// with their own name and code; the real phone is told the code was used).
func TestPairingJoinsOnce(t *testing.T) {
	e := newEnv(t)
	web, _ := e.setupAdmin("admin@x.org")
	id := startPair(t, web)
	first, second := e.phone(), e.phone()
	if code, _ := first.join(id); code != 200 {
		t.Fatal("first join")
	}
	code, out := second.join(id)
	gone(t, "second join", code, out)
	if _, out := web.do("GET", "/api/pair/"+id, nil, false); out["pubkey"] != first.pubkey {
		t.Fatal("the second join replaced the first")
	}
	// unknown ids look the same as used ones
	code, out = second.join(randID())
	gone(t, "unknown id", code, out)
}

// A pairing belongs to the session that started it: another session of the account neither sees nor allows it, and a
// new code of the same session replaces the old one.
func TestPairingIsBoundToItsSession(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	other := e.client()
	if code, _ := other.do("POST", "/api/auth/login", map[string]any{"email": "admin@x.org", "auth": ab["auth"]}, false); code != 200 {
		t.Fatal("second session")
	}
	id := startPair(t, web)
	e.phone().join(id)
	code, out := other.do("GET", "/api/pair/"+id, nil, false)
	gone(t, "other session sees it", code, out)
	code, out = approve(other, id, ab["auth"], pairBox(), claimHash(randBytes(32)))
	gone(t, "other session allows it", code, out)
	code, out = other.do("DELETE", "/api/pair/"+id, nil, true)
	gone(t, "other session cancels it", code, out)

	again := startPair(t, web)
	code, out = web.do("GET", "/api/pair/"+id, nil, false)
	gone(t, "the replaced code", code, out)
	if code, _ := web.do("GET", "/api/pair/"+again, nil, false); code != 200 {
		t.Fatal("the new code")
	}
	// signed out on the web before the phone claims: nothing starts
	ph := e.phone()
	ph.join(again)
	claim := randBytes(32)
	if code, out := approve(web, again, ab["auth"], pairBox(), claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	web.do("POST", "/api/auth/logout", nil, true)
	code, out = ph.c.do("POST", "/api/pair/"+again+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	gone(t, "claim after the web signed out", code, out)
}

// Deny: the phone learns it was declined, once, then the pairing is gone. Cancelling before a phone came deletes it.
func TestPairingDenied(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	id := startPair(t, web)
	ph := e.phone()
	ph.join(id)
	if code, _ := web.do("DELETE", "/api/pair/"+id, nil, true); code != 204 {
		t.Fatal("deny")
	}
	code, out := approve(web, id, ab["auth"], pairBox(), claimHash(randBytes(32)))
	gone(t, "approve after deny", code, out)
	if code, out := ph.c.do("GET", "/api/pair/"+id+"/box", nil, false); code != 403 || out["code"] != "pair_denied" {
		t.Fatalf("denied: %d %v", code, out)
	}
	code, out = ph.c.do("GET", "/api/pair/"+id+"/box", nil, false)
	gone(t, "denied, told once", code, out)

	id = startPair(t, web)
	if code, _ := web.do("DELETE", "/api/pair/"+id, nil, true); code != 204 {
		t.Fatal("cancel")
	}
	code, out = ph.join(id)
	gone(t, "join after cancel", code, out)
}

// With two-step sign-in, Allow also takes the second step (as a password change does): a stolen unlocked tab and the
// password alone can't connect a phone.
func TestPairingNeedsTheSecondStep(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	web, ab := e.setupAdmin("admin@x.org")
	secret, _ := e.enable2FA(web, ab)
	clk.tick(30 * time.Second)
	id := startPair(t, web)
	e.phone().join(id)
	ch := claimHash(randBytes(32))
	if code, out := approve(web, id, ab["auth"], pairBox(), ch); code != 403 || out["code"] != stepUpRequired {
		t.Fatalf("without the second step: %d %v", code, out)
	}
	if code, out := approve(web, id, ab["auth"], pairBox(), ch, "code", "000000"); code != 403 || out["code"] != "wrong_code" {
		t.Fatalf("wrong code: %d %v", code, out)
	}
	if code, out := approve(web, id, ab["auth"], pairBox(), ch, "code", codeAt(t, secret, clk.at)); code != 204 {
		t.Fatalf("with a code: %d %v", code, out)
	}
}

// A password change between Allow and the claim: the claim starts nothing (the proof checked at Allow is no longer
// the account's).
func TestPairingEndsWithAPasswordChange(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	id := startPair(t, web)
	ph := e.phone()
	ph.join(id)
	claim := randBytes(32)
	if code, out := approve(web, id, ab["auth"], pairBox(), claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	nb := bundle()
	if code, out := web.do("POST", "/api/auth/password", map[string]any{"current_auth": ab["auth"], "new_auth": nb["auth"], "new_kdf": nb["kdf"],
		"new_wrapped_master_pw": nb["wrapped_master_pw"]}, true); code != 200 {
		t.Fatalf("password: %d %v", code, out)
	}
	code, out := ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	gone(t, "claim after a password change", code, out)
	if code, _ := ph.c.do("GET", "/api/me", nil, false); code != 401 {
		t.Fatal("signed in")
	}
}

// A disabled account can't pair: its sessions end, so a code it showed takes no phone.
func TestPairingOfADisabledAccount(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	id := startPair(t, bob)
	b, _ := e.app.userByEmail("bob@x.org")
	if code, _ := admin.do("PATCH", "/api/admin/users/"+b.ID, map[string]string{"status": "disabled"}, true); code != 200 {
		t.Fatal("disable")
	}
	code, out := e.phone().join(id)
	gone(t, "join for a disabled account", code, out)
	if code, _ := bob.do("POST", "/api/pair/start", nil, true); code != 401 {
		t.Fatalf("start while disabled: %d", code)
	}
	// disabled after Allow: the claim starts nothing
	carol, cb := e.acceptInvite(e.invite(admin, "carol@x.org"))
	id = startPair(t, carol)
	ph := e.phone()
	ph.join(id)
	claim := randBytes(32)
	if code, out := approve(carol, id, cb["auth"], pairBox(), claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	c, _ := e.app.userByEmail("carol@x.org")
	admin.do("PATCH", "/api/admin/users/"+c.ID, map[string]string{"status": "disabled"}, true)
	code, out = ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false)
	gone(t, "claim for a disabled account", code, out)
}

// Pairing is a sign-in of an existing account: it works with sharing turned off, server-wide and for the account.
func TestPairingWithSharingOff(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	u, _ := e.app.userByEmail("admin@x.org")
	e.app.db.Exec(`INSERT INTO settings(key,value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value='1'`, settingSharingOff)
	e.app.db.Exec(`UPDATE users SET sharing_off=1 WHERE id=?`, u.ID)
	id := startPair(t, web)
	ph := e.phone()
	ph.join(id)
	claim := randBytes(32)
	if code, out := approve(web, id, ab["auth"], pairBox(), claimHash(claim)); code != 204 {
		t.Fatalf("approve: %d %v", code, out)
	}
	if code, out := ph.c.do("POST", "/api/pair/"+id+"/claim", map[string]any{"claim": b64.EncodeToString(claim)}, false); code != 200 || out["sharing"] != false {
		t.Fatalf("claim: %d %v", code, out)
	}
}

// What the server takes: exact lengths, a device name it would not have to change (the MAC covers its bytes).
func TestPairingRefusesMalformedRequests(t *testing.T) {
	e := newEnv(t)
	web, ab := e.setupAdmin("admin@x.org")
	id := startPair(t, web)
	ph := e.phone()
	for name, body := range map[string]map[string]any{
		"short key":       {"pubkey": rb(100), "device_name": "Phone", "mac": rb(32)},
		"short mac":       {"pubkey": rb(kemPubkeyLen), "device_name": "Phone", "mac": rb(16)},
		"no name":         {"pubkey": rb(kemPubkeyLen), "device_name": "", "mac": rb(32)},
		"control in name": {"pubkey": rb(kemPubkeyLen), "device_name": "Pho\nne", "mac": rb(32)},
		"bidi in name":    {"pubkey": rb(kemPubkeyLen), "device_name": "Phone\u202e", "mac": rb(32)},
		"spaced name":     {"pubkey": rb(kemPubkeyLen), "device_name": " Phone", "mac": rb(32)},
		"long name":       {"pubkey": rb(kemPubkeyLen), "device_name": string(make([]byte, 101)), "mac": rb(32)},
	} {
		if code, out := ph.c.do("POST", "/api/pair/"+id+"/join", body, false); code != 400 {
			t.Fatalf("%s: %d %v", name, code, out)
		}
	}
	if code, _ := ph.c.do("POST", "/api/pair/not-an-id/join", map[string]any{"pubkey": rb(kemPubkeyLen), "device_name": "Phone", "mac": rb(32)}, false); code != 400 {
		t.Fatal("bad id")
	}
	// an accented name is fine
	if code, out := ph.c.do("POST", "/api/pair/"+id+"/join", map[string]any{"pubkey": rb(kemPubkeyLen), "device_name": "Téléphone de Zoë", "mac": rb(32)}, false); code != 200 {
		t.Fatalf("accented name: %d %v", code, out)
	}
	short := b64.EncodeToString(randBytes(pairBoxLen - 1))
	v2 := randBytes(pairBoxLen)
	v2[0] = 2
	for name, body := range map[string][2]string{
		"short box":   {short, claimHash(randBytes(32))},
		"old version": {b64.EncodeToString(v2), claimHash(randBytes(32))},
		"short hash":  {pairBox(), rb(16)},
	} {
		if code, out := approve(web, id, ab["auth"], body[0], body[1]); code != 400 {
			t.Fatalf("%s: %d %v", name, code, out)
		}
	}
	// before a phone joined there is nothing to allow
	id = startPair(t, web)
	code, out := approve(web, id, ab["auth"], pairBox(), claimHash(randBytes(32)))
	gone(t, "approve before a join", code, out)
}

// The limits: codes per session, joins, polls and claims per source.
func TestPairingIsRateLimited(t *testing.T) {
	e := newEnv(t)
	web, _ := e.setupAdmin("admin@x.org")
	for i := 0; i < pairStartsPerSession; i++ {
		startPair(t, web)
	}
	if code, _ := web.do("POST", "/api/pair/start", nil, true); code != 429 {
		t.Fatalf("start %d: %d", pairStartsPerSession+1, code)
	}
	ph := e.phone()
	for i := 0; i < pairJoinsPerSource; i++ {
		ph.join(randID())
	}
	if code, _ := ph.join(randID()); code != 429 {
		t.Fatalf("join %d: %d", pairJoinsPerSource+1, code)
	}
	for i := 0; i < pairClaimsPerSource; i++ {
		ph.c.do("POST", "/api/pair/"+randID()+"/claim", map[string]any{"claim": b64.EncodeToString(randBytes(32))}, false)
	}
	if code, _ := ph.c.do("POST", "/api/pair/"+randID()+"/claim", map[string]any{"claim": b64.EncodeToString(randBytes(32))}, false); code != 429 {
		t.Fatalf("claim %d: %d", pairClaimsPerSource+1, code)
	}
	for i := 0; i < pairPollsPerSource; i++ {
		ph.c.do("GET", "/api/pair/"+randID()+"/box", nil, false)
	}
	if code, _ := ph.c.do("GET", "/api/pair/"+randID()+"/box", nil, false); code != 429 {
		t.Fatalf("poll %d: %d", pairPollsPerSource+1, code)
	}
	// the server bounds how many it keeps at once
	e.app.pairs.mu.Lock()
	for i := 0; i < pairMax; i++ {
		id := randID()
		e.app.pairs.m[id] = &pairing{id: id, expires: time.Now().Add(time.Hour)}
	}
	e.app.pairs.mu.Unlock()
	e.app.pairStarts.clear(sessionHashOf(t, web))
	if code, _ := web.do("POST", "/api/pair/start", nil, true); code != 503 {
		t.Fatalf("start with the store full: %d", code)
	}
}
