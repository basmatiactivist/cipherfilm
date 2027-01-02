package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/mldsa"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// testdata/sharing.json ("sign") was written by the web app's code (web/src/crypto/vectors.gen.test.ts, libsodium
// 1.0.23); Go must derive the same public keys from the seeds and accept the signatures, and nothing else.
type signVectors struct {
	MasterKey string `json:"master_key"`
	EdSeed    string `json:"ed_seed"`
	MLSeed    string `json:"ml_seed"`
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
	Message struct {
		Label   string `json:"label"`
		Payload string `json:"payload"`
		Sig     string `json:"sig"`
	} `json:"message"`
}

func loadSign(t *testing.T) signVectors {
	t.Helper()
	raw, err := os.ReadFile(sharingVectorPath)
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Sign signVectors `json:"sign"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v.Sign
}

func sgHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func sgB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := cfcrypto.B64.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The ML-DSA key libsodium makes from a seed equals FIPS 204 key generation from that seed (xi) in Go, and the
// Ed25519 key equals RFC 8032's (docs/SHARING.md section 11.3).
func TestSignKeysFromMaster(t *testing.T) {
	v := loadSign(t)
	master := sgHex(t, v.MasterKey)
	edSeed, mlSeed := cfcrypto.Derive(master, "SIGNED25", 1), cfcrypto.Derive(master, "SIGNMLDS", 1)
	if !bytes.Equal(edSeed, sgHex(t, v.EdSeed)) || !bytes.Equal(mlSeed, sgHex(t, v.MLSeed)) {
		t.Fatal("seeds differ from the vectors")
	}
	pk := sgB64(t, v.SigPubkey)
	if len(pk) != sigPubkeyLen || pk[0] != sigVersion {
		t.Fatalf("sig_pubkey: %d bytes, version %d", len(pk), pk[0])
	}
	if ed := ed25519.NewKeyFromSeed(edSeed).Public().(ed25519.PublicKey); !bytes.Equal(ed, pk[1:1+sigEdPKLen]) {
		t.Fatal("Ed25519 public key differs from Go's")
	}
	sk, err := mldsa.NewPrivateKey(mldsa.MLDSA44(), mlSeed)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(sk.PublicKey().Bytes(), pk[1+sigEdPKLen:]) {
		t.Fatal("ML-DSA-44 public key from libsodium differs from Go's FIPS 204 key generation")
	}
	fp, err := sigFingerprint(pk)
	if err != nil || hex.EncodeToString(fp) != v.FP {
		t.Fatalf("fingerprint %x (%v)", fp, err)
	}
	if _, err := sigFingerprint(pk[1:]); err == nil {
		t.Fatal("fingerprint of a short key")
	}
}

func TestSignVerifiesVectors(t *testing.T) {
	v := loadSign(t)
	pk := sgB64(t, v.SigPubkey)
	p, err := identityPayload(v.Identity.UserID, v.Identity.Email, pk, sgB64(t, v.Identity.Pubkey), sgB64(t, v.Identity.KemPubkey))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(p, sgB64(t, v.Identity.Payload)) {
		t.Fatal("identity payload differs from the web's")
	}
	idSig := sgB64(t, v.Identity.Sig)
	if !verifySig(pk, sigLabelID, p, idSig) {
		t.Fatal("identity signature doesn't verify")
	}
	msg, msgSig := sgHex(t, v.Message.Payload), sgB64(t, v.Message.Sig)
	if !verifySig(pk, v.Message.Label, msg, msgSig) {
		t.Fatal("message signature doesn't verify")
	}

	// refused: another label, payload or key, a flipped bit in either half or the version, wrong lengths
	if verifySig(pk, sigLabelRost, p, idSig) || verifySig(pk, sigLabelID, msg, idSig) || verifySig(pk, v.Message.Label, msg, idSig) {
		t.Fatal("signature accepted for another label or payload")
	}
	for _, at := range []int{0, 1, 64, 65, 66, 1000, sigLen - 1} {
		bad := bytes.Clone(idSig)
		bad[at] ^= 1
		if verifySig(pk, sigLabelID, p, bad) {
			t.Fatalf("signature with byte %d flipped accepted", at)
		}
	}
	for _, at := range []int{0, 1, 32, 33, sigPubkeyLen - 1} {
		bad := bytes.Clone(pk)
		bad[at] ^= 1
		if verifySig(bad, sigLabelID, p, idSig) {
			t.Fatalf("key with byte %d flipped accepted", at)
		}
	}
	if verifySig(pk, sigLabelID, p, idSig[:sigLen-1]) || verifySig(pk[:sigPubkeyLen-1], sigLabelID, p, idSig) || verifySig(pk, "bad\x00label", p, idSig) {
		t.Fatal("wrong lengths or label accepted")
	}
}

// Both halves are needed, and the ML-DSA half only counts with the context "cipherfilm". (Signing here is the test's
// own, to make the forgeries; the tools never sign.)
func TestSignNeedsBothHalvesAndContext(t *testing.T) {
	v := loadSign(t)
	master := sgHex(t, v.MasterKey)
	pk := sgB64(t, v.SigPubkey)
	edSk := ed25519.NewKeyFromSeed(cfcrypto.Derive(master, "SIGNED25", 1))
	mlSk, err := mldsa.NewPrivateKey(mldsa.MLDSA44(), cfcrypto.Derive(master, "SIGNMLDS", 1))
	if err != nil {
		t.Fatal(err)
	}
	label, payload := "cipherfilm/test/v1", []byte("payload")
	m := append(append([]byte(label), 0), payload...)
	ed := ed25519.Sign(edSk, m)
	mlWith := func(ctx string) []byte {
		s, err := mlSk.Sign(nil, m, &mldsa.Options{Context: ctx})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	join := func(ed, ml []byte) []byte { return append(append([]byte{sigVersion}, ed...), ml...) }
	if !verifySig(pk, label, payload, join(ed, mlWith(sigContext))) {
		t.Fatal("Go's own signature with the right context doesn't verify")
	}
	if verifySig(pk, label, payload, join(ed, mlWith(""))) || verifySig(pk, label, payload, join(ed, mlWith("cipherfilX"))) {
		t.Fatal("ML-DSA half with another context accepted")
	}
	other := ed25519.NewKeyFromSeed(make([]byte, 32))
	if verifySig(pk, label, payload, join(ed25519.Sign(other, m), mlWith(sigContext))) {
		t.Fatal("foreign Ed25519 half accepted")
	}
	webSig := sgB64(t, v.Message.Sig)
	if verifySig(pk, label, payload, join(webSig[1:1+sigEdLen], mlWith(sigContext))) {
		t.Fatal("Ed25519 half of another message accepted")
	}
}

func TestIdentityPayloadRefusesBadInput(t *testing.T) {
	v := loadSign(t)
	pk, pub, kem := sgB64(t, v.SigPubkey), sgB64(t, v.Identity.Pubkey), sgB64(t, v.Identity.KemPubkey)
	for _, c := range []struct {
		id, email     string
		sig, pub, kem []byte
	}{
		{"0F1E2D3C4B5A69788796A5B4C3D2E1F0", "a@b.c", pk, pub, kem},
		{"0f1e", "a@b.c", pk, pub, kem},
		{v.Identity.UserID, "  ", pk, pub, kem},
		{v.Identity.UserID, "a@b.c", pk[1:], pub, kem},
		{v.Identity.UserID, "a@b.c", pk, pub[1:], kem},
		{v.Identity.UserID, "a@b.c", pk, pub, kem[1:]},
	} {
		if _, err := identityPayload(c.id, c.email, c.sig, c.pub, c.kem); err == nil {
			t.Fatalf("accepted %q %q %d %d %d", c.id, c.email, len(c.sig), len(c.pub), len(c.kem))
		}
	}
}

const sharingVectorPath = "../../decrypt/testdata/sharing.json"
