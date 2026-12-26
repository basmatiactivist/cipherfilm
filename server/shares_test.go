package main

import (
	"crypto/ed25519"
	"crypto/mldsa"
	"database/sql"
	"encoding/hex"
	"fmt"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/nacl/box"
)

// ---- test helpers: a client's signing key, published sharing keys, a model of a share whose roster the tests sign ----

type signer struct {
	ed  ed25519.PrivateKey
	ml  *mldsa.PrivateKey
	pub []byte
}

func newSigner(t testing.TB) *signer {
	t.Helper()
	ed := ed25519.NewKeyFromSeed(randBytes(32))
	ml, err := mldsa.NewPrivateKey(mldsa.MLDSA44(), randBytes(32))
	if err != nil {
		t.Fatal(err)
	}
	pub := append([]byte{1}, ed.Public().(ed25519.PublicKey)...)
	return &signer{ed: ed, ml: ml, pub: append(pub, ml.PublicKey().Bytes()...)}
}

// sign makes the hybrid signature of §2.2 (the tests sign; the server only verifies).
func (s *signer) sign(label string, p []byte) []byte {
	m := append(append([]byte(label), 0), p...)
	ms, err := s.ml.Sign(nil, m, &mldsa.Options{Context: mldsaContext})
	if err != nil {
		panic(err)
	}
	return append(append([]byte{1}, ed25519.Sign(s.ed, m)...), ms...)
}

type sharer struct {
	e         *env
	c         *client
	b         map[string]any
	id, email string
	sg        *signer
	kem       []byte
}

// publish gives a signed-in account an X-Wing key and a published signing key with its identity statement.
func (e *env) publish(c *client, b map[string]any, email string) *sharer {
	e.t.Helper()
	kem := randBytes(kemPubkeyLen)
	if code, out := c.setKEM(b, b64.EncodeToString(kem)); code != 204 {
		e.t.Fatalf("kem key: %d %v", code, out)
	}
	s := &sharer{e: e, c: c, b: b, id: e.userID(email), email: email, sg: newSigner(e.t), kem: kem}
	if code, out := c.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg, "possession", s.proof(s.sg)), true); code != 204 {
		e.t.Fatalf("sig key: %d %v", code, out)
	}
	// the sharing rules, accepted once before sharing (safety.go)
	if code, out := c.do("POST", "/api/me/sharing/rules", map[string]any{"version": sharingRulesVersion}, true); code != 204 {
		e.t.Fatalf("rules: %d %v", code, out)
	}
	return s
}

// proof answers a possession challenge as the account's device does: opens the secret with the account's private key
// and MACs the signing key being published.
func (s *sharer) proof(sg *signer) string {
	s.e.t.Helper()
	code, out := s.c.do("POST", "/api/me/sig-pubkey/challenge", nil, true)
	if code != 200 {
		s.e.t.Fatalf("challenge: %d %v", code, out)
	}
	sealed, _ := b64.DecodeString(out["challenge"].(string))
	pk, _ := b64.DecodeString(s.b["pubkey"].(string))
	priv, ok := accountKeys.Load(s.b["pubkey"].(string))
	if !ok {
		s.e.t.Fatal("no private key for this account")
	}
	secret, ok := box.OpenAnonymous(nil, sealed, (*[32]byte)(pk), priv.(*[32]byte))
	if !ok {
		s.e.t.Fatal("the challenge doesn't open with the account's key")
	}
	return b64.EncodeToString(possessionMAC(secret, s.id, sg.pub))
}

func (s *sharer) keyBody(sg *signer, kv ...any) map[string]any {
	pub, _ := b64.DecodeString(s.b["pubkey"].(string))
	sig := sg.sign(labelIdentity, identityPayload(s.id, s.email, sg.pub, pub, s.kem))
	return with(map[string]any{"sig_pubkey": b64.EncodeToString(sg.pub), "identity_sig": b64.EncodeToString(sig)}, kv...)
}

// sharingEnv: an administrator who owns shares, and n more people, all with published keys.
func sharingEnv(t *testing.T, n int) (*env, []*sharer) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("owner@x.org")
	out := []*sharer{e.publish(admin, ab, "owner@x.org")}
	for i := 1; i <= n; i++ {
		email := fmt.Sprintf("m%d@x.org", i)
		c, b := e.acceptInvite(e.invite(admin, email))
		out = append(out, e.publish(c, b, email))
	}
	return e, out
}

type mMember struct {
	fp    [32]byte
	grant string
	role  byte
}

type mLink struct {
	wrapped string
	expires int64
	pw      bool
}

// mShare is what the owner's device knows of a share: enough to sign the next roster.
type mShare struct {
	e        *env
	owner    *sharer
	id, kind string
	epoch    uint32
	seq      uint64
	name     string
	members  map[string]*mMember
	links    map[string]*mLink
	rot      string // the rotation id of the last start
}

func (m *mShare) clone() *mShare {
	n := *m
	n.members, n.links = map[string]*mMember{}, map[string]*mLink{}
	for k, v := range m.members {
		x := *v
		n.members[k] = &x
	}
	for k, v := range m.links {
		x := *v
		n.links[k] = &x
	}
	return &n
}

func (m *mShare) payload() []byte {
	name, _ := b64.DecodeString(m.name)
	r := &roster{ShareID: m.id, OwnerID: m.owner.id, Kind: kindByte(m.kind), Seq: m.seq, Epoch: m.epoch, NameHash: hashB(name)}
	for uid, x := range m.members {
		g, _ := b64.DecodeString(x.grant)
		r.Members = append(r.Members, rosterMember{UserID: uid, FP: x.fp, GrantHash: hashB(g), Role: x.role})
	}
	sort.Slice(r.Members, func(i, j int) bool { return r.Members[i].UserID < r.Members[j].UserID })
	for lid, x := range m.links {
		k, _ := b64.DecodeString(x.wrapped)
		hp := byte(0)
		if x.pw {
			hp = 1
		}
		r.Links = append(r.Links, rosterLink{LinkID: lid, KeyHash: hashB(k), ExpiresAt: uint64(x.expires), HasPassword: hp})
	}
	sort.Slice(r.Links, func(i, j int) bool { return r.Links[i].LinkID < r.Links[j].LinkID })
	return r.encode()
}

// signed is the roster of the model's state, signed by sg (the owner's key unless a test says otherwise).
func (m *mShare) signedBy(sg *signer) map[string]any {
	p := m.payload()
	return map[string]any{"roster": b64.EncodeToString(p), "roster_sig": b64.EncodeToString(sg.sign(labelRoster, p))}
}

func (m *mShare) signed() map[string]any { return m.signedBy(m.owner.sg) }

func newGrant() string { return b64.EncodeToString(append([]byte{0x03}, randBytes(grantLen-1)...)) }

// newShare shares a new album of the owner (or makes a selection), with no members and no links.
func (e *env) newShare(o *sharer, kind string) *mShare {
	e.t.Helper()
	m := &mShare{e: e, owner: o, id: randID(), kind: kind, epoch: 1, seq: 1, name: rb(60), members: map[string]*mMember{}, links: map[string]*mLink{}}
	if kind == "album" {
		if code, _ := o.c.do("POST", "/api/albums", map[string]any{"id": m.id, "name_enc": rb(60)}, true); code != 201 {
			e.t.Fatalf("album: %d", code)
		}
	}
	body := with(m.signed(), "id", m.id, "kind", kind, "name_enc", m.name, "owner_wrap", rb(wrappedLen))
	if code, out := o.c.do("POST", "/api/shares", body, true); code != 201 {
		e.t.Fatalf("share: %d %v", code, out)
	}
	return m
}

func (m *mShare) path(rest string) string { return "/api/shares/" + m.id + rest }

// invite invites s with the role; the model follows only when the server took it.
func (m *mShare) invite(s *sharer, role byte) (int, map[string]any) {
	m.e.t.Helper()
	n := m.clone()
	n.seq++
	g := newGrant()
	n.members[s.id] = &mMember{fp: fingerprint(s.sg.pub), grant: g, role: role}
	code, out := m.owner.c.do("POST", m.path("/members"), with(n.signed(), "user_id", s.id, "grant", g), true)
	if code == 201 {
		*m = *n
	}
	return code, out
}

// join invites s and s accepts.
func (m *mShare) join(s *sharer, role byte) {
	m.e.t.Helper()
	if code, out := m.invite(s, role); code != 201 {
		m.e.t.Fatalf("invite: %d %v", code, out)
	}
	if code, out := s.c.do("POST", m.path("/accept"), nil, true); code != 200 {
		m.e.t.Fatalf("accept: %d %v", code, out)
	}
}

func (m *mShare) remove(uid string) (int, map[string]any) {
	m.e.t.Helper()
	n := m.clone()
	n.seq++
	delete(n.members, uid)
	code, out := m.owner.c.do("DELETE", m.path("/members/"+uid), n.signed(), true)
	if code == 200 {
		*m = *n
	}
	return code, out
}

// leave: s leaves on their own; the stored roster stays as it was (the owner signs the next one).
func (m *mShare) leave(s *sharer) int {
	m.e.t.Helper()
	code, _ := s.c.do("DELETE", m.path("/members/"+s.id), nil, true)
	if code == 200 {
		delete(m.members, s.id)
	}
	return code
}

func shareItem(id string, orig int) map[string]any {
	return map[string]any{"id": id, "key_wrap": rb(wrappedLen), "meta_enc": rb(300), "orig": orig}
}

func (m *mShare) add(s *sharer, orig int, ids ...string) (int, map[string]any) {
	m.e.t.Helper()
	items := []map[string]any{}
	for _, id := range ids {
		items = append(items, shareItem(id, orig))
	}
	return s.c.do("PUT", m.path("/items"), map[string]any{"epoch": m.epoch, "items": items}, true)
}

// items lists the share's photos for s (whole list, all pages).
func (m *mShare) items(s *sharer) (map[string]map[string]any, string) {
	m.e.t.Helper()
	out := map[string]map[string]any{}
	after, cursor := "", ""
	for {
		code, page := s.c.do("GET", m.path("/items?after="+url.QueryEscape(after)), nil, false)
		if code != 200 {
			m.e.t.Fatalf("items: %d %v", code, page)
		}
		for _, x := range page["items"].([]any) {
			it := x.(map[string]any)
			out[it["id"].(string)] = it
		}
		if cursor == "" {
			cursor = page["cursor"].(string)
		}
		if after = page["next"].(string); after == "" {
			return out, cursor
		}
	}
}

// rotate makes the next epoch as the owner's device does: start, every row wrapped again, commit.
func (m *mShare) rotate() {
	m.e.t.Helper()
	if code, out := m.start(); code != 200 {
		m.e.t.Fatalf("rotate: %d %v", code, out)
	}
	rows, _ := m.items(m.owner)
	for {
		var items []map[string]any
		for id := range rows {
			items = append(items, map[string]any{"id": id, "key_wrap": rb(wrappedLen)})
		}
		if len(items) > 0 {
			if code, out := m.wrapRows(items); code != 200 {
				m.e.t.Fatalf("rotate items: %d %v", code, out)
			}
		}
		code, out := m.commit()
		if code == 200 {
			return
		}
		if code != 409 || out["code"] != "missing" {
			m.e.t.Fatalf("commit: %d %v", code, out)
		}
		rows = map[string]map[string]any{}
		for _, id := range out["missing"].([]any) {
			rows[id.(string)] = nil
		}
	}
}

// start begins the next epoch and keeps its rotation id.
func (m *mShare) start() (int, map[string]any) {
	code, out := m.owner.c.do("POST", m.path("/rotate"), map[string]any{"epoch": m.epoch + 1}, true)
	if code == 200 {
		m.rot, _ = out["rotation"].(string)
	}
	return code, out
}

// wrapRows sends new wraps for the epoch under way, with the rotation id of the last start.
func (m *mShare) wrapRows(items any) (int, map[string]any) {
	return m.owner.c.do("PUT", m.path("/rotate/items"), map[string]any{"epoch": m.epoch + 1, "rotation": m.rot, "items": items}, true)
}

func (m *mShare) wrapOne(id string) (int, map[string]any) {
	return m.wrapRows([]any{map[string]any{"id": id, "key_wrap": rb(wrappedLen)}})
}

func (m *mShare) commit() (int, map[string]any) {
	n := m.clone()
	n.seq++
	n.epoch++
	n.name = rb(60)
	grants, links := map[string]string{}, map[string]string{}
	for uid, x := range n.members {
		x.grant = newGrant()
		grants[uid] = x.grant
	}
	for lid, x := range n.links {
		x.wrapped = rb(wrappedLen)
		links[lid] = x.wrapped
	}
	code, out := m.owner.c.do("POST", m.path("/rotate/commit"), with(n.signed(), "epoch", n.epoch, "rotation", m.rot, "name_enc", n.name, "owner_wrap", rb(wrappedLen),
		"grants", grants, "links", links), true)
	if code == 200 {
		*m = *n
	}
	return code, out
}

func (e *env) shareRow(id string) *shareRow {
	e.t.Helper()
	sh, err := loadShare(e.app.db, id)
	if err != nil {
		e.t.Fatal(err)
	}
	return sh
}

func keysOf(m map[string]any) string {
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return strings.Join(ks, ",")
}

func (e *env) readyItemThumb(c *client) string {
	id := e.newItem(c, 10)
	c.put("/api/items/"+id+"/segments/0", randBytes(int(cipherLen(10))))
	if code, _ := c.put("/api/items/"+id+"/thumb", randBytes(200)); code != 200 {
		e.t.Fatalf("thumb %d", code)
	}
	if code, _ := c.do("POST", "/api/items/"+id+"/finalize", finalizeBody(), true); code != 200 {
		e.t.Fatalf("finalize %d", code)
	}
	return id
}

// ---- the formats ----

func TestRosterRoundTripAndStrictParse(t *testing.T) {
	r := &roster{ShareID: randID(), OwnerID: randID(), Kind: rosterAlbum, Seq: 7, Epoch: 3, NameHash: hashB([]byte("n")),
		Members: []rosterMember{{UserID: "0" + randID()[1:], Role: roleView}, {UserID: "f" + randID()[1:], Role: roleAdd}},
		Links:   []rosterLink{{LinkID: randID(), ExpiresAt: 99, HasPassword: 1}}}
	p := r.encode()
	if len(p) != 16+16+1+8+4+32+2+2*81+2+57 {
		t.Fatalf("length %d", len(p))
	}
	got, err := parseRoster(p)
	if err != nil || got.Seq != 7 || got.Epoch != 3 || len(got.Members) != 2 || got.Members[1].Role != roleAdd || got.Links[0].ExpiresAt != 99 {
		t.Fatalf("round trip: %+v %v", got, err)
	}
	bad := func(name string, mut func(*roster)) {
		x := *r
		x.Members = append([]rosterMember(nil), r.Members...)
		x.Links = append([]rosterLink(nil), r.Links...)
		mut(&x)
		if _, err := parseRoster(x.encode()); err == nil {
			t.Fatalf("%s accepted", name)
		}
	}
	bad("kind", func(x *roster) { x.Kind = 3 })
	bad("role", func(x *roster) { x.Members[0].Role = 0 })
	bad("order", func(x *roster) { x.Members[0], x.Members[1] = x.Members[1], x.Members[0] })
	bad("duplicate", func(x *roster) { x.Members[1] = x.Members[0] })
	bad("password flag", func(x *roster) { x.Links[0].HasPassword = 2 })
	if _, err := parseRoster(append(p, 0)); err == nil {
		t.Fatal("trailing byte accepted")
	}
	if _, err := parseRoster(p[:len(p)-1]); err == nil {
		t.Fatal("short roster accepted")
	}
}

func TestHybridSignatureNeedsBothParts(t *testing.T) {
	s := newSigner(t)
	p := []byte("payload")
	sig := s.sign(labelRoster, p)
	if !verifyHybrid(s.pub, labelRoster, p, sig) {
		t.Fatal("a good signature fails")
	}
	for name, mut := range map[string]func([]byte){
		"Ed25519 part": func(b []byte) { b[10] ^= 1 },
		"ML-DSA part":  func(b []byte) { b[100] ^= 1 },
		"version":      func(b []byte) { b[0] = 2 },
	} {
		b := append([]byte(nil), sig...)
		mut(b)
		if verifyHybrid(s.pub, labelRoster, p, b) {
			t.Fatalf("a flipped %s verifies", name)
		}
	}
	if verifyHybrid(s.pub, labelIdentity, p, sig) {
		t.Fatal("another label verifies")
	}
	if verifyHybrid(newSigner(t).pub, labelRoster, p, sig) {
		t.Fatal("another key verifies")
	}
	// each half alone: a key with the right Ed25519 half and another ML-DSA half, and the other way round
	o := newSigner(t)
	mixed := append(append([]byte{1}, s.pub[1:33]...), o.pub[33:]...)
	if verifyHybrid(mixed, labelRoster, p, sig) {
		t.Fatal("the Ed25519 part alone verifies")
	}
	mixed = append(append([]byte{1}, o.pub[1:33]...), s.pub[33:]...)
	if verifyHybrid(mixed, labelRoster, p, sig) {
		t.Fatal("the ML-DSA part alone verifies")
	}
	// ML-DSA with another context
	m := append(append([]byte(labelRoster), 0), p...)
	ms, _ := s.ml.Sign(nil, m, &mldsa.Options{Context: "other"})
	if verifyHybrid(s.pub, labelRoster, p, append(append([]byte{1}, ed25519.Sign(s.ed, m)...), ms...)) {
		t.Fatal("another ML-DSA context verifies")
	}
}

// ---- keys ----

func TestSigPubkey(t *testing.T) {
	e := newEnv(t)
	admin, ab := e.setupAdmin("owner@x.org")
	s := &sharer{e: e, c: admin, b: ab, id: e.userID("owner@x.org"), email: "owner@x.org", sg: newSigner(t), kem: randBytes(kemPubkeyLen)}
	if _, out := admin.do("GET", "/api/me", nil, false); out["sig_pubkey"] != "" || out["identity_sig"] != "" || out["sharing"] != true {
		t.Fatalf("/api/me before: %v %v %v", out["sig_pubkey"], out["identity_sig"], out["sharing"])
	}
	// no X-Wing key yet
	if code, _ := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg), true); code != 400 {
		t.Fatalf("without a kem key: %d", code)
	}
	admin.setKEM(ab, b64.EncodeToString(s.kem))
	// a statement that doesn't verify: signed by another key, over another e-mail, a flipped byte
	other := newSigner(t)
	wrong := s.keyBody(other)
	wrong["sig_pubkey"] = b64.EncodeToString(s.sg.pub)
	if code, _ := admin.do("PUT", "/api/me/sig-pubkey", wrong, true); code != 400 {
		t.Fatalf("bad signature: %d", code)
	}
	s2 := *s
	s2.email = "other@x.org"
	if code, _ := admin.do("PUT", "/api/me/sig-pubkey", s2.keyBody(s.sg), true); code != 400 {
		t.Fatalf("another e-mail: %d", code)
	}
	if code, _ := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg), false); code != 403 {
		t.Fatalf("without CSRF: %d", code)
	}
	// a first key: only with the answer to a challenge the account's private key opens (a stolen session has none)
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg), true); code != 403 || out["code"] != "possession" {
		t.Fatalf("first key without possession: %d %v", code, out)
	}
	admin.do("POST", "/api/me/sig-pubkey/challenge", nil, true)
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg, "possession", rb(32)), true); code != 403 || out["code"] != "possession" {
		t.Fatalf("first key with a guessed answer: %d %v", code, out)
	}
	answer := s.proof(s.sg)
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(other, "possession", answer), true); code != 403 || out["code"] != "possession" {
		t.Fatalf("an answer for another key: %d %v", code, out)
	}
	answer = s.proof(s.sg)
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg, "possession", answer), true); code != 204 {
		t.Fatalf("set: %d %v", code, out)
	}
	if code, _ := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg), true); code != 204 {
		t.Fatalf("same again: %d", code)
	}
	_, me := admin.do("GET", "/api/me", nil, false)
	if me["sig_pubkey"] != b64.EncodeToString(s.sg.pub) || me["identity_sig"] == "" {
		t.Fatalf("/api/me: %v", me["sig_pubkey"])
	}
	// a different key: refused without the password, refused with a wrong one, taken with the right one and logged
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(other), true); code != 409 || out["code"] != "sig_key_set" {
		t.Fatalf("replace without proof: %d %v", code, out)
	}
	if code, _ := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(other, "current_auth", rb(32)), true); code != 403 {
		t.Fatalf("replace with a wrong password: %d", code)
	}
	if _, me := admin.do("GET", "/api/me", nil, false); me["sig_pubkey"] != b64.EncodeToString(s.sg.pub) {
		t.Fatal("replaced without the password")
	}
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(other, "current_auth", ab["auth"]), true); code != 204 {
		t.Fatalf("replace with proof: %d %v", code, out)
	}
	if _, me := admin.do("GET", "/api/me", nil, false); me["sig_pubkey"] != b64.EncodeToString(other.pub) {
		t.Fatal("not replaced")
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='changed their sharing key' AND actor='owner@x.org' AND ` + selfService).Scan(&n)
	if n != 1 {
		t.Fatalf("activity log entries: %d", n)
	}
	// with two-step sign-in on, the second step too
	e.pinClock()
	e.enable2FA(admin, ab)
	if code, out := admin.do("PUT", "/api/me/sig-pubkey", s.keyBody(s.sg, "current_auth", ab["auth"]), true); code != 403 || out["code"] != stepUpRequired {
		t.Fatalf("replace without the second step: %d %v", code, out)
	}
}

func TestLookup(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	code, out := owner.c.do("GET", "/api/users/lookup?email=M1@x.org", nil, false)
	if code != 200 || out["user_id"] != m1.id || out["sig_pubkey"] != b64.EncodeToString(m1.sg.pub) || out["kem_pubkey"] != b64.EncodeToString(m1.kem) ||
		keysOf(out) != "email,identity_sig,kem_pubkey,pubkey,sig_pubkey,user_id" {
		t.Fatalf("lookup: %d %v", code, keysOf(out))
	}
	// 404 alike: no account, oneself, no sharing key, disabled
	c, _ := e.acceptInvite(e.invite(owner.c, "nokey@x.org"))
	_ = c
	for _, q := range []string{"nobody@x.org", "owner@x.org", "nokey@x.org"} {
		if code, _ := owner.c.do("GET", "/api/users/lookup?email="+q, nil, false); code != 404 {
			t.Fatalf("%s: %d", q, code)
		}
	}
	owner.c.do("PATCH", "/api/admin/users/"+m1.id, map[string]any{"status": "disabled"}, true)
	if code, _ := owner.c.do("GET", "/api/users/lookup?email=m1@x.org", nil, false); code != 404 {
		t.Fatalf("disabled: %d", code)
	}
	if code, _ := e.client().do("GET", "/api/users/lookup?email=m1@x.org", nil, false); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
	// 30 per session per 15 minutes, found or not
	for i := 0; i < lookupsPerWindow; i++ {
		owner.c.do("GET", "/api/users/lookup?email=nobody@x.org", nil, false)
	}
	if code, _ := owner.c.do("GET", "/api/users/lookup?email=nobody@x.org", nil, false); code != 429 {
		t.Fatalf("over the limit: %d", code)
	}
}

// ---- migration and old clients ----

func TestSharingMigrationRunsTwiceAndKeepsOldData(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "app.db")
	for range 3 { // every start
		db, err := openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO users(id,email,role,kdf,auth_hash,pubkey,wrapped_master_pw,wrapped_master_recovery,wrapped_privkey,recovery_hash,created_at)
			VALUES (lower(hex(randomblob(16))), lower(hex(randomblob(4)))||'@x.org','user','{}','','','','','','',1)`); err != nil {
			t.Fatal(err)
		}
		db.Close()
	}
	db, _ := openDB(path)
	defer db.Close()
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM users WHERE sig_pubkey='' AND identity_sig='' AND sharing_off=0`).Scan(&n)
	if n != 3 {
		t.Fatalf("users: %d", n)
	}
	for _, tbl := range []string{"shares", "share_members", "share_items", "share_tombstones", "share_links"} {
		if _, err := db.Exec(`SELECT COUNT(*) FROM ` + tbl); err != nil {
			t.Fatal(tbl, err)
		}
	}
}

// The owner's album list (what a 2.15.0 app reads) holds the owner's own photos only, under the private name, also
// with a member's photos in the share; an account without shares sees the same answers as before.
func TestOwnersAlbumUnchangedByTheShare(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	mine := e.readyItem(owner.c)
	theirs := e.readyItem(m1.c)
	m := e.newShare(owner, "album")
	owner.c.do("PUT", "/api/albums/"+m.id+"/items", map[string]any{"item_ids": []string{mine}}, true)
	m.join(m1, roleAdd)
	if code, out := m.add(owner, 1, mine); code != 200 {
		t.Fatalf("owner adds: %d %v", code, out)
	}
	if code, out := m.add(m1, 1, theirs); code != 200 {
		t.Fatalf("member adds: %d %v", code, out)
	}
	_, list := owner.c.do("GET", "/api/albums", nil, false)
	albums := list["albums"].([]any)
	if len(albums) != 1 || keysOf(list) != "albums,cursor" {
		t.Fatalf("albums: %v", list)
	}
	al := albums[0].(map[string]any)
	if ids := al["item_ids"].([]any); len(ids) != 1 || ids[0] != mine || keysOf(al) != "created_at,id,item_ids,name_enc" {
		t.Fatalf("the owner's album: %v", al)
	}
	got, err := e.app.albumsOf(owner.id, false, 0, 0)
	if err != nil || len(got) != 1 || len(got[0].ItemIDs) != 1 {
		t.Fatalf("albumsOf: %v %v", got, err)
	}
	// the member's library and albums: as before, nothing of the share
	if _, l := m1.c.do("GET", "/api/albums", nil, false); len(l["albums"].([]any)) != 0 {
		t.Fatalf("member's albums: %v", l)
	}
	_, items := m1.c.do("GET", "/api/items", nil, false)
	if is := items["items"].([]any); len(is) != 1 || is[0].(map[string]any)["id"] != theirs {
		t.Fatalf("member's library: %v", items)
	}
	// /api/me: the same as before plus the sharing fields
	_, me := m1.c.do("GET", "/api/me", nil, false)
	for _, k := range []string{"sig_pubkey", "identity_sig", "sharing"} {
		if _, ok := me[k]; !ok {
			t.Fatalf("/api/me lacks %s", k)
		}
	}
}

// ---- authorization ----

func TestShareRoutesNeedOwnerOrMember(t *testing.T) {
	e, p := sharingEnv(t, 3)
	owner, joined, invited, stranger := p[0], p[1], p[2], p[3]
	ownItem := e.readyItemThumb(owner.c)
	joinedItem := e.readyItemThumb(joined.c)
	m := e.newShare(owner, "album")
	m.join(joined, roleAdd)
	if code, _ := m.invite(invited, roleAdd); code != 201 {
		t.Fatal("invite")
	}
	m.add(owner, 1, ownItem)
	m.add(joined, 1, joinedItem)
	gets := []string{"/items", "/items/" + ownItem + "/thumb", "/items/" + ownItem + "/preview", "/items/" + ownItem + "/segments/0"}
	for _, who := range []*sharer{stranger, invited} {
		for _, g := range gets {
			if code, _ := who.c.do("GET", m.path(g), nil, false); code != 404 {
				t.Fatalf("%s GET %s: %d", who.email, g, code)
			}
		}
		if code, _ := who.c.do("POST", m.path("/thumbs"), map[string]any{"item_ids": []string{ownItem}}, true); code != 404 {
			t.Fatalf("%s thumbs: %d", who.email, code)
		}
		if code, _ := m.add(who, 1, e.readyItem(who.c)); code != 404 {
			t.Fatalf("%s adds: %d", who.email, code)
		}
		if code, _ := who.c.do("DELETE", m.path("/items/"+ownItem), nil, true); code != 404 {
			t.Fatalf("%s removes: %d", who.email, code)
		}
	}
	// a stranger isn't told the share exists anywhere
	for _, rt := range []struct{ method, path string }{
		{"POST", "/accept"}, {"PATCH", ""}, {"DELETE", ""}, {"POST", "/members"}, {"DELETE", "/members/" + joined.id},
		{"POST", "/rotate"}, {"GET", "/rotate/items"}, {"PUT", "/rotate/items"}, {"POST", "/rotate/commit"}, {"POST", "/links"},
	} {
		if code, _ := stranger.c.do(rt.method, m.path(rt.path), map[string]any{}, true); code != 404 && code != 400 {
			t.Fatalf("stranger %s %s: %d", rt.method, rt.path, code)
		}
	}
	// owner-only routes for a member: 404
	for _, rt := range []struct{ method, path string }{{"DELETE", ""}, {"POST", "/rotate"}, {"DELETE", "/members/" + invited.id}} {
		body := map[string]any{"epoch": m.epoch + 1}
		if rt.path != "/rotate" {
			body = nil
		}
		if code, _ := joined.c.do(rt.method, m.path(rt.path), body, true); code != 404 {
			t.Fatalf("member %s %s: %d", rt.method, rt.path, code)
		}
	}
	// the invitation is listed with the grant, the photos aren't
	_, l := invited.c.do("GET", "/api/shares", nil, false)
	sh := l["shares"].([]any)[0].(map[string]any)
	if sh["state"] != "invited" || sh["key"] != m.members[invited.id].grant || sh["links"] != nil || sh["needs_rotation"] != nil {
		t.Fatalf("invitation: %v", sh)
	}
	// someone else's item can't be added; a member can't take out the owner's photo, the owner can take out theirs
	if code, _ := m.add(joined, 1, ownItem); code != 404 {
		t.Fatalf("someone else's item: %d", code)
	}
	if code, _ := joined.c.do("DELETE", m.path("/items/"+ownItem), nil, true); code != 404 {
		t.Fatalf("member removes the owner's photo: %d", code)
	}
	if rows, _ := m.items(joined); len(rows) != 2 {
		t.Fatalf("rows: %v", rows)
	}
	if code, _ := owner.c.do("DELETE", m.path("/items/"+joinedItem), nil, true); code != 200 {
		t.Fatalf("owner removes a member's photo: %d", code)
	}
	if code, _ := m.add(joined, 1, joinedItem); code != 200 {
		t.Fatal("re-add")
	}
	if code, _ := joined.c.do("DELETE", m.path("/items/"+joinedItem), nil, true); code != 200 {
		t.Fatalf("member removes their own: %d", code)
	}
	// still in the member's library
	if code, _ := joined.c.getRaw("/api/items/" + joinedItem + "/thumb"); code != 200 {
		t.Fatalf("taken out of the share deleted the photo: %d", code)
	}
	// a removed member: nothing at once
	m.remove(joined.id)
	if code, _ := joined.c.do("GET", m.path("/items"), nil, false); code != 404 {
		t.Fatalf("removed member lists: %d", code)
	}
	if code, _ := joined.c.getRaw(m.path("/items/" + ownItem + "/thumb")); code != 404 {
		t.Fatalf("removed member fetches: %d", code)
	}
}

func TestOnlyOwnFinishedUntrashedItemsAndOriginals(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, member, viewer := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	m.join(viewer, roleView)
	unfinished := e.newItem(member.c, 10)
	trashed := e.readyItem(member.c)
	member.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{trashed}}, true)
	for name, id := range map[string]string{"unfinished": unfinished, "trashed": trashed, "unknown": randID()} {
		if code, _ := m.add(member, 1, id); code != 404 {
			t.Fatalf("%s: %d", name, code)
		}
	}
	// bad rows
	good := e.readyItem(member.c)
	for name, it := range map[string]map[string]any{
		"short wrap": with(shareItem(good, 1), "key_wrap", rb(40)),
		"orig 2":     with(shareItem(good, 1), "orig", 2),
		"no orig":    {"id": good, "key_wrap": rb(wrappedLen), "meta_enc": rb(300)},
		"big meta":   with(shareItem(good, 1), "meta_enc", rb(maxMetaBytes+1)),
	} {
		if code, _ := member.c.do("PUT", m.path("/items"), map[string]any{"epoch": m.epoch, "items": []any{it}}, true); code != 400 {
			t.Fatalf("%s: %d", name, code)
		}
	}
	// a view-only member can't add
	if code, out := m.add(viewer, 1, e.readyItem(viewer.c)); code != 403 || out["code"] != "view_only" {
		t.Fatalf("view-only adds: %d %v", code, out)
	}
	// orig = 0: no segments for the others, the photo's owner still gets them; previews for everyone
	noOrig := e.readyItem(member.c)
	if code, _ := m.add(member, 0, noOrig); code != 200 {
		t.Fatal("add")
	}
	m.add(member, 1, good)
	if code, _ := owner.c.getRaw(m.path("/items/" + noOrig + "/segments/0")); code != 404 {
		t.Fatalf("segments of orig=0: %d", code)
	}
	if code, _ := member.c.getRaw(m.path("/items/" + noOrig + "/segments/0")); code != 200 {
		t.Fatalf("own segments of orig=0: %d", code)
	}
	if code, _ := viewer.c.getRaw(m.path("/items/" + good + "/segments/0")); code != 200 {
		t.Fatalf("segments of orig=1: %d", code)
	}
	if code, _ := viewer.c.getRaw(m.path("/items/" + good + "/segments/1")); code != 404 {
		t.Fatalf("a segment past the end: %d", code)
	}
	// a trashed photo disappears from the share and comes back when restored
	member.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{good}}, true)
	if rows, _ := m.items(owner); rows[good] != nil {
		t.Fatal("trashed photo still listed")
	}
	if code, _ := owner.c.getRaw(m.path("/items/" + good + "/segments/0")); code != 404 {
		t.Fatalf("trashed photo served: %d", code)
	}
	member.c.do("POST", "/api/items/restore", map[string]any{"item_ids": []string{good}}, true)
	rows, _ := m.items(owner)
	it := rows[good]
	if it == nil || it["added_by"] != member.id || it["orig"] != true || rows[noOrig]["orig"] != false {
		t.Fatalf("restored: %v", rows)
	}
	if keysOf(it) != "added_at,added_by,created_at,has_preview,has_thumb,id,key_wrap,kind,meta_enc,orig,segment_count,size" {
		t.Fatalf("row keys: %s", keysOf(it))
	}
	// edits of the shared metadata: only the photo's owner, with base
	newMeta := rb(320)
	if code, _ := owner.c.do("PUT", m.path("/items/"+good+"/meta"), map[string]any{"meta_enc": newMeta}, true); code != 404 {
		t.Fatalf("someone else's shared meta: %d", code)
	}
	if code, _ := member.c.do("PUT", m.path("/items/"+good+"/meta"), map[string]any{"meta_enc": newMeta, "base": metaDigest("x")}, true); code != 409 {
		t.Fatalf("stale base: %d", code)
	}
	if code, _ := member.c.do("PUT", m.path("/items/"+good+"/meta"), map[string]any{"meta_enc": newMeta, "base": metaDigest(it["meta_enc"].(string))}, true); code != 200 {
		t.Fatalf("shared meta: %d", code)
	}
	if rows, _ := m.items(viewer); rows[good]["meta_enc"] != newMeta || rows[good]["orig"] != true {
		t.Fatal("not stored")
	}
	// a place or date changed after sharing: the row loses its original (lowered only, never raised)
	if code, _ := member.c.do("PUT", m.path("/items/"+good+"/meta"), map[string]any{"meta_enc": rb(320), "base": metaDigest(newMeta), "orig": 1}, true); code != 400 {
		t.Fatalf("orig raised: %d", code)
	}
	lowered := rb(320)
	if code, _ := member.c.do("PUT", m.path("/items/"+good+"/meta"), map[string]any{"meta_enc": lowered, "base": metaDigest(newMeta), "orig": 0}, true); code != 200 {
		t.Fatalf("orig lowered: %d", code)
	}
	if rows, _ := m.items(viewer); rows[good]["meta_enc"] != lowered || rows[good]["orig"] != false {
		t.Fatalf("orig not lowered: %v", rows[good])
	}
	if code, _ := viewer.c.getRaw(m.path("/items/" + good + "/segments/0")); code != 404 {
		t.Fatalf("segments after orig lowered: %d", code)
	}
	checkCounters(e, "after the share's changes")
}

func TestShareThumbs(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleView)
	a, b := e.readyItemThumb(owner.c), e.readyItemThumb(owner.c)
	m.add(owner, 1, a)
	code, body := member.c.postRaw(m.path("/thumbs"), map[string]any{"item_ids": []string{a, b}})
	if code != 200 || len(body) != 4+200+4 || string(body[204:]) != "\xff\xff\xff\xff" {
		t.Fatalf("thumbs: %d %d", code, len(body))
	}
}

// ---- rosters ----

func TestRosterChecks(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	try := func(n *mShare, sg *signer, user *sharer, grant string) (int, map[string]any) {
		return owner.c.do("POST", m.path("/members"), with(n.signedBy(sg), "user_id", user.id, "grant", grant), true)
	}
	next := func(user *sharer) (*mShare, string) {
		n := m.clone()
		n.seq++
		g := newGrant()
		n.members[user.id] = &mMember{fp: fingerprint(user.sg.pub), grant: g, role: roleAdd}
		return n, g
	}
	n, g := next(m1)
	n.seq = m.seq // wrong seq: the stored one again (one above it or more is taken, TestRosterSeqMayJumpAhead)
	if code, out := try(n, owner.sg, m1, g); code != 409 || out["code"] != "roster_seq" {
		t.Fatalf("wrong seq: %d %v", code, out)
	}
	n, g = next(m1) // wrong member list: someone else in it as well
	n.members[m2.id] = &mMember{fp: fingerprint(m2.sg.pub), grant: newGrant(), role: roleAdd}
	if code, out := try(n, owner.sg, m1, g); code != 400 || out["code"] != "bad_roster" {
		t.Fatalf("wrong member list: %d %v", code, out)
	}
	n, g = next(m1) // a grant that isn't the one sent
	if code, _ := try(n, owner.sg, m1, newGrant()); code != 400 {
		t.Fatalf("wrong grant hash: %d", code)
	}
	n, g = next(m1) // a fingerprint of another key
	n.members[m1.id].fp = fingerprint(m2.sg.pub)
	if code, _ := try(n, owner.sg, m1, g); code != 400 {
		t.Fatalf("wrong fingerprint: %d", code)
	}
	n, g = next(m1) // wrong epoch, wrong name
	n.epoch = 2
	if code, _ := try(n, owner.sg, m1, g); code != 400 {
		t.Fatalf("wrong epoch: %d", code)
	}
	n, g = next(m1)
	n.name = rb(60)
	if code, _ := try(n, owner.sg, m1, g); code != 400 {
		t.Fatalf("wrong name: %d", code)
	}
	n, g = next(m1) // signed by someone else's key
	if code, _ := try(n, m1.sg, m1, g); code != 400 {
		t.Fatalf("another key: %d", code)
	}
	n, g = next(m1) // each half of the signature broken
	for _, at := range []int{20, 500} {
		body := with(n.signed(), "user_id", m1.id, "grant", g)
		sig, _ := b64.DecodeString(body["roster_sig"].(string))
		sig[at] ^= 1
		body["roster_sig"] = b64.EncodeToString(sig)
		if code, _ := owner.c.do("POST", m.path("/members"), body, true); code != 400 {
			t.Fatalf("flipped signature byte %d: %d", at, code)
		}
	}
	if seq := e.shareRow(m.id).Seq; seq != 1 {
		t.Fatalf("refused rosters were stored: seq %d", seq)
	}
	if code, _ := try(n, owner.sg, m1, g); code != 201 {
		t.Fatal("the right roster")
	}
	*m = *n
	// a role change by a new roster (PATCH), and a rename
	n = m.clone()
	n.seq++
	n.members[m1.id].role = roleView
	if code, out := owner.c.do("PATCH", m.path(""), n.signed(), true); code != 200 {
		t.Fatalf("role change: %d %v", code, out)
	}
	*m = *n
	var role int
	e.app.db.QueryRow(`SELECT role FROM share_members WHERE share_id=? AND user_id=?`, m.id, m1.id).Scan(&role)
	if role != roleView {
		t.Fatalf("role %d", role)
	}
	n = m.clone()
	n.seq++
	n.name = rb(80)
	if code, out := owner.c.do("PATCH", m.path(""), with(n.signed(), "name_enc", n.name), true); code != 200 {
		t.Fatalf("rename: %d %v", code, out)
	}
	*m = *n
	if e.shareRow(m.id).NameEnc != m.name {
		t.Fatal("name not stored")
	}
	// the owner's key changed meanwhile (replaced with the password): rosters signed with the old one are refused
	newKey := newSigner(t)
	if code, _ := owner.c.do("PUT", "/api/me/sig-pubkey", owner.keyBody(newKey, "current_auth", owner.b["auth"]), true); code != 204 {
		t.Fatal("replace key")
	}
	n = m.clone()
	n.seq++
	if code, _ := owner.c.do("PATCH", m.path(""), n.signed(), true); code != 400 {
		t.Fatalf("old owner key: %d", code)
	}
	if code, _ := owner.c.do("PATCH", m.path(""), n.signedBy(newKey), true); code != 200 {
		t.Fatalf("new owner key: %d", code)
	}
}

func TestInviteRules(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	if code, _ := m.invite(m1, roleAdd); code != 201 {
		t.Fatal("invite")
	}
	if code, _ := m.invite(m1, roleAdd); code != 409 {
		t.Fatalf("twice: %d", code)
	}
	if code, _ := m.invite(owner, roleAdd); code != 404 {
		t.Fatalf("oneself: %d", code)
	}
	// someone without a sharing key
	c, _ := e.acceptInvite(e.invite(owner.c, "nokey@x.org"))
	_ = c
	n := m.clone()
	n.seq++
	if code, _ := owner.c.do("POST", m.path("/members"), with(n.signed(), "user_id", e.userID("nokey@x.org"), "grant", newGrant()), true); code != 404 {
		t.Fatalf("no key: %d", code)
	}
	// a bad grant
	if code, _ := owner.c.do("POST", m.path("/members"), with(n.signed(), "user_id", m2.id, "grant", rb(100)), true); code != 400 {
		t.Fatalf("bad grant: %d", code)
	}
	// a selection takes no members
	sel := e.newShare(owner, "selection")
	if code, _ := sel.invite(m2, roleAdd); code != 404 {
		t.Fatalf("member of a selection: %d", code)
	}
	// decline: the invitation goes, the owner is told
	if code := m.leave(m1); code != 200 {
		t.Fatalf("decline: %d", code)
	}
	if _, l := m1.c.do("GET", "/api/shares", nil, false); len(l["shares"].([]any)) != 0 {
		t.Fatal("still listed")
	}
	if code, _ := m1.c.do("POST", m.path("/accept"), nil, true); code != 404 {
		t.Fatalf("accept after declining: %d", code)
	}
	// the owner can't leave
	if code, _ := owner.c.do("DELETE", m.path("/members/"+owner.id), nil, true); code != 404 {
		t.Fatalf("owner leaves: %d", code)
	}
	// a new epoch is due: no invitations or links until it is made
	if code, out := m.invite(m2, roleAdd); code != 409 || out["code"] != "needs_rotation" {
		t.Fatalf("invite while a new key is due: %d %v", code, out)
	}
	m.rotate()
	if code, _ := m.invite(m2, roleAdd); code != 201 {
		t.Fatal("invite after the new key")
	}
}

// ---- notices, pings, activity log ----

func TestShareNoticesAndLog(t *testing.T) {
	fastEvents(t)
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	st, _ := m1.c.events()
	st.ready(t)
	m.invite(m1, roleAdd)
	seen := map[string]bool{}
	for len(seen) < 2 {
		what, _ := st.changed(t)
		for _, w := range what {
			seen[w] = true
		}
	}
	if !seen["shares"] || !seen["notices"] {
		t.Fatalf("pings: %v", seen)
	}
	notice := func(s *sharer, kind string) map[string]any {
		t.Helper()
		_, out := s.c.do("GET", "/api/me/notices", nil, false)
		for _, x := range out["notices"].([]any) {
			if n := x.(map[string]any); n["kind"] == kind {
				return n
			}
		}
		return nil
	}
	n := notice(m1, noticeShareInvited)
	if n == nil || n["actor"] != "owner@x.org" || keysOf(n) != "actor,at,device,id,kind" {
		t.Fatalf("invited notice: %v", n)
	}
	m1.c.do("POST", m.path("/accept"), nil, true)
	if n := notice(owner, noticeShareJoined); n == nil || n["actor"] != "m1@x.org" {
		t.Fatalf("joined notice: %v", n)
	}
	m.join(m2, roleAdd)
	m.leave(m2)
	if n := notice(owner, noticeShareLeft); n == nil || n["actor"] != "m2@x.org" {
		t.Fatalf("left notice: %v", n)
	}
	m.rotate()
	m.remove(m1.id)
	if n := notice(m1, noticeShareRemoved); n == nil || n["actor"] != "owner@x.org" {
		t.Fatalf("removed notice: %v", n)
	}
	// dismissed for the account, on any device
	m1b := m1.c // the same session is enough to show account-wide dismissal: a second sign-in sees it gone too
	id := fmt.Sprint(int64(notice(m1, noticeShareRemoved)["id"].(float64)))
	if code, _ := m1b.do("POST", "/api/me/notices/"+id+"/dismiss", nil, true); code != 200 {
		t.Fatal("dismiss")
	}
	var dismissed int
	e.app.db.QueryRow(`SELECT dismissed FROM notices WHERE id=?`, id).Scan(&dismissed)
	if dismissed != 1 {
		t.Fatal("not dismissed for the account")
	}
	// other notices keep their shape (no actor): what 2.15.0 apps decode
	_, out := owner.c.do("GET", "/api/me/notices", nil, false)
	for _, x := range out["notices"].([]any) {
		if n := x.(map[string]any); !strings.HasPrefix(n["kind"].(string), "share_") && n["actor"] != nil {
			t.Fatalf("actor on a %v notice", n["kind"])
		}
	}
	// the activity log: the self-service part, e-mails only
	want := map[string]string{"shared an album with": "owner@x.org", "joined a shared album of": "m1@x.org", "left a shared album of": "m2@x.org",
		"removed someone from a shared album": "owner@x.org"}
	for action, actor := range want {
		var c int
		e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action=? AND actor=? AND `+selfService, action, actor).Scan(&c)
		if c == 0 {
			t.Fatalf("no %q by %s", action, actor)
		}
	}
	owner.c.do("DELETE", m.path(""), nil, true)
	var c int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='stopped sharing an album' AND ` + selfService).Scan(&c)
	if c != 1 {
		t.Fatal("stop sharing not logged")
	}
}

// ---- triggers ----

func TestShareTriggers(t *testing.T) {
	fastEvents(t)
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	it := e.readyItemThumb(owner.c)
	owner.c.do("PUT", "/api/albums/"+m.id+"/items", map[string]any{"item_ids": []string{it}}, true)
	m.add(owner, 1, it)
	st, _ := member.c.events()
	st.ready(t)
	bumps := func(step string, f func()) {
		t.Helper()
		before := e.shareRow(m.id).Rev
		f()
		if e.shareRow(m.id).Rev <= before {
			t.Fatalf("%s: rev didn't move", step)
		}
		for {
			what, _ := st.changed(t)
			if strings.Contains(strings.Join(what, ","), "shares") {
				return
			}
		}
	}
	bumps("trash", func() { owner.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{it}}, true) })
	bumps("restore", func() { owner.c.do("POST", "/api/items/restore", map[string]any{"item_ids": []string{it}}, true) })
	bumps("replace thumb", func() {
		if code, _ := owner.c.put("/api/items/"+it+"/replace/thumb", randBytes(300)); code != 200 {
			t.Fatalf("replace: %d", code)
		}
	})
	// the owner's 2.15.0 app takes the photo out of the album: it leaves the share too
	bumps("album item removed", func() { owner.c.do("DELETE", "/api/albums/"+m.id+"/items/"+it, nil, true) })
	if rows, _ := m.items(member); len(rows) != 0 {
		t.Fatalf("still shared: %v", rows)
	}
	// a member's photo stays when the owner's album loses one of the owner's own (only the owner's are tied to it)
	mi := e.readyItem(member.c)
	m.add(member, 1, mi)
	// purge
	m.add(owner, 1, it)
	owner.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{it}}, true)
	bumps("purge", func() { owner.c.do("POST", "/api/trash/purge", map[string]any{"item_ids": []string{it}}, true) })
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_items WHERE item_id=?`, it).Scan(&n)
	if n != 0 {
		t.Fatal("purged photo's row left")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_tombstones WHERE share_id=? AND item_id=?`, m.id, it).Scan(&n)
	if n == 0 {
		t.Fatal("no tombstone for the purged photo")
	}
	checkCounters(e, "after purge")
	// a member leaving sets needs_rotation; so does an album link's revocation
	if e.shareRow(m.id).NeedsRot {
		t.Fatal("needs_rotation too early")
	}
	m.leave(member)
	if !e.shareRow(m.id).NeedsRot {
		t.Fatal("leave didn't set needs_rotation")
	}
	m.rotate()
	if sh := e.shareRow(m.id); sh.NeedsRot || sh.Epoch != 2 || sh.NextEpoch.Valid {
		t.Fatalf("after the new epoch: %+v", sh)
	}
	l := m.makeLink(false, 0)
	m.revokeLink(l.id)
	if !e.shareRow(m.id).NeedsRot {
		t.Fatal("revoking an album link didn't set needs_rotation")
	}
	// a selection's link: no new epoch (its share goes with its last link)
	sel := e.newShare(owner, "selection")
	sl := sel.makeLink(false, 0)
	sel.revokeLink(sl.id)
	if _, err := loadShare(e.app.db, sel.id); err == nil {
		t.Fatal("the selection outlived its last link")
	}
}

func TestAccountDeletionCascades(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	m.join(m2, roleAdd)
	oi := e.readyItem(owner.c)
	m.add(owner, 1, oi)
	m1i := e.readyItem(m1.c)
	m.add(m1, 1, m1i)
	theirs := e.newShare(m1, "album")
	theirs.join(owner, roleAdd)
	m.add(owner, 1, e.readyItem(owner.c))
	theirs.add(owner, 1, oi)
	m1.c.do("DELETE", theirs.path("/items/"+oi), nil, true) // a tombstone in m1's own share
	// m1 deletes their account
	if code, out := m1.c.do("DELETE", "/api/me", map[string]any{"current_auth": m1.b["auth"]}, true); code != 200 {
		t.Fatalf("delete: %d %v", code, out)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM shares WHERE owner_id=?`, m1.id).Scan(&n)
	if n != 0 {
		t.Fatal("their shares stayed")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_tombstones WHERE share_id=?`, theirs.id).Scan(&n)
	if n != 0 {
		t.Fatal("their shares' tombstones stayed")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_members WHERE user_id=?`, m1.id).Scan(&n)
	if n != 0 {
		t.Fatal("their memberships stayed")
	}
	if !e.shareRow(m.id).NeedsRot {
		t.Fatal("a member's account deletion didn't set needs_rotation")
	}
	rows, _ := m.items(owner)
	if len(rows) != 2 || rows[m1i] != nil {
		t.Fatalf("rows: %v", rows)
	}
	checkCounters(e, "after an account deletion")
	// the owner's next roster leaves them out
	m.leaveModel(m1.id)
	m.rotate()
}

func (m *mShare) leaveModel(uid string) { delete(m.members, uid) }

// ---- ?since ----

func TestShareItemsSince(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	a, b, c := e.readyItem(owner.c), e.readyItem(owner.c), e.readyItem(member.c)
	m.add(owner, 1, a, b)
	_, cursor := m.items(member)
	since := func(cur string) map[string]any {
		t.Helper()
		code, out := member.c.do("GET", m.path("/items?since="+url.QueryEscape(cur)), nil, false)
		if code != 200 {
			t.Fatalf("since: %d %v", code, out)
		}
		return out
	}
	out := since(cursor)
	if len(out["items"].([]any)) != 0 || len(out["removed"].([]any)) != 0 || out["reset"] != false {
		t.Fatalf("nothing changed: %v", out)
	}
	m.add(member, 1, c)
	owner.c.do("DELETE", m.path("/items/"+a), nil, true)
	owner.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{b}}, true)
	out = since(cursor)
	if is := out["items"].([]any); len(is) != 1 || is[0].(map[string]any)["id"] != c {
		t.Fatalf("changed: %v", out["items"])
	}
	removed := fmt.Sprint(out["removed"])
	if !strings.Contains(removed, a) || !strings.Contains(removed, b) {
		t.Fatalf("removed: %v", removed)
	}
	cursor = out["cursor"].(string)
	if out := since(cursor); len(out["items"].([]any))+len(out["removed"].([]any)) != 0 {
		t.Fatalf("again: %v", out)
	}
	// a new epoch: reset
	m.rotate()
	if out := since(cursor); out["reset"] != true {
		t.Fatal("no reset after a new epoch")
	}
	_, cursor = m.items(member)
	// an old cursor (below the floor), one from the future, garbage
	e.app.db.Exec(`UPDATE shares SET tomb_floor=rev WHERE id=?`, m.id)
	m.add(owner, 1, e.readyItem(owner.c))
	if out := since(cursor); out["reset"] != false {
		t.Fatal("reset at the floor")
	}
	e.app.db.Exec(`UPDATE shares SET tomb_floor=rev WHERE id=?`, m.id)
	if out := since(cursor); out["reset"] != true {
		t.Fatal("no reset below the floor")
	}
	if code, _ := member.c.do("GET", m.path("/items?since=xyz"), nil, false); code != 400 {
		t.Fatalf("bad cursor: %d", code)
	}
	sh := e.shareRow(m.id)
	if out := since(fmt.Sprintf("%s.%d.%d", e.app.setting("sync_epoch"), sh.Epoch, sh.Rev+5)); out["reset"] != true {
		t.Fatal("no reset ahead")
	}
	// more than 2,000 removals: reset
	_, cursor = m.items(member)
	tx, _ := e.app.db.Begin()
	for i := 0; i <= maxShareRemovals; i++ {
		tx.Exec(`UPDATE shares SET rev=rev+1 WHERE id=?`, m.id)
		tx.Exec(`INSERT INTO share_tombstones(share_id,rev,item_id,at) SELECT id, rev, ?, 1 FROM shares WHERE id=?`, randID(), m.id)
	}
	tx.Commit()
	if out := since(cursor); out["reset"] != true {
		t.Fatal("no reset after many removals")
	}
	// the janitor's pruning moves the floor
	e.app.pruneShareTombstones()
	if e.shareRow(m.id).TombFloor == 0 {
		t.Fatal("floor didn't move")
	}
}

// ---- a new epoch ----

func TestRotation(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	m.join(m2, roleAdd)
	i1, i2 := e.readyItem(owner.c), e.readyItem(m1.c)
	m.add(owner, 1, i1)
	m.add(m1, 1, i2)
	link := m.makeLink(false, 0)
	o := owner.c
	if code, _ := o.do("POST", m.path("/rotate"), map[string]any{"epoch": m.epoch + 2}, true); code != 409 {
		t.Fatalf("skipping an epoch: %d", code)
	}
	if code, _ := m.start(); code != 200 {
		t.Fatal("start")
	}
	m.wrapOne(i1)
	// a row without a new wrap
	code, out := m.commit()
	if code != 409 || fmt.Sprint(out["missing"]) != "["+i2+"]" {
		t.Fatalf("missing: %d %v", code, out)
	}
	m.wrapOne(i2)
	// a member adds under the old epoch meanwhile: allowed, and then missing
	i3 := e.readyItem(m2.c)
	if code, _ := m.add(m2, 1, i3); code != 200 {
		t.Fatal("add during the rotation")
	}
	if code, out := m.commit(); code != 409 || fmt.Sprint(out["missing"]) != "["+i3+"]" {
		t.Fatalf("missing after the add: %d %v", code, out)
	}
	m.wrapOne(i3)
	// wrong grants or links
	wrongCommit := func(grants, links map[string]string) (int, map[string]any) {
		n := m.clone()
		n.seq++
		n.epoch++
		return o.do("POST", m.path("/rotate/commit"), with(n.signed(), "epoch", n.epoch, "rotation", m.rot, "name_enc", n.name, "owner_wrap", rb(wrappedLen), "grants", grants, "links", links), true)
	}
	if code, _ := wrongCommit(map[string]string{m1.id: newGrant()}, map[string]string{link.id: rb(wrappedLen)}); code != 409 {
		t.Fatalf("a member left out: %d", code)
	}
	if code, _ := wrongCommit(map[string]string{m1.id: newGrant(), m2.id: newGrant()}, map[string]string{}); code != 409 {
		t.Fatalf("a link left out: %d", code)
	}
	if code, _ := wrongCommit(map[string]string{m1.id: newGrant(), owner.id: newGrant()}, map[string]string{link.id: rb(wrappedLen)}); code != 409 {
		t.Fatalf("someone else in the grants: %d", code)
	}
	before := e.shareRow(m.id)
	if code, out := m.commit(); code != 200 {
		t.Fatalf("commit: %d %v", code, out)
	}
	after := e.shareRow(m.id)
	if after.Epoch != before.Epoch+1 || after.NextEpoch.Valid || after.NameEnc != m.name {
		t.Fatalf("after: %+v", after)
	}
	var left int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=? AND next_wrap IS NOT NULL`, m.id).Scan(&left)
	if left != 0 {
		t.Fatal("next_wrap left")
	}
	// the grants are the new ones
	_, l := m1.c.do("GET", "/api/shares", nil, false)
	if sh := l["shares"].([]any)[0].(map[string]any); sh["key"] != m.members[m1.id].grant || sh["epoch"] != float64(m.epoch) {
		t.Fatalf("member's grant: %v", sh)
	}
	// an add under the old epoch after the commit
	old := m.clone()
	old.epoch--
	if code, out := old.add(m2, 1, e.readyItem(m2.c)); code != 409 || out["code"] != "epoch_changed" {
		t.Fatalf("old-epoch add: %d %v", code, out)
	}
	checkCounters(e, "after the rotation")
}

// Two of the owner's devices making the new key at once: the later start replaces the earlier, whose batches and
// commit are refused, so the rows never mix wraps under two different new keys.
func TestRotationReplacedByAnotherStart(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	i1, i2 := e.readyItem(owner.c), e.readyItem(m1.c)
	m.add(owner, 1, i1)
	m.add(m1, 1, i2)
	if code, _ := m.start(); code != 200 || m.rot == "" {
		t.Fatalf("first start: %d %q", code, m.rot)
	}
	first := m.clone()
	if code, out := first.wrapOne(i1); code != 200 {
		t.Fatalf("first device's batch: %d %v", code, out)
	}
	// the second device starts: the first one's wraps are cleared
	if code, _ := m.start(); code != 200 || m.rot == first.rot {
		t.Fatalf("second start: %d", code)
	}
	var kept int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=? AND next_wrap IS NOT NULL`, m.id).Scan(&kept)
	if kept != 0 {
		t.Fatal("the replaced rotation's wraps stayed")
	}
	if code, out := first.wrapOne(i2); code != 409 || out["code"] != "rotation_replaced" {
		t.Fatalf("replaced device's batch: %d %v", code, out)
	}
	if code, out := first.commit(); code != 409 || out["code"] != "rotation_replaced" {
		t.Fatalf("replaced device's commit: %d %v", code, out)
	}
	none := m.clone()
	none.rot = ""
	if code, _ := none.wrapOne(i2); code != 400 {
		t.Fatalf("a batch without the rotation id: %d", code)
	}
	if code, _ := none.commit(); code != 400 {
		t.Fatalf("a commit without the rotation id: %d", code)
	}
	var next sql.NullString
	e.app.db.QueryRow(`SELECT next_wrap FROM share_items WHERE share_id=? AND item_id=?`, m.id, i2).Scan(&next)
	if next.Valid {
		t.Fatal("the replaced device's batch was stored")
	}
	// the second device finishes as usual
	m.wrapOne(i1)
	m.wrapOne(i2)
	if code, out := m.commit(); code != 200 {
		t.Fatalf("commit: %d %v", code, out)
	}
	if sh := e.shareRow(m.id); sh.RotationID.Valid || sh.NextEpoch.Valid {
		t.Fatalf("after the commit: %+v", sh)
	}
	// a commit with the old id after the commit: nothing under way
	if code, out := first.commit(); code != 409 || out["code"] != "epoch_changed" {
		t.Fatalf("stale commit afterwards: %d %v", code, out)
	}
}

// Photos added after someone lost access, before the new key, would be wrapped under the key they still hold: refused
// (as invitations and links are) until the owner's new epoch.
func TestAddsWaitForTheNewKey(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	m.join(m2, roleView)
	m.remove(m2.id)
	if !e.shareRow(m.id).NeedsRot {
		t.Fatal("no new key due after the removal")
	}
	for _, who := range []*sharer{m1, owner} {
		if code, out := m.add(who, 1, e.readyItem(who.c)); code != 409 || out["code"] != "needs_rotation" {
			t.Fatalf("%s adds while the new key is due: %d %v", who.email, code, out)
		}
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=?`, m.id).Scan(&n)
	if n != 0 {
		t.Fatalf("%d rows went in", n)
	}
	m.rotate()
	if code, out := m.add(m1, 1, e.readyItem(m1.c)); code != 200 {
		t.Fatalf("add after the new key: %d %v", code, out)
	}
	checkCounters(e, "after the adds")
}

// Rotation, adds and a removal at once: every commit sees a consistent set, and no row of a removed member stays.
func TestRotationRacesWithAddsAndRemoval(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	m.join(m2, roleAdd)
	var ids1, ids2 []string
	for range 20 {
		ids1 = append(ids1, e.readyItem(m1.c))
		ids2 = append(ids2, e.readyItem(m2.c))
	}
	// the path once, before: remove() replaces the model m while the adds run
	epoch, items := m.epoch, m.path("/items")
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { // m1 adds, one at a time
		defer wg.Done()
		for _, id := range ids1 {
			m1.c.do("PUT", items, map[string]any{"epoch": epoch, "items": []any{shareItem(id, 1)}}, true)
		}
	}()
	go func() { // m2 adds and is removed meanwhile
		defer wg.Done()
		for _, id := range ids2 {
			m2.c.do("PUT", items, map[string]any{"epoch": epoch, "items": []any{shareItem(id, 1)}}, true)
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(20 * time.Millisecond)
		m.remove(m2.id)
	}()
	wg.Wait()
	m.rotate()
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.user_id=?`, m.id, m2.id).Scan(&n)
	if n != 0 {
		t.Fatalf("%d rows of the removed member", n)
	}
	checkCounters(e, "after the races")
}

// ---- quota ----

func TestShareRowsCountTowardTheItemsOwner(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	ids := []string{e.readyItem(member.c), e.readyItem(member.c)}
	before := e.app.usedBytes(member.id)
	ownerBefore := e.app.usedBytes(owner.id)
	m.add(member, 1, ids...)
	var cost int64
	e.app.db.QueryRow(`SELECT SUM(LENGTH(key_wrap)+LENGTH(meta_enc)) FROM share_items WHERE share_id=?`, m.id).Scan(&cost)
	if got := e.app.usedBytes(member.id); got != before+cost || e.app.usedBytes(owner.id) != ownerBefore {
		t.Fatalf("member %d, want %d; owner %d", got, before+cost, e.app.usedBytes(owner.id))
	}
	checkCounters(e, "after adding")
	// during a rotation the new wraps count too
	m.start()
	m.wrapOne(ids[0])
	if got := e.app.usedBytes(member.id); got != before+cost+int64(len(rb(wrappedLen))) {
		t.Fatalf("with next_wrap: %d", got)
	}
	checkCounters(e, "during a rotation")
	m.rotate()
	checkCounters(e, "after a rotation")
	// at the limit: 413, for a new row and for a replaced one (which reserves its full size)
	fresh := e.readyItem(member.c)
	used := e.app.usedBytes(member.id)
	owner.c.do("PATCH", "/api/admin/users/"+member.id, map[string]any{"quota_bytes": used + 100}, true)
	if code, _ := m.add(member, 1, fresh); code != 413 {
		t.Fatalf("new row over the limit: %d", code)
	}
	if code, _ := m.add(member, 1, ids[0]); code != 413 {
		t.Fatalf("replaced row over the limit: %d", code)
	}
	if e.app.usedBytes(member.id) != used {
		t.Fatal("a refused add was counted")
	}
	// stop sharing gives it back
	owner.c.do("DELETE", m.path(""), nil, true)
	if got := e.app.usedBytes(member.id); got != fullUsed(e, member.id) || got >= used {
		t.Fatalf("after stop sharing: %d (was %d)", got, used)
	}
	checkCounters(e, "after stop sharing")
}

// ---- deleting a shared album ----

func TestDeletingASharedAlbumIsRefused(t *testing.T) {
	e, p := sharingEnv(t, 0)
	owner := p[0]
	m := e.newShare(owner, "album")
	code, out := owner.c.do("DELETE", "/api/albums/"+m.id, nil, true)
	if code != 409 || out["code"] != "album_shared" {
		t.Fatalf("delete: %d %v", code, out)
	}
	owner.c.do("DELETE", m.path(""), nil, true)
	if code, _ := owner.c.do("DELETE", "/api/albums/"+m.id, nil, true); code != 200 {
		t.Fatalf("after stop sharing: %d", code)
	}
	// someone else's album id can't be shared, nor taken as a selection's id
	other := e.newShare(owner, "album")
	_ = other
	n := &mShare{e: e, owner: owner, id: randID(), kind: "album", epoch: 1, seq: 1, name: rb(60), members: map[string]*mMember{}, links: map[string]*mLink{}}
	if code, _ := owner.c.do("POST", "/api/shares", with(n.signed(), "id", n.id, "kind", "album", "name_enc", n.name, "owner_wrap", rb(wrappedLen)), true); code != 404 {
		t.Fatalf("share of no album: %d", code)
	}
	n.id, n.kind = other.id, "selection"
	if code, _ := owner.c.do("POST", "/api/shares", with(n.signed(), "id", n.id, "kind", "selection", "name_enc", n.name, "owner_wrap", rb(wrappedLen)), true); code != 409 {
		t.Fatalf("selection with an album's id: %d", code)
	}
}

// ---- the administrator's switches ----

func TestAdminTurnsSharingOff(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	m := e.newShare(owner, "album")
	m.join(m1, roleAdd)
	if code, _ := m.invite(m2, roleAdd); code != 201 {
		t.Fatal("invite")
	}
	it := e.readyItem(m1.c)
	m.add(m1, 1, it)
	l := m.makeLink(false, 0)
	if code, _ := m1.c.do("GET", "/api/admin/sharing", nil, false); code != 404 {
		t.Fatalf("not an admin: %d", code)
	}
	if code, _ := owner.c.do("PATCH", "/api/admin/sharing", map[string]any{"enabled": false}, true); code != 200 {
		t.Fatal("off")
	}
	_, st := owner.c.do("GET", "/api/admin/sharing", nil, false)
	if st["enabled"] != false {
		t.Fatalf("status: %v", st)
	}
	if _, me := m1.c.do("GET", "/api/me", nil, false); me["sharing"] != false {
		t.Fatal("/api/me still says on")
	}
	off := func(step string, code int, out map[string]any) {
		t.Helper()
		if code != 403 || out["code"] != "sharing_off" {
			t.Fatalf("%s while off: %d %v", step, code, out)
		}
	}
	code, out := m.add(m1, 1, e.readyItem(m1.c))
	off("add", code, out)
	code, out = m2.c.do("POST", m.path("/accept"), nil, true)
	off("accept", code, out)
	code, out = owner.c.do("GET", "/api/users/lookup?email=m2@x.org", nil, false)
	off("lookup", code, out)
	n := &mShare{e: e, owner: owner, id: randID(), kind: "selection", epoch: 1, seq: 1, name: rb(60), members: map[string]*mMember{}, links: map[string]*mLink{}}
	code, out = owner.c.do("POST", "/api/shares", with(n.signed(), "id", n.id, "kind", "selection", "name_enc", n.name, "owner_wrap", rb(wrappedLen)), true)
	off("new share", code, out)
	// readable still; the owner can still remove members and links
	if rows, _ := m.items(m1); len(rows) != 1 {
		t.Fatal("not readable")
	}
	if code, _ := m.remove(m2.id); code != 200 {
		t.Fatalf("remove while off: %d", code)
	}
	m.rotate() // a new key: allowed, it doesn't grow the share
	if code, _ := m.revokeLinkCode(l.id); code != 200 {
		t.Fatalf("revoke while off: %d", code)
	}
	m.rotate()
	code, out = m.invite(m2, roleAdd)
	off("invite", code, out)
	// on again; then off for the owner's account only: the owner's shares can't grow, other accounts can share
	owner.c.do("PATCH", "/api/admin/sharing", map[string]any{"enabled": true}, true)
	if code, _ := owner.c.do("PATCH", "/api/admin/users/"+owner.id+"/sharing", map[string]any{"enabled": false}, true); code != 200 {
		t.Fatal("account off")
	}
	_, st = owner.c.do("GET", "/api/admin/sharing", nil, false)
	if st["enabled"] != true || len(st["users_off"].([]any)) != 1 {
		t.Fatalf("status: %v", st)
	}
	code, out = m.add(m1, 1, e.readyItem(m1.c))
	off("add to an owner's share that is off", code, out)
	theirs := e.newShare(m1, "album") // m1 still can
	if code, _ := m1.c.do("GET", "/api/users/lookup?email=owner@x.org", nil, false); code != 404 {
		t.Fatalf("lookup of an account that is off: %d", code)
	}
	_ = theirs
	var logged int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action IN ('turned sharing off','turned sharing on') AND NOT ` + selfService).Scan(&logged)
	if logged != 3 {
		t.Fatalf("admin log entries: %d", logged)
	}
}

// ---- limits and deadlines ----

func TestShareLimits(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	db := e.app.db
	// shares per account
	for i := 0; i < maxSharesOwned; i++ {
		db.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,'selection',1,'','','','',1,1)`, randID(), owner.id)
	}
	n := &mShare{e: e, owner: owner, id: randID(), kind: "selection", epoch: 1, seq: 1, name: rb(60), members: map[string]*mMember{}, links: map[string]*mLink{}}
	if code, _ := owner.c.do("POST", "/api/shares", with(n.signed(), "id", n.id, "kind", "selection", "name_enc", n.name, "owner_wrap", rb(wrappedLen)), true); code != 400 {
		t.Fatalf("share over the limit: %d", code)
	}
	db.Exec(`DELETE FROM shares WHERE roster=''`)
	m := e.newShare(owner, "album")
	// memberships per account
	for i := 0; i < maxMemberships; i++ {
		sid := randID()
		db.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,'album',1,'','','','',1,1)`, sid, owner.id)
		db.Exec(`INSERT INTO share_members(share_id,user_id,state,grant_enc,invited_at) VALUES (?,?,'joined','',1)`, sid, m1.id)
	}
	if code, _ := m.invite(m1, roleAdd); code != 400 {
		t.Fatalf("memberships over the limit: %d", code)
	}
	db.Exec(`DELETE FROM shares WHERE roster=''`)
	// members per share
	for i := 0; i < maxShareMembers; i++ {
		uid := randID()
		db.Exec(`INSERT INTO users(id,email,role,kdf,auth_hash,pubkey,wrapped_master_pw,wrapped_master_recovery,wrapped_privkey,recovery_hash,created_at) VALUES (?,?,'user','{}','','','','','','',1)`, uid, uid+"@x.org")
		db.Exec(`INSERT INTO share_members(share_id,user_id,state,grant_enc,invited_at) VALUES (?,?,'joined','',1)`, m.id, uid)
	}
	if code, _ := m.invite(m1, roleAdd); code != 400 {
		t.Fatalf("members over the limit: %d", code)
	}
	db.Exec(`DELETE FROM share_members WHERE share_id=?`, m.id)
	db.Exec(`UPDATE shares SET needs_rotation=0 WHERE id=?`, m.id)
	// links per share
	for i := 0; i < maxShareLinks; i++ {
		m.makeLink(false, 0)
	}
	if code, _ := m.makeLinkCode(false, 0); code != 400 {
		t.Fatalf("links over the limit: %d", code)
	}
	// photos per share
	tx, _ := db.Begin()
	for i := 0; i < maxShareItems; i++ {
		iid := randID()
		tx.Exec(`INSERT INTO items(id,user_id,kind,state,size_bytes,segment_count,created_at) VALUES (?,?,'image','ready',1,1,1)`, iid, owner.id)
		tx.Exec(`INSERT INTO share_items(share_id,item_id,key_wrap,meta_enc,orig,added_at) VALUES (?,?,'k','m',1,1)`, m.id, iid)
	}
	tx.Commit()
	if code, _ := m.add(owner, 1, e.readyItem(owner.c)); code != 400 {
		t.Fatalf("photos over the limit: %d", code)
	}
	// a batch over 500
	var batch []any
	for range shareAddBatch + 1 {
		batch = append(batch, shareItem(randID(), 1))
	}
	if code, _ := owner.c.do("PUT", m.path("/items"), map[string]any{"epoch": m.epoch, "items": batch}, true); code != 400 {
		t.Fatalf("batch over the limit: %d", code)
	}
}

func TestStalledShareBodyIsCutOff(t *testing.T) {
	old := jsonReadTime
	jsonReadTime = 200 * time.Millisecond
	defer func() { jsonReadTime = old }()
	e, p := sharingEnv(t, 0)
	m := e.newShare(p[0], "album")
	start := time.Now()
	code := p[0].c.slowPut(m.path("/items"))
	if d := time.Since(start); d > 5*time.Second || code == 200 {
		t.Fatalf("waited %v for a stalled body (%d)", d, code)
	}
}

var _ = sql.ErrNoRows

// The contacts blob (§7): stored like the people blob, pinged on its own topic, counted toward storage.
func TestContactsBlob(t *testing.T) {
	fastEvents(t)
	e := newEnv(t)
	admin, _ := e.setupAdmin("owner@x.org")
	st, _ := admin.events()
	st.ready(t)
	if code, out := admin.do("PUT", "/api/me/blobs/contacts", map[string]any{"data_enc": rb(100), "version": 0}, true); code != 200 || out["version"].(float64) != 1 {
		t.Fatalf("put: %d %v", code, out)
	}
	if what, _ := st.changed(t); strings.Join(what, ",") != "contacts" {
		t.Fatalf("ping: %v", what)
	}
	if code, out := admin.do("GET", "/api/me/blobs/contacts", nil, false); code != 200 || out["version"].(float64) != 1 {
		t.Fatalf("get: %d %v", code, out)
	}
	checkCounters(e, "after the contacts blob")
}

// A photo in the trash at a new epoch: the album's list leaves it out, the owner's rotation list has it (every row's
// id and wrap, owner only), so it gets the new wrap and opens again for members after a restore.
func TestRotationListHasTrashedRows(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	mine, theirs := e.readyItem(owner.c), e.readyItem(member.c)
	m.add(owner, 1, mine)
	m.add(member, 1, theirs)
	member.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{theirs}}, true)
	if rows, _ := m.items(owner); len(rows) != 1 {
		t.Fatalf("the album's list shows the trashed photo: %v", rows)
	}
	if code, _ := member.c.do("GET", m.path("/rotate/items"), nil, false); code != 404 {
		t.Fatalf("a member reads the rotation list: %d", code)
	}
	if code, _ := owner.c.do("GET", m.path("/rotate/items?after=nope"), nil, false); code != 400 {
		t.Fatalf("a bad cursor: %d", code)
	}
	code, out := owner.c.do("GET", m.path("/rotate/items"), nil, false)
	if code != 200 || out["next"] != "" {
		t.Fatalf("rotation list: %d %v", code, out)
	}
	got := map[string]bool{}
	for _, x := range out["items"].([]any) {
		it := x.(map[string]any)
		if len(it) != 2 || it["key_wrap"] == "" {
			t.Fatalf("row carries more than id and wrap: %v", it)
		}
		got[it["id"].(string)] = true
	}
	if !got[mine] || !got[theirs] || len(got) != 2 {
		t.Fatalf("rotation list: %v", got)
	}
	// paged by id
	defer func(n int) { rotateListPage = n }(rotateListPage)
	rotateListPage = 1
	_, first := owner.c.do("GET", m.path("/rotate/items"), nil, false)
	next := first["next"].(string)
	_, second := owner.c.do("GET", m.path("/rotate/items?after="+next), nil, false)
	if len(first["items"].([]any)) != 1 || len(second["items"].([]any)) != 1 || second["items"].([]any)[0].(map[string]any)["id"] == next {
		t.Fatalf("pages: %v %v", first, second)
	}
}

// TestPossessionMAC: the same vector as web/src/crypto/sign.test.ts ("matches the server's MAC").
func TestPossessionMAC(t *testing.T) {
	secret := make([]byte, 32)
	for i := range secret {
		secret[i] = byte(i)
	}
	sp := make([]byte, sigPubkeyLen)
	for i := range sp {
		sp[i] = 7
	}
	if got := hex.EncodeToString(possessionMAC(secret, strings.Repeat("a", 32), sp)); got != "cb408c6cecc416e3b82066f753ca28a6d18d3e41cd7728b04c7137f3658c1eed" {
		t.Fatalf("possession MAC: %s", got)
	}
	// the X-Wing key's (web/src/crypto/sign.test.ts, the same vector)
	kp := make([]byte, kemPubkeyLen)
	for i := range kp {
		kp[i] = 7
	}
	if got := hex.EncodeToString(possessionMACFor(labelKEMPossession, secret, strings.Repeat("a", 32), kp)); got != "6f7d6a4a743f1ce39ffdb73ca5beb986bb7688ac8b7aa7c2bf45a4c9fa61c12e" {
		t.Fatalf("X-Wing key possession MAC: %s", got)
	}
}
