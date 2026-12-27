package main

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/mldsa"
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"golang.org/x/crypto/blake2b"
	"golang.org/x/crypto/nacl/box"
)

// Sharing keys (docs/SHARING.md §2): every account has a signing key pair, Ed25519 + ML-DSA-44, derived from its master
// key by the clients. Its public half (sig_pubkey) is published with an identity statement signed by it, which ties it
// to the account's user id, e-mail, X25519 key and X-Wing key. The owner of a share signs a roster at every change.
//
// The server only verifies: an identity statement before it publishes it (so nothing that fails to verify is handed
// out), and a roster against the owner's published key before it stores it, after checking that the roster says what
// the change does (members, grants, links). Go never signs. What a member's device checks itself (pins, seq it saw,
// its own entry) is in §2.7; the server's checks only keep an honest server's data consistent.
//
// Integers in the signed payloads are big-endian. The byte formats here must match web/src/crypto (sign.ts, share.ts)
// byte for byte; the shared vectors (tools/decrypt/testdata/sharing.json) pin both.

const (
	sigPubkeyLen   = 1 + ed25519.PublicKeySize + mldsa.MLDSA44PublicKeySize // 1345
	hybridSigLen   = 1 + ed25519.SignatureSize + mldsa.MLDSA44SignatureSize // 2485
	mldsaContext   = "cipherfilm"
	labelIdentity  = "cipherfilm/identity/v1"
	labelRoster    = "cipherfilm/roster/v1"
	fpLabel        = "cipherfilm/fp/v1"
	grantLen       = 1 + 1120 + 24 + 52 + 16 // sealed share key, version 3 (§2.5): 1213
	maxRosterBytes = 64 << 10

	// roles in the roster (§16 decision 1): a member who can only view, or view and add photos
	roleView = 1
	roleAdd  = 2

	rosterAlbum     = 1
	rosterSelection = 2
	rosterPartner   = 3 // the whole library, kept filled by the owner's devices (docs/SHARING.md §18)
)

// hashB is H(x) of the spec: BLAKE2b-256 without a key.
func hashB(parts ...[]byte) [32]byte {
	h, _ := blake2b.New256(nil)
	for _, p := range parts {
		h.Write(p)
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// fingerprint is an account's fingerprint (§2.2): H("cipherfilm/fp/v1" ‖ sig_pubkey).
func fingerprint(sigPub []byte) [32]byte { return hashB([]byte(fpLabel), sigPub) }

// verifyHybrid checks a hybrid signature (§2.2): valid only if both the Ed25519 and the ML-DSA-44 part verify against
// the two halves of one sig_pubkey, over M = label ‖ 0x00 ‖ payload (ML-DSA with the context "cipherfilm").
func verifyHybrid(sigPub []byte, label string, payload, sig []byte) bool {
	if len(sigPub) != sigPubkeyLen || sigPub[0] != 0x01 || len(sig) != hybridSigLen || sig[0] != 0x01 {
		return false
	}
	m := make([]byte, 0, len(label)+1+len(payload))
	m = append(m, label...)
	m = append(m, 0)
	m = append(m, payload...)
	edOK := ed25519.Verify(ed25519.PublicKey(sigPub[1:1+ed25519.PublicKeySize]), m, sig[1:1+ed25519.SignatureSize])
	pk, err := mldsa.NewPublicKey(mldsa.MLDSA44(), sigPub[1+ed25519.PublicKeySize:])
	mlOK := err == nil && mldsa.Verify(pk, m, sig[1+ed25519.SignatureSize:], &mldsa.Options{Context: mldsaContext}) == nil
	return edOK && mlOK
}

// id16 is the 16 raw bytes of a server id (32 lowercase hex characters); nil for anything else.
func id16(id string) []byte {
	if !idRe.MatchString(id) {
		return nil
	}
	b, _ := hex.DecodeString(id)
	return b
}

// identityPayload is P of the identity statement (§2.3):
// id16(user_id) ‖ u16(len(email)) ‖ email ‖ sig_pubkey(1345) ‖ pubkey(32) ‖ kem_pubkey(1216).
func identityPayload(userID, email string, sigPub, pubkey, kemPubkey []byte) []byte {
	p := make([]byte, 0, 16+2+len(email)+len(sigPub)+len(pubkey)+len(kemPubkey))
	p = append(p, id16(userID)...)
	p = binary.BigEndian.AppendUint16(p, uint16(len(email)))
	p = append(p, email...)
	p = append(p, sigPub...)
	p = append(p, pubkey...)
	return append(p, kemPubkey...)
}

// ---- the roster (§2.7, with the member's role of §16) ----
//
//	P = id16(share_id) ‖ id16(owner_id) ‖ u8(kind) ‖ u64(seq) ‖ u32(epoch) ‖ H(share name blob)
//	    ‖ u16(n) ‖ n × [ id16(user_id) ‖ fp(32) ‖ H(grant)(32) ‖ u8(role: 1 view, 2 view and add) ]   sorted by user id
//	    ‖ u16(m) ‖ m × [ id16(link_id) ‖ H(wrapped key)(32) ‖ u64(expires_at) ‖ u8(has_password) ]       sorted by link id

type rosterMember struct {
	UserID    string
	FP        [32]byte
	GrantHash [32]byte
	Role      byte
}

type rosterLink struct {
	LinkID      string
	KeyHash     [32]byte
	ExpiresAt   uint64
	HasPassword byte
}

type roster struct {
	ShareID, OwnerID string
	Kind             byte
	Seq              uint64
	Epoch            uint32
	NameHash         [32]byte
	Members          []rosterMember
	Links            []rosterLink
}

var errRoster = errors.New("invalid roster")

// parseRoster reads a roster payload strictly: exact length, known kind, roles and flags, ids sorted and unique, the
// owner not among the members, seq and epoch from 1 (as web/src/crypto/share.ts decodeRoster).
func parseRoster(p []byte) (*roster, error) {
	if len(p) > maxRosterBytes {
		return nil, errRoster
	}
	rd := &byteReader{b: p}
	r := &roster{}
	r.ShareID = hex.EncodeToString(rd.take(16))
	r.OwnerID = hex.EncodeToString(rd.take(16))
	r.Kind = rd.u8()
	r.Seq = rd.u64()
	r.Epoch = rd.u32()
	copy(r.NameHash[:], rd.take(32))
	n := int(rd.u16())
	for i := 0; i < n && !rd.bad; i++ {
		var m rosterMember
		m.UserID = hex.EncodeToString(rd.take(16))
		copy(m.FP[:], rd.take(32))
		copy(m.GrantHash[:], rd.take(32))
		m.Role = rd.u8()
		if m.Role != roleView && m.Role != roleAdd || (i > 0 && m.UserID <= r.Members[i-1].UserID) || m.UserID == r.OwnerID {
			return nil, errRoster
		}
		r.Members = append(r.Members, m)
	}
	nl := int(rd.u16())
	for i := 0; i < nl && !rd.bad; i++ {
		var l rosterLink
		l.LinkID = hex.EncodeToString(rd.take(16))
		copy(l.KeyHash[:], rd.take(32))
		l.ExpiresAt = rd.u64()
		l.HasPassword = rd.u8()
		if l.HasPassword > 1 || (i > 0 && l.LinkID <= r.Links[i-1].LinkID) {
			return nil, errRoster
		}
		r.Links = append(r.Links, l)
	}
	if rd.bad || len(rd.b) != 0 || (r.Kind != rosterAlbum && r.Kind != rosterSelection && r.Kind != rosterPartner) || r.Seq == 0 || r.Epoch == 0 {
		return nil, errRoster
	}
	return r, nil
}

// encode writes the roster's payload (used by the tests, and so they and parseRoster agree on the layout).
func (r *roster) encode() []byte {
	p := append([]byte{}, id16(r.ShareID)...)
	p = append(p, id16(r.OwnerID)...)
	p = append(p, r.Kind)
	p = binary.BigEndian.AppendUint64(p, r.Seq)
	p = binary.BigEndian.AppendUint32(p, r.Epoch)
	p = append(p, r.NameHash[:]...)
	p = binary.BigEndian.AppendUint16(p, uint16(len(r.Members)))
	for _, m := range r.Members {
		p = append(p, id16(m.UserID)...)
		p = append(p, m.FP[:]...)
		p = append(p, m.GrantHash[:]...)
		p = append(p, m.Role)
	}
	p = binary.BigEndian.AppendUint16(p, uint16(len(r.Links)))
	for _, l := range r.Links {
		p = append(p, id16(l.LinkID)...)
		p = append(p, l.KeyHash[:]...)
		p = binary.BigEndian.AppendUint64(p, l.ExpiresAt)
		p = append(p, l.HasPassword)
	}
	return p
}

type byteReader struct {
	b   []byte
	bad bool
}

func (r *byteReader) take(n int) []byte {
	if r.bad || len(r.b) < n {
		r.bad = true
		return make([]byte, n)
	}
	out := r.b[:n]
	r.b = r.b[n:]
	return out
}
func (r *byteReader) u8() byte    { return r.take(1)[0] }
func (r *byteReader) u16() uint16 { return binary.BigEndian.Uint16(r.take(2)) }
func (r *byteReader) u32() uint32 { return binary.BigEndian.Uint32(r.take(4)) }
func (r *byteReader) u64() uint64 { return binary.BigEndian.Uint64(r.take(8)) }

// ---- the account's signing key and the lookup ----

// sharingOff answers a request that sharing being turned off forbids (§16 decision 4).
func sharingOff(w http.ResponseWriter) {
	writeJSON(w, 403, map[string]string{"error": "sharing is turned off on this server for this account", "code": "sharing_off"})
}

const settingSharingOff = "sharing_off"

// sharingServer: the administrator hasn't turned sharing off for the whole server.
func (a *App) sharingServer() bool { return a.setting(settingSharingOff) != "1" }

// sharingFor: sharing is on for the server and for this account (both default on). Off: no new shares, invitations or
// links; existing shares stay readable but can't grow.
func (a *App) sharingFor(userID string) bool {
	if !a.sharingServer() {
		return false
	}
	var off int
	if a.db.QueryRow(`SELECT sharing_off FROM users WHERE id=?`, userID).Scan(&off) != nil {
		return false
	}
	return off == 0
}

func (a *App) shareKeyRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/me/sig-pubkey/challenge", a.auth(false, a.sigPubkeyChallenge))
	m.HandleFunc("PUT /api/me/sig-pubkey", a.auth(false, a.putSigPubkey))
	m.HandleFunc("GET /api/users/lookup", a.auth(false, a.lookupUser))
	m.HandleFunc("GET /api/admin/sharing", a.auth(true, a.adminSharing))
	m.HandleFunc("PATCH /api/admin/sharing", a.auth(true, a.adminPatchSharing))
	m.HandleFunc("PATCH /api/admin/users/{id}/sharing", a.auth(true, a.adminPatchUserSharing))
}

// labelPossession is the context of the proof that a device holds the account's X25519 private key (§2.3).
const labelPossession = "cipherfilm/sigkey-possession/v1"

// sigPubkeyChallenge gives the session a fresh secret sealed to the account's X25519 key (users.pubkey, set at
// registration and never changed): only a device that holds the private key, which only the master key opens, reads
// it. The first publication of a signing key answers it (possession), so a stolen session alone can't publish a key
// of its own for an account that has none yet. One open challenge per session, used up by the next PUT.
func (a *App) sigPubkeyChallenge(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	a.possessionChallenge(w, u, s, a.sigProof)
}

// possessionChallenge seals a fresh 32-byte secret to the account's X25519 key and keeps it for the session in store
// (5 minutes, one per session, used up by the next answer). Sealed to X25519 alone on purpose: a live, one-time proof
// bound to the session, of no use to anyone who records it and breaks X25519 later (docs/THREAT_MODEL.md).
func (a *App) possessionChallenge(w http.ResponseWriter, u *user, s *session, store *challengeStore) {
	pub, err := b64.DecodeString(u.Pubkey)
	if err != nil || len(pub) != 32 {
		fail(w, 400, "invalid account key")
		return
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		fail(w, 500, "server error")
		return
	}
	sealed, err := box.SealAnonymous(nil, secret, (*[32]byte)(pub), rand.Reader)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	store.put(s.IDHash, &waChallenge{userID: u.ID, secret: secret, expires: a.now().Add(waTTL)}, a.now())
	writeJSON(w, 200, map[string]string{"challenge": b64.EncodeToString(sealed)})
}

// labelKEMPossession is the context of the same proof for the X-Wing key being set (handlers_auth.go putKEMPubkey).
const labelKEMPossession = "cipherfilm/kem-possession/v1"

// possessionMAC is the answer to a challenge: BLAKE2b-256 keyed with the secret, over the label, the user id and the
// signing key being published (web/src/crypto/sign.ts possessionProof).
func possessionMAC(secret []byte, userID string, sigPubkey []byte) []byte {
	return possessionMACFor(labelPossession, secret, userID, sigPubkey)
}

// possessionMACFor is the answer for the key being set under the label: the signing key (labelPossession) or the
// X-Wing key (labelKEMPossession, web/src/crypto/sign.ts kemPossessionProof).
func possessionMACFor(label string, secret []byte, userID string, key []byte) []byte {
	h, _ := blake2b.New256(secret)
	h.Write([]byte(label))
	h.Write([]byte{0})
	h.Write([]byte(userID))
	h.Write([]byte{0})
	h.Write(key)
	return h.Sum(nil)
}

type sigPubkeyReq struct {
	SigPubkey   string          `json:"sig_pubkey"`
	IdentitySig string          `json:"identity_sig"`
	Possession  string          `json:"possession"` // the answer to POST /api/me/sig-pubkey/challenge (a first key)
	CurrentAuth string          `json:"current_auth"`
	Code        string          `json:"code"`
	Passkey     json.RawMessage `json:"passkey"`
}

// putSigPubkey publishes the account's signing key with its identity statement (§2.3). The server checks the statement
// over its own copy of the account's id, e-mail, X25519 key and X-Wing key, so nothing that fails to verify is handed
// out. Setting it when there is none takes the answer to a challenge only the account's private key opens
// (sigPubkeyChallenge), so a stolen session can't publish a key of its own for an account that has none yet; the same
// key again (with a new statement, after the X-Wing key changed) takes the session alone, since the statement verifies
// only under that key; replacing a different key takes the password and, with two-step sign-in, the second step, as
// a password change does: the server can't tell that a key comes from the master key, and a stolen session must not
// swap the key contacts pin.
func (a *App) putSigPubkey(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req sigPubkeyReq
	if !readJSON(w, r, &req) {
		return
	}
	sp, err1 := b64.DecodeString(req.SigPubkey)
	sig, err2 := b64.DecodeString(req.IdentitySig)
	if err1 != nil || err2 != nil || len(sp) != sigPubkeyLen || len(sig) != hybridSigLen {
		fail(w, 400, "invalid request")
		return
	}
	pub, err1 := b64.DecodeString(u.Pubkey)
	kem, err2 := b64.DecodeString(u.KEMPubkey)
	if err1 != nil || err2 != nil || len(kem) != kemPubkeyLen {
		fail(w, 400, "set the X-Wing key first")
		return
	}
	if !verifyHybrid(sp, labelIdentity, identityPayload(u.ID, u.Email, sp, pub, kem), sig) {
		fail(w, 400, "the identity statement doesn't verify")
		return
	}
	if u.SigPubkey == "" {
		// a first key: the device must show it holds the account's private key (a stolen session doesn't)
		ch := a.sigProof.take(s.IDHash, a.now())
		got, err := b64.DecodeString(req.Possession)
		if ch == nil || ch.userID != u.ID || err != nil || !hmac.Equal(got, possessionMAC(ch.secret, u.ID, sp)) {
			writeJSON(w, 403, map[string]string{"error": "this device couldn't show it holds your account's key; try again", "code": "possession"})
			return
		}
	}
	if u.SigPubkey == "" || u.SigPubkey == req.SigPubkey {
		// only over what was read: a replacement that ran meanwhile isn't undone, and the X-Wing key signed is the
		// account's still
		res, err := a.db.Exec(`UPDATE users SET sig_pubkey=?, identity_sig=? WHERE id=? AND sig_pubkey IN ('',?) AND kem_pubkey=?`,
			req.SigPubkey, req.IdentitySig, u.ID, req.SigPubkey, u.KEMPubkey)
		if rowsAffected(res, err) != 1 {
			fail(w, 409, "your account changed meanwhile; try again")
			return
		}
		a.changed(u.ID, tShares)
		noContent(w)
		return
	}
	if req.CurrentAuth == "" {
		writeJSON(w, 409, map[string]string{"error": "a different sharing key is set; confirm with your password to replace it", "code": "sig_key_set"})
		return
	}
	at, ok := reserve(slot{a.loginAcct, "sigkey|" + s.IDHash, true})
	if !ok {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if !a.proofOK(w, r, u, s, at, req.CurrentAuth) {
		return
	}
	if !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	checked := u.twoFactor()
	res, err := a.db.Exec(`UPDATE users SET sig_pubkey=?, identity_sig=? WHERE id=? AND auth_hash=? AND status='active' AND sig_pubkey=? AND kem_pubkey=?
		AND (? OR `+noSecondStep+`)`, req.SigPubkey, req.IdentitySig, u.ID, u.AuthHash, u.SigPubkey, u.KEMPubkey, checked)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	if rowsAffected(res, nil) != 1 {
		if !stepUpLate(w, a.db, u.ID, checked) {
			fail(w, 409, "your account changed meanwhile; try again")
		}
		return
	}
	at.success()
	a.audit(u.Email, "changed their sharing key", u.Email, "")
	a.changed(u.ID, tShares)
	a.pingSharesOf(u.ID) // the people they share with see the new key (and their apps the changed-key warning)
	noContent(w)
}

// publicKeys is what a client needs of another account to share with it: its keys and identity statement.
type publicKeys struct {
	UserID      string `json:"user_id"`
	Email       string `json:"email"`
	SigPubkey   string `json:"sig_pubkey"`
	IdentitySig string `json:"identity_sig"`
	Pubkey      string `json:"pubkey"`
	KEMPubkey   string `json:"kem_pubkey"`
}

const lookupsPerWindow = 30

// lookupUser finds an account to share with by its e-mail (§3.1). 404 alike for no such account, a disabled one,
// oneself, one without a sharing key (it never opened an updated app) and one with sharing turned off: none of them
// can be invited. Counted per session (30 per 15 minutes), found or not: it tells whether an e-mail has an account here.
func (a *App) lookupUser(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	if !a.lookups.take(s.IDHash) {
		fail(w, 429, "too many lookups, try later")
		return
	}
	email, ok := normEmail(r.URL.Query().Get("email"))
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	var k publicKeys
	var off int
	err := a.db.QueryRow(`SELECT id,email,sig_pubkey,identity_sig,pubkey,kem_pubkey,sharing_off FROM users WHERE email=? AND status='active'`, email).
		Scan(&k.UserID, &k.Email, &k.SigPubkey, &k.IdentitySig, &k.Pubkey, &k.KEMPubkey, &off)
	if err != nil || k.UserID == u.ID || k.SigPubkey == "" || k.KEMPubkey == "" || off != 0 {
		fail(w, 404, "not found")
		return
	}
	writeJSON(w, 200, k)
}

// ---- the administrator's switches (§16 decision 4) ----

func (a *App) adminSharing(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	off := []map[string]string{}
	rows, err := a.db.Query(`SELECT id,email FROM users WHERE sharing_off<>0 ORDER BY email`)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id, email string
		if rows.Scan(&id, &email) == nil {
			off = append(off, map[string]string{"id": id, "email": email})
		}
	}
	writeJSON(w, 200, map[string]any{"enabled": a.sharingServer(), "users_off": off})
}

func (a *App) adminPatchSharing(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if !readJSON(w, r, &req) || req.Enabled == nil {
		fail(w, 400, "invalid request")
		return
	}
	v := "0"
	if !*req.Enabled {
		v = "1"
	}
	if _, err := a.db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, settingSharingOff, v); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.audit(u.Email, map[bool]string{true: "turned sharing on", false: "turned sharing off"}[*req.Enabled], "", "server")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) adminPatchUserSharing(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if !readJSON(w, r, &req) || req.Enabled == nil {
		fail(w, 400, "invalid request")
		return
	}
	target, err := a.userByID(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	off := 0
	if !*req.Enabled {
		off = 1
	}
	if _, err := a.db.Exec(`UPDATE users SET sharing_off=? WHERE id=?`, off, target.ID); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.audit(u.Email, map[bool]string{true: "turned sharing on", false: "turned sharing off"}[*req.Enabled], target.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// pingSharesOf tells everyone in a share the account owns or is a member of that the share changed.
func (a *App) pingSharesOf(userID string) {
	rows, err := a.db.Query(`SELECT id FROM shares WHERE owner_id=? UNION SELECT share_id FROM share_members WHERE user_id=?`, userID, userID)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	a.pingShares(ids...)
}

// sharePeople is the owner and every member (invited and joined) of the shares, each once.
func (a *App) sharePeople(q queryer, ids ...string) []string {
	if len(ids) == 0 {
		return nil
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, 0, 2*len(ids))
	for _, id := range ids {
		args = append(args, id)
	}
	for _, id := range ids {
		args = append(args, id)
	}
	rows, err := q.Query(`SELECT owner_id FROM shares WHERE id IN (`+ph+`) UNION SELECT user_id FROM share_members WHERE share_id IN (`+ph+`)`, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			out = append(out, id)
		}
	}
	return out
}

type queryer interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

// pingShares sends the "shares" live update to everyone in these shares.
func (a *App) pingShares(ids ...string) {
	a.pingPeople(a.sharePeople(a.db, ids...))
}

func (a *App) pingPeople(people []string) {
	for _, p := range people {
		a.changed(p, tShares)
	}
}

// sharesOfItems is the shares that hold any of the items (for the pings of item changes, §6.4).
func (a *App) sharesOfItems(ids []string) []string {
	if len(ids) == 0 {
		return nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	rows, err := a.db.Query(`SELECT DISTINCT share_id FROM share_items WHERE item_id IN (`+strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")+`)`, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			out = append(out, id)
		}
	}
	return out
}
