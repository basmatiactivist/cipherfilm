package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The server's own sharing code against the vectors the web app wrote (tools/decrypt/testdata/sharing.json, from
// web/src/crypto/vectors.gen.test.ts): the identity payload, the hybrid signature check, fingerprints, and the
// roster's parser and encoder agree with the clients byte for byte, and the lengths the server checks are the ones
// the clients make. The Go tools and Android check the same file.

type sharingVec struct {
	Sign struct {
		SigPubkey string `json:"sig_pubkey"`
		FP        string `json:"fp"`
		Identity  struct {
			UserID    string `json:"user_id"`
			Email     string `json:"email"`
			Pubkey    string `json:"pubkey"`
			KemPubkey string `json:"kem_pubkey"`
			Payload   string `json:"payload"`
			Sig       string `json:"sig"`
		} `json:"identity"`
	} `json:"sign"`
	Share struct {
		ShareID string `json:"share_id"`
		OwnerID string `json:"owner_id"`
		Epoch   uint32 `json:"epoch"`
		Member  struct {
			UserID          string `json:"user_id"`
			Email           string `json:"email"`
			SigPubkey       string `json:"sig_pubkey"`
			FP              string `json:"fp"`
			Pubkey          string `json:"pubkey"`
			KemPubkey       string `json:"kem_pubkey"`
			IdentityPayload string `json:"identity_payload"`
			IdentitySig     string `json:"identity_sig"`
		} `json:"member"`
		Grant     struct{ Blob, Hash string } `json:"grant"`
		OwnerCopy string                      `json:"owner_copy"`
		Item      struct {
			KeyWrap string `json:"key_wrap"`
		} `json:"item"`
		Name   struct{ Blob, Hash string } `json:"name"`
		Roster struct {
			Payload string `json:"payload"`
			Sig     string `json:"sig"`
			Seq     uint64 `json:"seq"`
		} `json:"roster"`
	} `json:"share"`
	Link map[string]struct {
		LinkID      string   `json:"link_id"`
		Lookup      string   `json:"lookup"`
		Access      string   `json:"access"`
		WrappedKey  string   `json:"wrapped_key"`
		OwnerCopy   string   `json:"owner_copy"`
		OwnerCopyKL string   `json:"owner_copy_kl"`
		KDF         *linkKDF `json:"kdf"`
	} `json:"link"`
}

func sharingVectors(t *testing.T) sharingVec {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "tools", "decrypt", "testdata", "sharing.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v sharingVec
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func vb64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := b64.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func vhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestSharingVectorsIdentity(t *testing.T) {
	v := sharingVectors(t)
	for _, c := range []struct{ id, email, sigPub, pub, kem, payload, sig, fp string }{
		{v.Sign.Identity.UserID, v.Sign.Identity.Email, v.Sign.SigPubkey, v.Sign.Identity.Pubkey, v.Sign.Identity.KemPubkey, v.Sign.Identity.Payload, v.Sign.Identity.Sig, v.Sign.FP},
		{v.Share.Member.UserID, v.Share.Member.Email, v.Share.Member.SigPubkey, v.Share.Member.Pubkey, v.Share.Member.KemPubkey, v.Share.Member.IdentityPayload, v.Share.Member.IdentitySig, v.Share.Member.FP},
	} {
		email, ok := normEmail(c.email) // the server signs over the stored, normalised e-mail
		if !ok {
			t.Fatal("e-mail")
		}
		sp, kem := vb64(t, c.sigPub), vb64(t, c.kem)
		if len(sp) != sigPubkeyLen || len(kem) != kemPubkeyLen {
			t.Fatalf("lengths %d %d", len(sp), len(kem))
		}
		p := identityPayload(c.id, email, sp, vb64(t, c.pub), kem)
		if !bytes.Equal(p, vb64(t, c.payload)) {
			t.Fatalf("%s: the server's identity payload differs from the web's", c.id)
		}
		sig := vb64(t, c.sig)
		if !verifyHybrid(sp, labelIdentity, p, sig) {
			t.Fatalf("%s: identity statement doesn't verify on the server", c.id)
		}
		if verifyHybrid(sp, labelRoster, p, sig) || verifyHybrid(sp, labelIdentity, identityPayload(c.id, email+"x", sp, vb64(t, c.pub), kem), sig) {
			t.Fatal("identity statement accepted for another label or e-mail")
		}
		for _, at := range []int{0, 1, 64, 65, 2000, hybridSigLen - 1} {
			if verifyHybrid(sp, labelIdentity, p, flipB(sig, at)) {
				t.Fatalf("signature byte %d flipped accepted", at)
			}
		}
		if fp := fingerprint(sp); hex.EncodeToString(fp[:]) != c.fp {
			t.Fatal("fingerprint differs")
		}
	}
}

func flipB(b []byte, at int) []byte {
	c := bytes.Clone(b)
	c[at] ^= 1
	return c
}

func TestSharingVectorsRoster(t *testing.T) {
	v := sharingVectors(t)
	p, sig, owner := vb64(t, v.Share.Roster.Payload), vb64(t, v.Share.Roster.Sig), vb64(t, v.Sign.SigPubkey)
	r, err := parseRoster(p)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(r.encode(), p) {
		t.Fatal("the server's encoding of the parsed roster differs from the web's bytes")
	}
	if r.ShareID != v.Share.ShareID || r.OwnerID != v.Share.OwnerID || r.Kind != rosterAlbum || r.Seq != v.Share.Roster.Seq || r.Epoch != v.Share.Epoch {
		t.Fatalf("header %+v", r)
	}
	if r.NameHash != hashB(vb64(t, v.Share.Name.Blob)) || hex.EncodeToString(r.NameHash[:]) != v.Share.Name.Hash {
		t.Fatal("name hash")
	}
	if len(r.Members) != 2 || r.Members[0].UserID != v.Share.Member.UserID || r.Members[0].Role != roleAdd || r.Members[1].Role != roleView {
		t.Fatalf("members %+v", r.Members)
	}
	m := r.Members[0]
	if m.FP != fingerprint(vb64(t, v.Share.Member.SigPubkey)) || m.GrantHash != hashB(vb64(t, v.Share.Grant.Blob)) || hex.EncodeToString(m.GrantHash[:]) != v.Share.Grant.Hash {
		t.Fatal("member entry")
	}
	plain, pw := v.Link["plain"], v.Link["password"]
	if len(r.Links) != 2 || r.Links[0].LinkID != plain.LinkID || r.Links[0].HasPassword != 0 || r.Links[0].ExpiresAt != 0 ||
		r.Links[1].LinkID != pw.LinkID || r.Links[1].HasPassword != 1 || r.Links[1].ExpiresAt != 1767225600 ||
		r.Links[0].KeyHash != hashB(vb64(t, plain.WrappedKey)) || r.Links[1].KeyHash != hashB(vb64(t, pw.WrappedKey)) {
		t.Fatalf("links %+v", r.Links)
	}
	if !verifyHybrid(owner, labelRoster, p, sig) {
		t.Fatal("the web's roster signature doesn't verify on the server")
	}
	roleAt := 16 + 16 + 1 + 8 + 4 + 32 + 2 + 80
	if verifyHybrid(owner, labelRoster, flipB(p, roleAt), sig) || verifyHybrid(vb64(t, v.Share.Member.SigPubkey), labelRoster, p, sig) ||
		verifyHybrid(owner, labelIdentity, p, sig) {
		t.Fatal("roster signature accepted for a changed role, another signer or another label")
	}
	for name, b := range map[string][]byte{
		"role 3":          func() []byte { c := bytes.Clone(p); c[roleAt] = 3; return c }(),
		"owner as member": func() []byte { c := bytes.Clone(p); copy(c[79:95], c[16:32]); return c }(),
		"seq 0":           func() []byte { c := bytes.Clone(p); copy(c[33:41], make([]byte, 8)); return c }(),
		"epoch 0":         func() []byte { c := bytes.Clone(p); copy(c[41:45], make([]byte, 4)); return c }(),
	} {
		if _, err := parseRoster(b); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
}

// The sizes the server checks are what the clients make.
func TestSharingVectorsLengths(t *testing.T) {
	v := sharingVectors(t)
	if !validGrant(v.Share.Grant.Blob) || validGrant(b64.EncodeToString(vb64(t, v.Share.Grant.Blob)[1:])) {
		t.Fatal("grant length or version")
	}
	for _, w := range []string{v.Share.OwnerCopy, v.Share.Item.KeyWrap} {
		if checkLen(w, wrappedLen) != nil {
			t.Fatal("share wrap length")
		}
	}
	for name, l := range v.Link {
		lookup, access := b64.EncodeToString(vhex(t, l.Lookup)), b64.EncodeToString(vhex(t, l.Access))
		if digest32(lookup) == "" || digest32(access) == "" || digest32(lookup) == digest32(access) {
			t.Fatalf("%s: lookup/access", name)
		}
		if checkLen(l.WrappedKey, wrappedLen) != nil || checkLen(l.OwnerCopy, wrappedLen) != nil || checkLen(l.OwnerCopyKL, ownerCopyLen) != nil {
			t.Fatalf("%s: link wrap lengths", name)
		}
		if l.KDF != nil && !l.KDF.valid() {
			t.Fatalf("%s: the vectors' link kdf is outside the server's range", name)
		}
	}
}

// GET /api/shares hands out both keys the identity statements sign besides sig_pubkey, so a member's device can
// check the owner's and every member's statement (and so trust the e-mails it shows, §2.7).
func TestShareListCarriesIdentityKeys(t *testing.T) {
	e, ss := sharingEnv(t, 1)
	owner, bob := ss[0], ss[1]
	m := e.newShare(owner, "album")
	m.join(bob, roleView)
	_, out := bob.c.do("GET", "/api/shares", nil, false)
	sh := out["shares"].([]any)[0].(map[string]any)
	check := func(who map[string]any, s *sharer) {
		t.Helper()
		sp, pub, kem, sig := vb64(t, who["sig_pubkey"].(string)), vb64(t, who["pubkey"].(string)), vb64(t, who["kem_pubkey"].(string)), vb64(t, who["identity_sig"].(string))
		if !verifyHybrid(sp, labelIdentity, identityPayload(who["user_id"].(string), who["email"].(string), sp, pub, kem), sig) || who["user_id"] != s.id {
			t.Fatalf("identity of %v doesn't verify from the share list", who["email"])
		}
	}
	check(sh["owner"].(map[string]any), owner)
	check(sh["members"].([]any)[0].(map[string]any), bob)
}
