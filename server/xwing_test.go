package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"golang.org/x/crypto/nacl/box"
)

// The version-3 blobs of docs/CRYPTO.md (sealed blobs, version 3), made with libsodium.
func xwingVectors(t *testing.T) map[string]string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "tools", "decrypt", "testdata", "xwing.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v map[string]string
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// keyOf is a wrapped key of n bytes with the version byte v (the rest random).
func keyOf(v byte, n int) string {
	b := randBytes(n)
	b[0] = v
	return b64.EncodeToString(b)
}

func (e *env) readyItemWithKey(c *client, key string) string {
	e.t.Helper()
	id := e.newItem(c, 10)
	c.put("/api/items/"+id+"/segments/0", randBytes(int(cipherLen(10))))
	// a version-2 key is no longer taken at finalize (sealedV2Retired): one stored by an earlier version, put in
	// place directly, with the bytes it counts as it did then
	up := key
	if sealedV2(key) {
		up = keyOf(1, wrappedLen)
	}
	if code, out := c.do("POST", "/api/items/"+id+"/finalize", map[string]any{"wrapped_item_key": up, "meta_enc": rb(80)}, true); code != 200 {
		e.t.Fatalf("finalize %d %v", code, out)
	}
	if up != key {
		if _, err := e.app.db.Exec(`UPDATE items SET wrapped_item_key=?, stored_bytes=stored_bytes+? WHERE id=?`, key, len(key)-len(up), id); err != nil {
			e.t.Fatal(err)
		}
	}
	return id
}

func storedKey(e *env, id string) (key string) {
	e.app.db.QueryRow(`SELECT wrapped_item_key FROM items WHERE id=?`, id).Scan(&key)
	return
}

func TestKEMPubkeyMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "app.db")
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{
		`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT)`,
		`CREATE TABLE items (id TEXT PRIMARY KEY)`,
		`CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
		`CREATE TABLE item_index (item_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, data_enc TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
		`CREATE TABLE invites (id TEXT)`,
		`CREATE TABLE revoked_sessions (id_hash TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
		`INSERT INTO users VALUES ('u1','a@x.org')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	for range 2 { // runs at every start
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	var k string
	if err := db.QueryRow(`SELECT kem_pubkey FROM users WHERE id='u1'`).Scan(&k); err != nil || k != "" {
		t.Fatalf("kem_pubkey of an existing account: %q %v", k, err)
	}
}

// kemProofFor answers a challenge for the X-Wing key as the account's device does: opens the secret with the
// account's private key (the bundle's) and MACs the key being set.
func (c *client) kemProofFor(b map[string]any, kem string) string {
	c.e.t.Helper()
	code, out := c.do("POST", "/api/me/kem-pubkey/challenge", nil, true)
	if code != 200 {
		c.e.t.Fatalf("kem challenge: %d %v", code, out)
	}
	sealed, _ := b64.DecodeString(out["challenge"].(string))
	pk, _ := b64.DecodeString(b["pubkey"].(string))
	priv, ok := accountKeys.Load(b["pubkey"].(string))
	if !ok {
		c.e.t.Fatal("no private key for this account")
	}
	secret, ok := box.OpenAnonymous(nil, sealed, (*[32]byte)(pk), priv.(*[32]byte))
	if !ok || len(secret) != 32 {
		c.e.t.Fatal("the challenge doesn't open with the account's key")
	}
	_, me := c.do("GET", "/api/me", nil, false)
	kp, _ := b64.DecodeString(kem)
	return b64.EncodeToString(possessionMACFor(labelKEMPossession, secret, me["user"].(map[string]any)["id"].(string), kp))
}

// setKEM sets the account's X-Wing key with the answer to a challenge.
func (c *client) setKEM(b map[string]any, kem string) (int, map[string]any) {
	c.e.t.Helper()
	p := c.kemProofFor(b, kem)
	return c.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": kem, "possession": p}, true)
}

func TestKEMPubkeyIsSetAndInTheBundle(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	if _, out := admin.do("GET", "/api/me", nil, false); out["kem_pubkey"] != "" {
		t.Fatalf("new account: kem_pubkey %v", out["kem_pubkey"])
	}
	v := xwingVectors(t)
	pk := v["kem_pubkey"]
	for _, bad := range []string{rb(kemPubkeyLen - 1), rb(kemPubkeyLen + 1), rb(32), "", "!!", pk + "="} {
		if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": bad}, true); code != 400 {
			t.Fatalf("key of %d chars: %d", len(bad), code)
		}
	}
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk, "other": 1}, true); code != 400 {
		t.Fatalf("unknown field: %d", code)
	}
	// signed out, and without the CSRF token, as every other change of the account
	if code, _ := e.client().do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk}, true); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk}, false); code != 403 {
		t.Fatalf("without CSRF: %d", code)
	}
	if code, _ := e.client().do("POST", "/api/me/kem-pubkey/challenge", nil, true); code != 401 {
		t.Fatalf("challenge signed out: %d", code)
	}
	// the session alone (a stolen one, or a 2.15.0 app) never sets a first key
	if code, out := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk}, true); code != 403 || out["code"] != "possession" {
		t.Fatalf("first key with the session alone: %d %v", code, out)
	}
	// nor with a wrong answer, an answer for another key, or one of another session
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk, "possession": b64.EncodeToString(randBytes(32))}, true); code != 403 {
		t.Fatalf("a made-up answer: %d", code)
	}
	forOther := admin.kemProofFor(ab, rb(kemPubkeyLen))
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk, "possession": forOther}, true); code != 403 {
		t.Fatalf("an answer for another key: %d", code)
	}
	other := e.login("admin@x.org", ab)
	stolen := other.kemProofFor(ab, pk)
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk, "possession": stolen}, true); code != 403 {
		t.Fatalf("another session's answer: %d", code)
	}
	if _, out := admin.do("GET", "/api/me", nil, false); out["kem_pubkey"] != "" {
		t.Fatalf("refused changes stored a key: %v", out["kem_pubkey"])
	}
	// an answer is used up by the PUT it comes with
	p := admin.kemProofFor(ab, pk)
	if code, out := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk, "possession": p}, true); code != 204 {
		t.Fatalf("set: %d %v", code, out)
	}
	if _, out := admin.do("GET", "/api/me", nil, false); out["kem_pubkey"] != pk || out["pubkey"] != ab["pubkey"] {
		t.Fatalf("/api/me after setting: %v", out["kem_pubkey"])
	}
	// and with a new sign-in
	if code, out := e.client().do("POST", "/api/auth/login", map[string]any{"email": "admin@x.org", "auth": ab["auth"]}, false); code != 200 || out["kem_pubkey"] != pk {
		t.Fatalf("login bundle: %d %v", code, out["kem_pubkey"])
	}
	// the same key again takes the session alone (an app setting it at every unlock) and changes nothing
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": pk}, true); code != 204 {
		t.Fatalf("the same key again: %d", code)
	}
	// replacing it: never with the session alone, nor with the answer used before
	repl := rb(kemPubkeyLen)
	for _, body := range []map[string]any{{"kem_pubkey": repl}, {"kem_pubkey": repl, "possession": p}} {
		if code, _ := admin.do("PUT", "/api/me/kem-pubkey", body, true); code != 403 {
			t.Fatalf("replace without a proof: %d", code)
		}
	}
	// with a wrong password: refused
	if code, _ := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": repl, "current_auth": rb(32)}, true); code != 403 && code != 401 {
		t.Fatalf("replace with a wrong password: %d", code)
	}
	if _, out := admin.do("GET", "/api/me", nil, false); out["kem_pubkey"] != pk {
		t.Fatal("replaced without a proof")
	}
	// with the possession answer (a device holding the master key correcting a wrong one)
	if code, out := admin.setKEM(ab, repl); code != 204 {
		t.Fatalf("replace with the answer: %d %v", code, out)
	}
	// or with the password
	back := rb(kemPubkeyLen)
	if code, out := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": back, "current_auth": ab["auth"]}, true); code != 204 {
		t.Fatalf("replace with the password: %d %v", code, out)
	}
	if _, out := admin.do("GET", "/api/me", nil, false); out["kem_pubkey"] != back {
		t.Fatal("not replaced")
	}
	// one account's key is its own
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	if _, out := bob.do("GET", "/api/me", nil, false); out["kem_pubkey"] != "" {
		t.Fatalf("bob sees %v", out["kem_pubkey"])
	}
}

// With two-step sign-in on, replacing the X-Wing key with the password also takes the second step.
func TestKEMPubkeyReplaceWithPasswordTakesTheSecondStep(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	if code, _ := admin.setKEM(ab, rb(kemPubkeyLen)); code != 204 {
		t.Fatal("first key")
	}
	e.pinClock()
	_, rc := e.enable2FA(admin, ab)
	repl := rb(kemPubkeyLen)
	if code, out := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": repl, "current_auth": ab["auth"]}, true); code != 403 || out["code"] != stepUpRequired {
		t.Fatalf("replaced with the password alone while two-step sign-in is on: %d %v", code, out)
	}
	if code, out := admin.do("PUT", "/api/me/kem-pubkey", map[string]any{"kem_pubkey": repl, "current_auth": ab["auth"], "code": rc[0]}, true); code != 204 {
		t.Fatalf("with the second step: %d %v", code, out)
	}
}

func TestFinalizeAndIndexTakeVersion3Blobs(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	v := xwingVectors(t)
	if raw, _ := b64.DecodeString(v["wrapped_item_key"]); len(raw) != sealedV3ItemKeyLen || raw[0] != 0x03 {
		t.Fatalf("vector item key: %d bytes", len(raw))
	}
	id := e.readyItemWithKey(admin, v["wrapped_item_key"])
	if storedKey(e, id) != v["wrapped_item_key"] {
		t.Fatal("v3 key not stored")
	}
	for _, n := range []int{sealedV3ItemKeyLen - 1, sealedV3ItemKeyLen + 1} {
		bad := e.newItem(admin, 10)
		admin.put("/api/items/"+bad+"/segments/0", randBytes(int(cipherLen(10))))
		if code, _ := admin.do("POST", "/api/items/"+bad+"/finalize", map[string]any{"wrapped_item_key": keyOf(3, n), "meta_enc": rb(80)}, true); code != 400 {
			t.Fatalf("key of %d bytes: %d", n, code)
		}
	}
	entry := v["index_entry"]
	if raw, _ := b64.DecodeString(entry); raw[0] != 0x03 || len(raw) <= 1+1120+24+16+16 {
		t.Fatalf("vector index entry: %d bytes", len(raw))
	}
	if code, out := admin.do("PUT", "/api/items/"+id+"/index", map[string]any{"data_enc": entry, "model": "laionb32/1"}, true); code != 200 {
		t.Fatalf("v3 index entry: %d %v", code, out)
	}
	_, out := admin.do("GET", "/api/index?since=0", nil, false)
	if es, _ := out["entries"].([]any); len(es) != 1 || es[0].(map[string]any)["data_enc"] != entry {
		t.Fatalf("index after v3 entry: %v", out)
	}
}

func TestRewrapReplacesASealedKey(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	sealed := keyOf(2, sealedItemKeyLen)
	id := e.readyItemWithKey(admin, sealed)
	newKey := keyOf(1, wrappedLen)
	rewrap := func(c *client, id, key string, csrf bool) (int, map[string]any) {
		return c.do("POST", "/api/items/"+id+"/rewrap", map[string]any{"wrapped_item_key": key}, csrf)
	}

	// what the new key must be: version 1, 73 bytes, or version 3, 1209 bytes
	for _, bad := range []string{keyOf(1, wrappedLen-1), keyOf(1, wrappedLen+1), keyOf(2, wrappedLen), keyOf(3, wrappedLen),
		keyOf(2, sealedItemKeyLen), keyOf(1, sealedV3ItemKeyLen), keyOf(2, sealedV3ItemKeyLen), keyOf(3, sealedV3ItemKeyLen-1),
		keyOf(3, sealedItemKeyLen), "", "!!"} {
		if code, _ := rewrap(admin, id, bad, true); code != 400 {
			t.Fatalf("new key %q...: %d", bad[:min(len(bad), 8)], code)
		}
	}
	// foreign and missing items look the same
	code1, out1 := rewrap(bob, id, newKey, true)
	code2, out2 := rewrap(admin, randID(), newKey, true)
	if code1 != 404 || code2 != 404 || out1["error"] != out2["error"] {
		t.Fatalf("foreign %d %v, missing %d %v", code1, out1, code2, out2)
	}
	if code, _ := rewrap(admin, "../x", newKey, true); code != 404 {
		t.Fatalf("bad id: %d", code)
	}
	// signed out or without the CSRF token
	if code, _ := rewrap(e.client(), id, newKey, true); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
	if code, _ := rewrap(admin, id, newKey, false); code != 403 {
		t.Fatalf("without CSRF: %d", code)
	}
	if storedKey(e, id) != sealed {
		t.Fatal("a refused rewrap changed the key")
	}

	// the other devices learn the new key from their change list
	cur := admin.cursorOf("/api/items")
	var before int64
	e.app.db.QueryRow(`SELECT stored_bytes FROM items WHERE id=?`, id).Scan(&before)
	if code, out := rewrap(admin, id, newKey, true); code != 204 {
		t.Fatalf("rewrap: %d %v", code, out)
	}
	if storedKey(e, id) != newKey {
		t.Fatal("key not replaced")
	}
	var after int64
	e.app.db.QueryRow(`SELECT stored_bytes FROM items WHERE id=?`, id).Scan(&after)
	if after != before-int64(len(sealed)-len(newKey)) {
		t.Fatalf("stored bytes %d -> %d", before, after)
	}
	r := admin.since("/api/items", cur)
	if !same(r.items, id) || r.raw["items"].([]any)[0].(map[string]any)["wrapped_item_key"] != newKey {
		t.Fatalf("change list after rewrap: %v", r.raw)
	}

	// a version-1 key is never replaced (again); a version-3 one only by version 1 (the uploading phone's own upload),
	// never by another version 3
	if code, out := rewrap(admin, id, keyOf(1, wrappedLen), true); code != 409 || out["error"] != "not_sealed" {
		t.Fatalf("second rewrap: %d %v", code, out)
	}
	v3key := xwingVectors(t)["wrapped_item_key"]
	v3 := e.readyItemWithKey(admin, v3key)
	if code, out := rewrap(admin, v3, keyOf(3, sealedV3ItemKeyLen), true); code != 409 || out["code"] != "not_sealed" {
		t.Fatalf("v3 by v3: %d %v", code, out)
	}
	if storedKey(e, v3) != v3key {
		t.Fatal("a refused rewrap changed the v3 key")
	}
	if code, out := rewrap(admin, v3, newKey, true); code != 204 {
		t.Fatalf("v3 by v1: %d %v", code, out)
	}
	if storedKey(e, v3) != newKey {
		t.Fatal("the v3 key wasn't replaced by version 1")
	}
	// nor an unfinished upload's
	up := e.newItem(admin, 10)
	if code, _ := rewrap(admin, up, newKey, true); code != 409 {
		t.Fatalf("unfinished upload: %d", code)
	}
}

// Any unlocked client moves a leftover version-2 key to version 3 (sealed to the X-Wing key): only a version-2 key, as
// for version 1, counted toward the storage limit, and the change reaches the other devices.
func TestRewrapToVersion3(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bob, _ := e.acceptInvite(e.invite(admin, "bob@x.org"))
	sealed := keyOf(2, sealedItemKeyLen)
	id := e.readyItemWithKey(bob, sealed)
	v3 := keyOf(3, sealedV3ItemKeyLen)
	rewrap := func(c *client, id, key string) (int, map[string]any) {
		return c.do("POST", "/api/items/"+id+"/rewrap", map[string]any{"wrapped_item_key": key}, true)
	}
	// someone else's item: as if missing
	if code, _ := rewrap(admin, id, v3); code != 404 {
		t.Fatalf("foreign: %d", code)
	}
	// over the storage limit: refused, nothing changed
	var used int64
	e.app.db.QueryRow(`SELECT used_bytes FROM users WHERE email='bob@x.org'`).Scan(&used)
	e.app.db.Exec(`UPDATE users SET quota_bytes=? WHERE email='bob@x.org'`, used+100)
	if code, _ := rewrap(bob, id, v3); code != 413 {
		t.Fatalf("over the limit: %d", code)
	}
	if storedKey(e, id) != sealed {
		t.Fatal("a refused rewrap changed the key")
	}
	e.app.db.Exec(`UPDATE users SET quota_bytes=0 WHERE email='bob@x.org'`)

	cur := bob.cursorOf("/api/items")
	var before int64
	e.app.db.QueryRow(`SELECT stored_bytes FROM items WHERE id=?`, id).Scan(&before)
	if code, out := rewrap(bob, id, v3); code != 204 {
		t.Fatalf("rewrap to v3: %d %v", code, out)
	}
	if storedKey(e, id) != v3 {
		t.Fatal("key not replaced")
	}
	var after int64
	e.app.db.QueryRow(`SELECT stored_bytes FROM items WHERE id=?`, id).Scan(&after)
	if after != before+int64(len(v3)-len(sealed)) {
		t.Fatalf("stored bytes %d -> %d", before, after)
	}
	r := bob.since("/api/items", cur)
	if !same(r.items, id) || r.raw["items"].([]any)[0].(map[string]any)["wrapped_item_key"] != v3 {
		t.Fatalf("change list after rewrap: %v", r.raw)
	}
	// a version-3 key is never sealed again as version 3; only version 1 (the uploading phone's own) replaces it
	if code, out := rewrap(bob, id, keyOf(3, sealedV3ItemKeyLen)); code != 409 || out["code"] != "not_sealed" {
		t.Fatalf("v3 after v3: %d %v", code, out)
	}
	if storedKey(e, id) != v3 {
		t.Fatal("the v3 key was replaced")
	}
	// version 1 is smaller: the storage counted goes down by the difference
	e.app.db.QueryRow(`SELECT stored_bytes FROM items WHERE id=?`, id).Scan(&before)
	if code, out := rewrap(bob, id, keyOf(1, wrappedLen)); code != 204 {
		t.Fatalf("v1 after v3: %d %v", code, out)
	}
	e.app.db.QueryRow(`SELECT stored_bytes FROM items WHERE id=?`, id).Scan(&after)
	if after != before-int64(len(v3)-len(keyOf(1, wrappedLen))) {
		t.Fatalf("stored bytes v3 -> v1: %d -> %d", before, after)
	}
}

// While an Android app too old for version 3 is signed in, a version-3 key is refused; version 1 (the uploading phone)
// is not.
func TestRewrapToVersion3WaitsForOldAndroidApps(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	sealed := keyOf(2, sealedItemKeyLen)
	id := e.readyItemWithKey(bob, sealed)
	phone := e.client()
	phone.hdr = map[string]string{"X-CF-Device": "Pixel 9 (Android app)"}
	if code, _ := phone.do("POST", "/api/auth/login", map[string]string{"email": "bob@x.org", "auth": bb["auth"].(string)}, false); code != 200 {
		t.Fatal("phone login")
	}
	if code, out := bob.do("POST", "/api/items/"+id+"/rewrap", map[string]any{"wrapped_item_key": keyOf(3, sealedV3ItemKeyLen)}, true); code != 409 || out["code"] != "old_android_apps" {
		t.Fatalf("v3 with an old app signed in: %d %v", code, out)
	}
	if storedKey(e, id) != sealed {
		t.Fatal("key replaced")
	}
	phone.hdr["X-CF-App"] = "2.16.0"
	phone.do("GET", "/api/me", nil, false)
	if code, out := bob.do("POST", "/api/items/"+id+"/rewrap", map[string]any{"wrapped_item_key": keyOf(3, sealedV3ItemKeyLen)}, true); code != 204 {
		t.Fatalf("v3 once the app is updated: %d %v", code, out)
	}
}

// The uploading phone (version 1) and another device (version 3) moving the same key at the same time: one wins and
// the other gets 409, or version 3 goes first and the phone's version 1 then replaces it (a version-3 key may become
// version 1); never anything else, and never version 3 over version 1.
func TestRewrapRaceOfVersion1AndVersion3(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	other := e.login("admin@x.org", ab) // another device of the same account
	for round := range 6 {
		id := e.readyItemWithKey(admin, keyOf(2, sealedItemKeyLen))
		k1, k3 := keyOf(1, wrappedLen), keyOf(3, sealedV3ItemKeyLen)
		var wg sync.WaitGroup
		codes := make([]int, 2)
		for i, c := range []struct {
			cl  *client
			key string
		}{{admin, k1}, {other, k3}} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				codes[i], _ = c.cl.do("POST", "/api/items/"+id+"/rewrap", map[string]any{"wrapped_item_key": c.key}, true)
			}()
		}
		wg.Wait()
		got := storedKey(e, id)
		if !((codes[0] == 204 && codes[1] == 409 && got == k1) || (codes[0] == 409 && codes[1] == 204 && got == k3) ||
			(codes[0] == 204 && codes[1] == 204 && got == k1)) {
			t.Fatalf("round %d: codes %v, key v%d", round, codes, func() byte { b, _ := b64.DecodeString(got); return b[0] }())
		}
	}
}

// The key is replaced only if it is still the one read: a change in between answers 409 and is kept.
func TestRewrapIsACompareAndSwap(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	id := e.readyItemWithKey(admin, keyOf(2, sealedItemKeyLen))
	between := keyOf(2, sealedItemKeyLen)
	defer func() { rewrapRead = func() {} }()
	rewrapRead = func() { e.app.db.Exec(`UPDATE items SET wrapped_item_key=? WHERE id=?`, between, id) }
	if code, out := admin.do("POST", "/api/items/"+id+"/rewrap", map[string]any{"wrapped_item_key": keyOf(1, wrappedLen)}, true); code != 409 || out["error"] == "not_sealed" {
		t.Fatalf("changed meanwhile: %d %v", code, out)
	}
	if storedKey(e, id) != between {
		t.Fatal("the change in between was overwritten")
	}
	rewrapRead = func() {}

	// many at once: exactly one wins
	id2 := e.readyItemWithKey(admin, keyOf(2, sealedItemKeyLen))
	var wg sync.WaitGroup
	var mu sync.Mutex
	codes := map[int]int{}
	keys := map[string]bool{}
	for range 8 {
		k := keyOf(1, wrappedLen)
		wg.Add(1)
		go func() {
			defer wg.Done()
			code, _ := admin.do("POST", "/api/items/"+id2+"/rewrap", map[string]any{"wrapped_item_key": k}, true)
			mu.Lock()
			codes[code]++
			if code == 204 {
				keys[k] = true
			}
			mu.Unlock()
		}()
	}
	wg.Wait()
	if codes[204] != 1 || codes[409] != 7 || !keys[storedKey(e, id2)] {
		t.Fatalf("concurrent rewraps: %v", codes)
	}
}

// A key set after the backup stays after a restore; one from the backup is kept when the replaced data has none.
func TestRestoreKeepsTheKEMPubkey(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("admin@x.org")
	bob, bb := e.acceptInvite(e.invite(admin, "bob@x.org"))
	kb := rb(kemPubkeyLen)
	if code, _ := bob.setKEM(bb, kb); code != 204 {
		t.Fatal(code)
	}
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	ka := rb(kemPubkeyLen)
	if code, _ := admin.setKEM(ab, ka); code != 204 {
		t.Fatal(code)
	}
	app2 := restoredApp(t, e)
	for email, want := range map[string]string{"admin@x.org": ka, "bob@x.org": kb} {
		u, err := app2.userByEmail(email)
		if err != nil || u.KEMPubkey != want {
			t.Fatalf("%s after the restore: %v", email, err)
		}
	}
}

// Version 2 (X25519 alone) is retired for new blobs: a new item key or index entry sealed that way is refused with
// sealed_v2_retired, and nothing is stored. Those stored before stay listed and served, and a version-2 item key can
// still be moved to version 1 or 3.
func TestNewVersion2BlobsAreRefused(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	admin.do("PUT", "/api/me/indexer", nil, true)
	id := e.newItem(admin, 10)
	admin.put("/api/items/"+id+"/segments/0", randBytes(int(cipherLen(10))))
	if code, out := admin.do("POST", "/api/items/"+id+"/finalize", map[string]any{"wrapped_item_key": keyOf(2, sealedItemKeyLen), "meta_enc": rb(80)}, true); code != 400 || out["code"] != "sealed_v2_retired" {
		t.Fatalf("v2 item key: %d %v", code, out)
	}
	// the upload stays open: finished with a version 3 key
	v := xwingVectors(t)
	if code, out := admin.do("POST", "/api/items/"+id+"/finalize", map[string]any{"wrapped_item_key": v["wrapped_item_key"], "meta_enc": rb(80)}, true); code != 200 {
		t.Fatalf("v3 after a refused v2: %d %v", code, out)
	}
	if code, out := admin.do("PUT", "/api/items/"+id+"/index", map[string]any{"data_enc": keyOf(2, 600), "model": "laionb32/1"}, true); code != 400 || out["code"] != "sealed_v2_retired" {
		t.Fatalf("v2 index entry: %d %v", code, out)
	}
	if _, out := admin.do("GET", "/api/index?since=0", nil, false); len(out["entries"].([]any)) != 0 {
		t.Fatalf("a refused entry was stored: %v", out)
	}
	if code, _ := admin.do("PUT", "/api/items/"+id+"/index", map[string]any{"data_enc": v["index_entry"], "model": "laionb32/1"}, true); code != 200 {
		t.Fatalf("v3 index entry: %d", code)
	}

	// stored before: still listed and served as they are, and the key can still move off version 2
	old := keyOf(2, sealedItemKeyLen)
	id2 := e.readyItemWithKey(admin, old)
	oldEntry := keyOf(2, 600)
	if _, err := e.app.db.Exec(`INSERT INTO item_index(item_id,user_id,model,data_enc,updated_at) SELECT ?,user_id,?,?,1 FROM items WHERE id=?`, id2, indexFamily, oldEntry, id2); err != nil {
		t.Fatal(err)
	}
	if _, out := admin.do("GET", "/api/items", nil, false); !strings.Contains(fmt.Sprint(out["items"]), old) {
		t.Fatal("the stored v2 key isn't listed")
	}
	if _, out := admin.do("GET", "/api/index?since=0", nil, false); !strings.Contains(fmt.Sprint(out["entries"]), oldEntry) {
		t.Fatalf("the stored v2 entry isn't served: %v", out)
	}
	if code, out := admin.do("POST", "/api/items/"+id2+"/rewrap", map[string]any{"wrapped_item_key": keyOf(1, wrappedLen)}, true); code != 204 {
		t.Fatalf("rewrap of a stored v2 key: %d %v", code, out)
	}
}

// A new account can bring its X-Wing public key with its key bundle (setup, invite), so the phone's background
// backup has one to seal to from the start; it is optional, and must have the right size.
func TestNewAccountBringsItsKEMPubkey(t *testing.T) {
	e := newEnv(t)
	pk := rb(kemPubkeyLen)
	c := e.client()
	if code, out := c.do("POST", "/api/setup", with(bundle(), "setup_token", e.knownSetupToken(), "email", "admin@x.org", "kem_pubkey", pk), false); code != 201 || out["kem_pubkey"] != pk {
		t.Fatalf("setup: %d %v", code, out["kem_pubkey"])
	}
	if _, out := c.do("GET", "/api/me", nil, false); out["kem_pubkey"] != pk {
		t.Fatalf("me after setup: %v", out["kem_pubkey"])
	}
	// an invite: of the wrong size refused (and the invite still usable), else kept
	tok := e.invite(c, "bob@x.org")
	if code, _ := e.client().do("POST", "/api/invites/"+tok+"/accept", with(bundle(), "kem_pubkey", rb(32)), false); code != 400 {
		t.Fatalf("short kem_pubkey: %d", code)
	}
	bob := e.client()
	pk2 := rb(kemPubkeyLen)
	if code, out := bob.do("POST", "/api/invites/"+tok+"/accept", with(bundle(), "kem_pubkey", pk2), false); code != 201 {
		t.Fatalf("accept: %d %v", code, out)
	}
	if _, out := bob.do("GET", "/api/me", nil, false); out["kem_pubkey"] != pk2 {
		t.Fatalf("me after accept: %v", out["kem_pubkey"])
	}
	// without it, as older clients send: "" until a client sets it
	carol, _ := e.acceptInvite(e.invite(c, "carol@x.org"))
	if _, out := carol.do("GET", "/api/me", nil, false); out["kem_pubkey"] != "" {
		t.Fatalf("carol: %v", out["kem_pubkey"])
	}
}
