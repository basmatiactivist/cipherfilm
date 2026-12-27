package main

import (
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"

	"github.com/dchest/blake2b"
	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

// Shared albums and share links (docs/SHARING.md sections 2.4 to 2.7 and 4.2), the reading side: opening what the
// web app and Android make, and checking rosters. The byte formats equal web/src/crypto/share.ts, link.ts and
// contacts.ts; testdata/sharing.json pins both. This file is the same in tools/decrypt and tools/upload. Integers are
// big-endian; "epoch" inside an associated data string is decimal.

const (
	shareKeyLen  = 32
	grantPTLen   = shareKeyLen + 4 + 16           // K_S || u32(epoch) || id16(share_id)
	grantLen     = sealedV3Head + grantPTLen + 16 // 1213
	maxRosterLen = 64 << 10
	roleView     = 1
	roleAdd      = 2
	kindAlbum    = 1
	kindSel      = 2
	kindPartner  = 3 // the owner's library, view only, no links (docs/SHARING.md section 19)
)

var shareIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

func shareIDs(ids ...string) error {
	for _, id := range ids {
		if !shareIDRe.MatchString(id) {
			return errors.New("bad id")
		}
	}
	return nil
}

func epochAD(shareID string, epoch uint32) string {
	return shareID + ":" + strconv.FormatUint(uint64(epoch), 10)
}

// hash32 is H(x) of the spec: BLAKE2b-256 without a key.
func hash32(x []byte) []byte {
	h := blake2b.New256()
	h.Write(x)
	return h.Sum(nil)
}

// openGrant opens K_S sealed to a member (section 2.5): only for this recipient, share and epoch.
func openGrant(blob []byte, k *xwingKey, shareID, recipientID string, epoch uint32) ([]byte, error) {
	if err := shareIDs(shareID, recipientID); err != nil || epoch == 0 {
		return nil, errors.New("bad grant request")
	}
	if len(blob) != grantLen || blob[0] != 3 {
		return nil, errors.New("unrecognised grant")
	}
	ad := "sealed/share\x00" + shareID + "\x00" + recipientID + "\x00" + strconv.FormatUint(uint64(epoch), 10)
	pt, err := openSealedV3(blob, k, ad)
	if err != nil {
		return nil, err
	}
	id, _ := hex.DecodeString(shareID)
	if len(pt) != grantPTLen || binary.BigEndian.Uint32(pt[shareKeyLen:]) != epoch || subtle.ConstantTimeCompare(pt[shareKeyLen+4:], id) != 1 {
		return nil, errors.New("grant for another share or epoch")
	}
	return pt[:shareKeyLen], nil
}

func openKey32(blob, key []byte, label, owner string) ([]byte, error) {
	k, err := open(blob, key, label, owner)
	if err != nil {
		return nil, err
	}
	if len(k) != 32 {
		return nil, errors.New("bad key length")
	}
	return k, nil
}

// openShareOwnKey opens the owner's copy of K_S (under the master key).
func openShareOwnKey(blob, master []byte, shareID string, epoch uint32) ([]byte, error) {
	if shareIDs(shareID) != nil {
		return nil, errors.New("bad id")
	}
	return openKey32(blob, master, "wrap/share/own", epochAD(shareID, epoch))
}

// unwrapShareItemKey opens an item key wrapped under K_S for this share, epoch and item.
func unwrapShareItemKey(blob, shareKey []byte, shareID string, epoch uint32, itemID string) ([]byte, error) {
	if shareIDs(shareID, itemID) != nil || len(shareKey) != shareKeyLen {
		return nil, errors.New("bad request")
	}
	return openKey32(blob, shareKey, "wrap/share/item", epochAD(shareID, epoch)+":"+itemID)
}

// decryptShareName opens the share's name: under KDF(K_S, "SHARENAM", epoch).
func decryptShareName(blob, shareKey []byte, shareID string, epoch uint32) (string, error) {
	if shareIDs(shareID) != nil || len(shareKey) != shareKeyLen {
		return "", errors.New("bad request")
	}
	padded, err := open(blob, kdfDerive(shareKey, "SHARENAM", uint64(epoch)), "share/name", epochAD(shareID, epoch))
	if err != nil {
		return "", err
	}
	n, err := unpad(padded)
	return string(n), err
}

// sharedMetaFields is the allow-list of section 3.6 (and gps, written only when the person adding included places).
var sharedMetaFields = map[string]bool{"name": true, "mime": true, "size": true, "lastModified": true, "capture_ts": true,
	"width": true, "height": true, "duration": true, "edit": true, "mv": true, "gps": true,
	"motion": true, "motion_of": true} // a motion photo's links (docs/MOTION.md), checked where they are read

// decryptSharedMeta opens the shared copy of an item's metadata (under KDF(itemKey, "SHAREMET", 0)) and keeps only
// the allowed fields, as the apps do.
func decryptSharedMeta(blob, itemKey []byte, shareID, itemID string) (map[string]json.RawMessage, error) {
	if shareIDs(shareID, itemID) != nil {
		return nil, errors.New("bad id")
	}
	padded, err := open(blob, kdfDerive(itemKey, "SHAREMET", 0), "share/meta", shareID+":"+itemID)
	if err != nil {
		return nil, err
	}
	js, err := unpad(padded)
	if err != nil {
		return nil, err
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(js, &m); err != nil || m == nil {
		return nil, errors.New("bad shared metadata")
	}
	for k := range m {
		if !sharedMetaFields[k] {
			delete(m, k)
		}
	}
	return m, nil
}

// ---- links (section 4.2) ----

func linkLookup(f []byte) []byte { return kdfDerive(f, "LINKLOOK", 1) }

// linkKey is K_L: KDF(f, "LINKKEY1", 1) without a password; with one, BLAKE2b-256 keyed with that over
// "cipherfilm link password v1" || Argon2id(32, NFC(password), salt, ops, mem).
func linkKey(f []byte, password string, salt []byte, ops, mem uint32) ([]byte, error) {
	if len(f) != 32 {
		return nil, errors.New("bad link secret")
	}
	base := kdfDerive(f, "LINKKEY1", 1)
	if salt == nil {
		return base, nil
	}
	if len(salt) != 16 || ops < 2 || ops > 10 || mem < 32<<20 || mem > 1<<30 {
		return nil, errors.New("unsupported password-hashing parameters")
	}
	pw := argon2.IDKey([]byte(norm.NFC.String(password)), salt, ops, mem/1024, 1, 32)
	h, err := blake2b.New(&blake2b.Config{Size: 32, Key: base})
	if err != nil {
		return nil, err
	}
	h.Write([]byte("cipherfilm link password v1"))
	h.Write(pw)
	return h.Sum(nil), nil
}

func linkAccess(kl []byte) []byte { return kdfDerive(kl, "LINKAUTH", 1) }

func openLinkKey(blob, kl []byte, linkID string, epoch uint32) ([]byte, error) {
	if shareIDs(linkID) != nil {
		return nil, errors.New("bad id")
	}
	return openKey32(blob, kl, "wrap/link/key", epochAD(linkID, epoch))
}

// openLinkOwnerCopy opens a link's owner copy and returns f; kl is K_L in the f || K_L form, nil in the first
// (f alone).
func openLinkOwnerCopy(blob, master []byte, linkID string) (f, kl []byte, err error) {
	if shareIDs(linkID) != nil {
		return nil, nil, errors.New("bad id")
	}
	pt, err := open(blob, master, "wrap/link/own", linkID)
	if err != nil {
		return nil, nil, err
	}
	switch len(pt) {
	case 32:
		return pt, nil, nil
	case 64:
		return pt[:32], pt[32:], nil
	}
	return nil, nil, errors.New("bad link secret length")
}

// ---- the roster (section 2.7, with the member's role of section 16) ----

type rosterMember struct {
	UserID    string
	FP        []byte
	GrantHash []byte
	Role      byte
}

type rosterLink struct {
	LinkID      string
	KeyHash     []byte
	ExpiresAt   uint64
	HasPassword bool
}

type shareRoster struct {
	ShareID, OwnerID string
	Kind             byte
	Seq              uint64
	Epoch            uint32
	NameHash         []byte
	Members          []rosterMember
	Links            []rosterLink
}

type rd struct {
	b   []byte
	bad bool
}

func (r *rd) take(n int) []byte {
	if r.bad || len(r.b) < n {
		r.bad = true
		return make([]byte, n)
	}
	out := r.b[:n]
	r.b = r.b[n:]
	return out
}

// parseShareRoster reads a roster strictly: exact length, known kind and roles, ids sorted and unique, the owner not
// among the members.
func parseShareRoster(p []byte) (*shareRoster, error) {
	bad := errors.New("invalid roster")
	if len(p) > maxRosterLen {
		return nil, bad
	}
	r := &rd{b: p}
	s := &shareRoster{ShareID: hex.EncodeToString(r.take(16)), OwnerID: hex.EncodeToString(r.take(16)), Kind: r.take(1)[0]}
	s.Seq = binary.BigEndian.Uint64(r.take(8))
	s.Epoch = binary.BigEndian.Uint32(r.take(4))
	s.NameHash = r.take(32)
	n := int(binary.BigEndian.Uint16(r.take(2)))
	for i := 0; i < n && !r.bad; i++ {
		m := rosterMember{UserID: hex.EncodeToString(r.take(16)), FP: r.take(32), GrantHash: r.take(32), Role: r.take(1)[0]}
		if (m.Role != roleView && m.Role != roleAdd) || (i > 0 && m.UserID <= s.Members[i-1].UserID) || m.UserID == s.OwnerID {
			return nil, bad
		}
		s.Members = append(s.Members, m)
	}
	nl := int(binary.BigEndian.Uint16(r.take(2)))
	for i := 0; i < nl && !r.bad; i++ {
		l := rosterLink{LinkID: hex.EncodeToString(r.take(16)), KeyHash: r.take(32)}
		l.ExpiresAt = binary.BigEndian.Uint64(r.take(8))
		hp := r.take(1)[0]
		if hp > 1 || (i > 0 && l.LinkID <= s.Links[i-1].LinkID) {
			return nil, bad
		}
		l.HasPassword = hp == 1
		s.Links = append(s.Links, l)
	}
	if r.bad || len(r.b) != 0 || (s.Kind != kindAlbum && s.Kind != kindSel && s.Kind != kindPartner) || s.Seq == 0 || s.Epoch == 0 {
		return nil, bad
	}
	// a partner share is view only and has no links: a roster that says otherwise isn't one
	if s.Kind == kindPartner {
		for _, m := range s.Members {
			if m.Role != roleView {
				return nil, bad
			}
		}
		if len(s.Links) != 0 {
			return nil, bad
		}
	}
	return s, nil
}

// checkShareRoster is a member's check of section 2.7 (WP8 uses it for exports): the owner's signature with the
// pinned key, no rollback below seenSeq, the share's ids and epoch, the member's own entry with its fingerprint and
// the grant's hash, the name blob's hash. Returns the member's role.
func checkShareRoster(payload, sig, ownerSigPubkey []byte, shareID, ownerID string, epoch uint32, seenSeq uint64,
	selfID string, selfFP, grant, nameEnc []byte) (*shareRoster, byte, error) {
	if !verifySig(ownerSigPubkey, sigLabelRost, payload, sig) {
		return nil, 0, errors.New("roster signature doesn't verify")
	}
	r, err := parseShareRoster(payload)
	if err != nil {
		return nil, 0, err
	}
	if r.ShareID != shareID || r.OwnerID != ownerID || r.Epoch != epoch {
		return nil, 0, errors.New("roster of another share or epoch")
	}
	if r.Seq < seenSeq {
		return nil, 0, fmt.Errorf("roster rolled back (seq %d, seen %d)", r.Seq, seenSeq)
	}
	if subtle.ConstantTimeCompare(r.NameHash, hash32(nameEnc)) != 1 {
		return nil, 0, errors.New("name doesn't match the roster")
	}
	for _, m := range r.Members {
		if m.UserID == selfID {
			if subtle.ConstantTimeCompare(m.FP, selfFP) != 1 || subtle.ConstantTimeCompare(m.GrantHash, hash32(grant)) != 1 {
				return nil, 0, errors.New("own entry doesn't match")
			}
			return r, m.Role, nil
		}
	}
	return nil, 0, errors.New("not a member")
}

// ---- contacts (section 2.6) ----

type contact struct {
	E  string `json:"e"`
	K  string `json:"k"`
	At int64  `json:"at"`
	OK bool   `json:"ok"`
}

type contactsDoc struct {
	V int64              `json:"v"`
	C map[string]contact `json:"c"`
	// the highest roster seq seen per share id, and the removed pins (user id -> key -> when), both optional
	R map[string]uint64           `json:"r,omitempty"`
	D map[string]map[string]int64 `json:"d,omitempty"`
}

// decryptContacts opens the account's contacts document; one older than seenV is refused (rollback).
func decryptContacts(blob, master []byte, userID string, seenV int64) (*contactsDoc, error) {
	if shareIDs(userID) != nil {
		return nil, errors.New("bad id")
	}
	padded, err := open(blob, kdfDerive(master, "CONTACTS", 0), "blob/contacts", userID)
	if err != nil {
		return nil, err
	}
	js, err := unpad(padded)
	if err != nil {
		return nil, err
	}
	var d contactsDoc
	if err := json.Unmarshal(js, &d); err != nil || d.V < 1 {
		return nil, errors.New("bad contacts document")
	}
	for id, c := range d.C {
		k, err := b64.DecodeString(c.K)
		if shareIDs(id) != nil || err != nil || len(k) != sigPubkeyLen || c.E == "" {
			return nil, errors.New("bad contacts document")
		}
	}
	if d.V < seenV {
		return nil, fmt.Errorf("contacts document rolled back (v %d, seen %d)", d.V, seenV)
	}
	return &d, nil
}
