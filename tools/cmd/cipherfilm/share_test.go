package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// tools/decrypt/testdata/sharing.json ("share", "link", "contacts") was written by the web app's code (web/src/crypto/
// vectors.gen.test.ts). Go opens everything with its own X-Wing, AEAD, Argon2id and BLAKE2b, derives the link values
// byte for byte, verifies the roster, and refuses every tampered or misdirected input.

type shareVectors struct {
	Sign struct {
		MasterKey string `json:"master_key"`
		SigPubkey string `json:"sig_pubkey"`
	} `json:"sign"`
	Share struct {
		ShareID  string `json:"share_id"`
		OwnerID  string `json:"owner_id"`
		Epoch    uint32 `json:"epoch"`
		ShareKey string `json:"share_key"`
		Member   struct {
			UserID          string `json:"user_id"`
			Email           string `json:"email"`
			MasterKey       string `json:"master_key"`
			SigPubkey       string `json:"sig_pubkey"`
			FP              string `json:"fp"`
			Pubkey          string `json:"pubkey"`
			KemPubkey       string `json:"kem_pubkey"`
			IdentityPayload string `json:"identity_payload"`
			IdentitySig     string `json:"identity_sig"`
		} `json:"member"`
		Grant struct {
			Blob string `json:"blob"`
			Hash string `json:"hash"`
		} `json:"grant"`
		OwnerCopy string `json:"owner_copy"`
		Item      struct {
			ID      string `json:"id"`
			ItemKey string `json:"item_key"`
			KeyWrap string `json:"key_wrap"`
		} `json:"item"`
		Name struct {
			Name string `json:"name"`
			Blob string `json:"blob"`
			Hash string `json:"hash"`
		} `json:"name"`
		Meta struct {
			Shared json.RawMessage `json:"shared"`
			Blob   string          `json:"blob"`
		} `json:"meta"`
		Roster struct {
			Payload string `json:"payload"`
			Sig     string `json:"sig"`
			Seq     uint64 `json:"seq"`
		} `json:"roster"`
	} `json:"share"`
	Link     map[string]linkVector `json:"link"`
	Contacts struct {
		UserID string          `json:"user_id"`
		Doc    json.RawMessage `json:"doc"`
		Blob   string          `json:"blob"`
	} `json:"contacts"`
	Partner struct {
		UserID  string          `json:"user_id"`
		Doc     json.RawMessage `json:"doc"`
		Blob    string          `json:"blob"`
		ShareID string          `json:"share_id"`
		Name    struct {
			Blob string `json:"blob"`
		} `json:"name"`
		Grant  string `json:"grant"`
		Roster struct {
			Payload string `json:"payload"`
			Sig     string `json:"sig"`
		} `json:"roster"`
	} `json:"partner"`
}

type linkVector struct {
	F           string `json:"f"`
	LinkID      string `json:"link_id"`
	Lookup      string `json:"lookup"`
	Base        string `json:"base"`
	KL          string `json:"k_l"`
	Access      string `json:"access"`
	WrappedKey  string `json:"wrapped_key"`
	OwnerCopy   string `json:"owner_copy"`
	OwnerCopyKL string `json:"owner_copy_kl"`
	Password    string `json:"password"`
	KDF         *struct {
		Salt string `json:"salt"`
		Ops  uint32 `json:"ops"`
		Mem  uint32 `json:"mem"`
	} `json:"kdf"`
}

func loadShare(t *testing.T) shareVectors {
	t.Helper()
	raw, err := os.ReadFile(sharingVectorPath)
	if err != nil {
		t.Fatal(err)
	}
	var v shareVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func flip(b []byte, at int) []byte {
	c := bytes.Clone(b)
	c[at] ^= 1
	return c
}

func TestShareGrant(t *testing.T) {
	v := loadShare(t).Share
	k, err := cfcrypto.NewXWingKey(cfcrypto.KEMSeed(sgHex(t, v.Member.MasterKey)))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(k.PublicKey(), sgB64(t, v.Member.KemPubkey)) {
		t.Fatal("member's X-Wing key differs from the web's")
	}
	g := sgB64(t, v.Grant.Blob)
	if len(g) != grantLen || hex.EncodeToString(hash32(g)) != v.Grant.Hash {
		t.Fatalf("grant: %d bytes, hash differs", len(g))
	}
	ks, err := openGrant(g, k, v.ShareID, v.Member.UserID, v.Epoch)
	if err != nil || hex.EncodeToString(ks) != v.ShareKey {
		t.Fatalf("grant didn't open to the share key (%v)", err)
	}
	other, _ := cfcrypto.NewXWingKey(cfcrypto.KEMSeed(sgHex(t, loadShare(t).Sign.MasterKey)))
	for name, f := range map[string]func() error{
		"wrong recipient": func() error { _, err := openGrant(g, k, v.ShareID, v.OwnerID, v.Epoch); return err },
		"wrong epoch":     func() error { _, err := openGrant(g, k, v.ShareID, v.Member.UserID, v.Epoch+1); return err },
		"wrong share":     func() error { _, err := openGrant(g, k, v.Item.ID, v.Member.UserID, v.Epoch); return err },
		"another key":     func() error { _, err := openGrant(g, other, v.ShareID, v.Member.UserID, v.Epoch); return err },
		"flipped ct":      func() error { _, err := openGrant(flip(g, 500), k, v.ShareID, v.Member.UserID, v.Epoch); return err },
		"flipped tag": func() error {
			_, err := openGrant(flip(g, len(g)-1), k, v.ShareID, v.Member.UserID, v.Epoch)
			return err
		},
		"version":          func() error { _, err := openGrant(flip(g, 0), k, v.ShareID, v.Member.UserID, v.Epoch); return err },
		"short":            func() error { _, err := openGrant(g[:len(g)-1], k, v.ShareID, v.Member.UserID, v.Epoch); return err },
		"bad id":           func() error { _, err := openGrant(g, k, "XYZ", v.Member.UserID, v.Epoch); return err },
		"epoch zero":       func() error { _, err := openGrant(g, k, v.ShareID, v.Member.UserID, 0); return err },
		"sealed/item open": func() error { _, err := cfcrypto.OpenSealedV3(g, k, "sealed/item"); return err },
	} {
		if f() == nil {
			t.Errorf("%s: grant opened", name)
		}
	}
}

func TestShareWraps(t *testing.T) {
	all := loadShare(t)
	v := all.Share
	master, ks, ik := sgHex(t, all.Sign.MasterKey), sgHex(t, v.ShareKey), sgHex(t, v.Item.ItemKey)
	if k, err := openShareOwnKey(sgB64(t, v.OwnerCopy), master, v.ShareID, v.Epoch); err != nil || !bytes.Equal(k, ks) {
		t.Fatalf("owner copy (%v)", err)
	}
	if k, err := unwrapShareItemKey(sgB64(t, v.Item.KeyWrap), ks, v.ShareID, v.Epoch, v.Item.ID); err != nil || !bytes.Equal(k, ik) {
		t.Fatalf("item key wrap (%v)", err)
	}
	if n, err := decryptShareName(sgB64(t, v.Name.Blob), ks, v.ShareID, v.Epoch); err != nil || n != v.Name.Name {
		t.Fatalf("name %q (%v)", n, err)
	}
	if hex.EncodeToString(hash32(sgB64(t, v.Name.Blob))) != v.Name.Hash {
		t.Fatal("name hash")
	}
	m, err := decryptSharedMeta(sgB64(t, v.Meta.Blob), ik, v.ShareID, v.Item.ID)
	if err != nil {
		t.Fatal(err)
	}
	var want map[string]json.RawMessage
	json.Unmarshal(v.Meta.Shared, &want)
	if len(m) != len(want) || m["gps"] != nil || m["make"] != nil || string(m["name"]) != string(want["name"]) {
		t.Fatalf("shared meta %v", m)
	}

	// refused: another epoch, share, item, key, label
	ow, kw, nb, mb := sgB64(t, v.OwnerCopy), sgB64(t, v.Item.KeyWrap), sgB64(t, v.Name.Blob), sgB64(t, v.Meta.Blob)
	for name, f := range map[string]func() error{
		"own: epoch":     func() error { _, err := openShareOwnKey(ow, master, v.ShareID, v.Epoch-1); return err },
		"own: share":     func() error { _, err := openShareOwnKey(ow, master, v.Item.ID, v.Epoch); return err },
		"own: key":       func() error { _, err := openShareOwnKey(ow, ks, v.ShareID, v.Epoch); return err },
		"own: flipped":   func() error { _, err := openShareOwnKey(flip(ow, 30), master, v.ShareID, v.Epoch); return err },
		"item: epoch":    func() error { _, err := unwrapShareItemKey(kw, ks, v.ShareID, v.Epoch+1, v.Item.ID); return err },
		"item: item":     func() error { _, err := unwrapShareItemKey(kw, ks, v.ShareID, v.Epoch, v.ShareID); return err },
		"item: share":    func() error { _, err := unwrapShareItemKey(kw, ks, v.Item.ID, v.Epoch, v.Item.ID); return err },
		"item: as own":   func() error { _, err := openShareOwnKey(kw, ks, v.ShareID, v.Epoch); return err },
		"item: master":   func() error { _, err := cfcrypto.UnwrapItemKey(kw, ks, v.Item.ID); return err },
		"name: epoch":    func() error { _, err := decryptShareName(nb, ks, v.ShareID, v.Epoch+1); return err },
		"name: share":    func() error { _, err := decryptShareName(nb, ks, v.Item.ID, v.Epoch); return err },
		"meta: item":     func() error { _, err := decryptSharedMeta(mb, ik, v.ShareID, v.ShareID); return err },
		"meta: key":      func() error { _, err := decryptSharedMeta(mb, ks, v.ShareID, v.Item.ID); return err },
		"meta: as item":  func() error { _, err := cfcrypto.DecryptMeta(mb, ik, v.Item.ID); return err },
		"meta: flipped":  func() error { _, err := decryptSharedMeta(flip(mb, 40), ik, v.ShareID, v.Item.ID); return err },
		"name: flipped":  func() error { _, err := decryptShareName(flip(nb, 40), ks, v.ShareID, v.Epoch); return err },
		"item: bad id":   func() error { _, err := unwrapShareItemKey(kw, ks, v.ShareID, v.Epoch, "ABC"); return err },
		"item: key size": func() error { _, err := unwrapShareItemKey(kw, ks[1:], v.ShareID, v.Epoch, v.Item.ID); return err },
	} {
		if f() == nil {
			t.Errorf("%s: opened", name)
		}
	}
}

func TestShareRoster(t *testing.T) {
	all := loadShare(t)
	v := all.Share
	p, sig, ownerPK := sgB64(t, v.Roster.Payload), sgB64(t, v.Roster.Sig), sgB64(t, all.Sign.SigPubkey)
	selfFP, grant, name := sgHex(t, v.Member.FP), sgB64(t, v.Grant.Blob), sgB64(t, v.Name.Blob)
	r, role, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, v.Roster.Seq, v.Member.UserID, selfFP, grant, name)
	if err != nil || role != roleAdd || r.Seq != v.Roster.Seq || len(r.Links) != 2 || !r.Links[1].HasPassword {
		t.Fatalf("roster check: %v, role %d", err, role)
	}
	fp, _ := sigFingerprint(sgB64(t, v.Member.SigPubkey))
	if !bytes.Equal(fp, selfFP) {
		t.Fatal("member fingerprint")
	}
	for i, l := range r.Links {
		lv := all.Link[map[int]string{0: "plain", 1: "password"}[i]]
		if l.LinkID != lv.LinkID || !bytes.Equal(l.KeyHash, hash32(sgB64(t, lv.WrappedKey))) {
			t.Fatalf("link %d of the roster", i)
		}
	}
	memberPK := sgB64(t, v.Member.SigPubkey)
	roleAt := 16 + 16 + 1 + 8 + 4 + 32 + 2 + 80
	for name, f := range map[string]func() error{
		"another signer": func() error {
			_, _, err := checkShareRoster(p, sig, memberPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Member.UserID, selfFP, grant, name)
			return err
		},
		"tampered role": func() error {
			_, _, err := checkShareRoster(flip(p, roleAt), sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Member.UserID, selfFP, grant, name)
			return err
		},
		"flipped ML-DSA half": func() error {
			_, _, err := checkShareRoster(p, flip(sig, 1000), ownerPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Member.UserID, selfFP, grant, name)
			return err
		},
		"rollback": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, v.Roster.Seq+1, v.Member.UserID, selfFP, grant, name)
			return err
		},
		"wrong epoch": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch+1, 0, v.Member.UserID, selfFP, grant, name)
			return err
		},
		"wrong share": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.Item.ID, v.OwnerID, v.Epoch, 0, v.Member.UserID, selfFP, grant, name)
			return err
		},
		"not a member": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Item.ID, selfFP, grant, name)
			return err
		},
		"another grant": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Member.UserID, selfFP, flip(grant, 9), name)
			return err
		},
		"another fingerprint": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Member.UserID, flip(selfFP, 0), grant, name)
			return err
		},
		"another name": func() error {
			_, _, err := checkShareRoster(p, sig, ownerPK, v.ShareID, v.OwnerID, v.Epoch, 0, v.Member.UserID, selfFP, grant, flip(name, 3))
			return err
		},
		"identity label": func() error {
			if verifySig(ownerPK, sigLabelID, p, sig) {
				return nil
			}
			return os.ErrInvalid
		},
	} {
		if f() == nil {
			t.Errorf("%s: roster accepted", name)
		}
	}
	// the parser alone: trailing byte, cut, unknown kind, unknown role, password flag 2
	for name, b := range map[string][]byte{
		"trailing": append(bytes.Clone(p), 0), "cut": p[:len(p)-1], "kind 3": func() []byte { c := bytes.Clone(p); c[32] = 3; return c }(),
		"role 0": func() []byte { c := bytes.Clone(p); c[roleAt] = 0; return c }(), "role 3": func() []byte { c := bytes.Clone(p); c[roleAt] = 3; return c }(),
		"has_password 2":  func() []byte { c := bytes.Clone(p); c[len(c)-1] = 2; return c }(),
		"unsorted":        func() []byte { c := bytes.Clone(p); copy(c[79+81:79+97], c[79:95]); return c }(),
		"owner as member": func() []byte { c := bytes.Clone(p); copy(c[79:95], c[16:32]); return c }(),
	} {
		if _, err := parseShareRoster(b); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
}

func TestShareLinks(t *testing.T) {
	all := loadShare(t)
	master, ks := sgHex(t, all.Sign.MasterKey), sgHex(t, all.Share.ShareKey)
	for name, lv := range all.Link {
		f := sgHex(t, lv.F)
		if hex.EncodeToString(linkLookup(f)) != lv.Lookup || hex.EncodeToString(cfcrypto.Derive(f, "LINKKEY1", 1)) != lv.Base {
			t.Fatalf("%s: lookup or base differs", name)
		}
		var salt []byte
		var ops, mem uint32
		if lv.KDF != nil {
			salt, ops, mem = sgB64(t, lv.KDF.Salt), lv.KDF.Ops, lv.KDF.Mem
		}
		kl, err := linkKey(f, lv.Password, salt, ops, mem)
		if err != nil || hex.EncodeToString(kl) != lv.KL || hex.EncodeToString(linkAccess(kl)) != lv.Access {
			t.Fatalf("%s: link key or access differs (%v)", name, err)
		}
		w := sgB64(t, lv.WrappedKey)
		if k, err := openLinkKey(w, kl, lv.LinkID, all.Share.Epoch); err != nil || !bytes.Equal(k, ks) {
			t.Fatalf("%s: wrapped key (%v)", name, err)
		}
		if g, k, err := openLinkOwnerCopy(sgB64(t, lv.OwnerCopy), master, lv.LinkID); err != nil || !bytes.Equal(g, f) || k != nil {
			t.Fatalf("%s: owner copy (%v)", name, err)
		}
		if g, k, err := openLinkOwnerCopy(sgB64(t, lv.OwnerCopyKL), master, lv.LinkID); err != nil || !bytes.Equal(g, f) || !bytes.Equal(k, kl) {
			t.Fatalf("%s: owner copy with K_L (%v)", name, err)
		}
		if _, err := openLinkKey(w, kl, lv.LinkID, all.Share.Epoch+1); err == nil {
			t.Fatalf("%s: wrapped key opened for another epoch", name)
		}
		if _, err := openLinkKey(w, kl, all.Share.ShareID, all.Share.Epoch); err == nil {
			t.Fatalf("%s: wrapped key opened for another link", name)
		}
		if _, _, err := openLinkOwnerCopy(sgB64(t, lv.OwnerCopy), kl, lv.LinkID); err == nil {
			t.Fatalf("%s: owner copy opened without the master key", name)
		}
		if lv.KDF != nil {
			if wrong, _ := linkKey(f, lv.Password+"!", salt, ops, mem); bytes.Equal(wrong, kl) {
				t.Fatal("another password gives the same key")
			}
			if nfd, _ := linkKey(f, "Sommer im Garten u\u0308", salt, ops, mem); !bytes.Equal(nfd, kl) {
				t.Fatal("the decomposed password isn't normalised to the same key")
			}
			if _, err := linkKey(f, lv.Password, salt, 1, mem); err == nil {
				t.Fatal("ops below the range accepted")
			}
			if nopw, _ := linkKey(f, "", nil, 0, 0); bytes.Equal(nopw, kl) {
				t.Fatal("the key without the password equals the one with it")
			}
		}
	}
}

func TestShareContacts(t *testing.T) {
	all := loadShare(t)
	master := sgHex(t, all.Sign.MasterKey)
	c := all.Contacts
	d, err := decryptContacts(sgB64(t, c.Blob), master, c.UserID, 7)
	if err != nil || d.V != 7 || d.C[all.Share.Member.UserID].K != all.Share.Member.SigPubkey {
		t.Fatalf("contacts (%v)", err)
	}
	if _, err := decryptContacts(sgB64(t, c.Blob), master, c.UserID, 8); err == nil {
		t.Fatal("rolled-back document accepted")
	}
	if _, err := decryptContacts(sgB64(t, c.Blob), master, all.Share.Member.UserID, 0); err == nil {
		t.Fatal("another account's document opened")
	}
	// the member's identity statement in the vectors verifies with Go
	m := all.Share.Member
	p, err := identityPayload(m.UserID, m.Email, sgB64(t, m.SigPubkey), sgB64(t, m.Pubkey), sgB64(t, m.KemPubkey))
	if err != nil || !bytes.Equal(p, sgB64(t, m.IdentityPayload)) || !verifySig(sgB64(t, m.SigPubkey), sigLabelID, p, sgB64(t, m.IdentitySig)) {
		t.Fatalf("member identity (%v)", err)
	}
}

// A partner share (docs/SHARING.md section 19): its settings document opens under the owner's master key only, and
// its roster is of kind 3, view only, without links; the member's check takes it.
func TestSharePartner(t *testing.T) {
	all := loadShare(t)
	master := sgHex(t, all.Sign.MasterKey)
	p := all.Partner
	padded, err := cfcrypto.Open(sgB64(t, p.Blob), cfcrypto.Derive(master, "PARTNERS", 0), "blob/partner", p.UserID)
	if err != nil {
		t.Fatalf("settings: %v", err)
	}
	js, err := cfcrypto.Unpad(padded)
	var got, want any
	if err != nil || json.Unmarshal(js, &got) != nil || json.Unmarshal(p.Doc, &want) != nil || !jsonEqual(got, want) {
		t.Fatalf("settings: %s (%v)", js, err)
	}
	if _, err := cfcrypto.Open(sgB64(t, p.Blob), cfcrypto.Derive(master, "PARTNERS", 0), "blob/partner", all.Share.Member.UserID); err == nil {
		t.Fatal("settings opened for another account")
	}
	m := all.Share.Member
	payload := sgB64(t, p.Roster.Payload)
	r, role, err := checkShareRoster(payload, sgB64(t, p.Roster.Sig), sgB64(t, all.Sign.SigPubkey), p.ShareID, all.Share.OwnerID, 1, 0,
		m.UserID, sgHex(t, m.FP), sgB64(t, p.Grant), sgB64(t, p.Name.Blob))
	if err != nil || r.Kind != kindPartner || role != roleView || len(r.Links) != 0 {
		t.Fatalf("partner roster: %+v %d %v", r, role, err)
	}
	// a partner roster whose member may add isn't one (the role byte is the last byte before the empty link list)
	bad := append([]byte(nil), payload...)
	bad[len(bad)-3] = roleAdd
	if _, err := parseShareRoster(bad); err == nil {
		t.Fatal("partner roster with an adding member accepted")
	}
	bad[len(bad)-3] = roleView
	if _, err := parseShareRoster(bad); err != nil {
		t.Fatalf("the same roster back: %v", err)
	}
}

func jsonEqual(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}
