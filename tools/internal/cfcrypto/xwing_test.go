package cfcrypto

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// testdata/xwing.json was written by libsodium 1.0.22 (testdata/xwing-gen.c); the Go X-Wing must match it.
type xwingVectors struct {
	MasterKey      string `json:"master_key"`
	KemSeed        string `json:"kem_seed"`
	KemPubkey      string `json:"kem_pubkey"`
	KemCT          string `json:"kem_ct"`
	KemSS          string `json:"kem_ss"`
	ItemID         string `json:"item_id"`
	ItemKey        string `json:"item_key"`
	WrappedItemKey string `json:"wrapped_item_key"`
	IndexJSON      string `json:"index_json"`
	IndexEntry     string `json:"index_entry"`
}

func loadXWing(t *testing.T) (v xwingVectors, master []byte, k *XWingKey) {
	t.Helper()
	raw, err := os.ReadFile(xwingVectorPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	master = xwHex(t, v.MasterKey)
	if k, err = NewXWingKey(KEMSeed(master)); err != nil {
		t.Fatal(err)
	}
	return v, master, k
}

func xwHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func xwB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := B64.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestXWingKeyPair(t *testing.T) {
	v, master, k := loadXWing(t)
	if !bytes.Equal(KEMSeed(master), xwHex(t, v.KemSeed)) {
		t.Fatal("kemSeed differs from libsodium's")
	}
	pk := k.PublicKey()
	if len(pk) != XWingPKLen || !bytes.Equal(pk, xwB64(t, v.KemPubkey)) {
		t.Fatal("public key differs from libsodium's")
	}
	ss, err := k.Decapsulate(xwHex(t, v.KemCT))
	if err != nil || !bytes.Equal(ss, xwHex(t, v.KemSS)) {
		t.Fatalf("shared secret differs from libsodium's (%v)", err)
	}
}

func TestXWingAllZeroX25519Rejected(t *testing.T) {
	v, _, k := loadXWing(t)
	ct := xwHex(t, v.KemCT)
	for i := 1088; i < len(ct); i++ {
		ct[i] = 0 // low-order point: X25519 gives all zeros
	}
	if _, err := k.Decapsulate(ct); err == nil {
		t.Fatal("all-zero X25519 shared secret accepted")
	}
}

func TestSealedV3ItemKey(t *testing.T) {
	v, master, _ := loadXWing(t)
	blob := xwB64(t, v.WrappedItemKey)
	if len(blob) != SealedV3KeyLen || blob[0] != 3 {
		t.Fatalf("vector blob is %d bytes, version %d", len(blob), blob[0])
	}
	want := xwHex(t, v.ItemKey)
	got, err := OpenSealedV3ItemKey(blob, master, v.ItemID)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("item key did not open: %v", err)
	}
	ring := &KeyRing{master: master}
	if got, err := ring.ItemKey(blob, v.ItemID); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("keyRing did not open the version-3 key: %v", err)
	}
	if !IsSealed(blob) {
		t.Fatal("version 3 not treated as sealed")
	}

	wrongID := []byte(v.ItemID)
	wrongID[0] ^= 1
	if _, err := ring.ItemKey(blob, string(wrongID)); err == nil {
		t.Fatal("opened under another item id")
	}
	other := bytes.Clone(master)
	other[0] ^= 1
	if _, err := OpenSealedV3ItemKey(blob, other, v.ItemID); err == nil {
		t.Fatal("opened with another master key")
	}
	for _, i := range []int{1, 1087, 1088, 1119, 1120, 1121, 1144, 1145, len(blob) - 1} { // ct (ML-KEM, X25519), nonce, ciphertext, tag
		b := bytes.Clone(blob)
		b[i] ^= 1
		if _, err := ring.ItemKey(b, v.ItemID); err == nil {
			t.Fatalf("opened with byte %d flipped", i)
		}
	}
	for _, b := range [][]byte{blob[:len(blob)-1], append(bytes.Clone(blob), 0), {3}, nil} {
		if _, err := OpenSealedV3ItemKey(b, master, v.ItemID); err == nil {
			t.Fatalf("opened a %d-byte blob", len(b))
		}
		ring.ItemKey(b, v.ItemID) // must not panic
	}
}

func TestSealedV3IndexEntry(t *testing.T) {
	v, _, k := loadXWing(t)
	blob := xwB64(t, v.IndexEntry)
	pt, err := OpenSealedV3(blob, k, "sealed/index")
	if err != nil || len(pt) < 16 {
		t.Fatalf("index entry did not open: %v", err)
	}
	if !bytes.Equal(pt[:16], xwHex(t, v.ItemID)) {
		t.Fatal("index entry carries another item id")
	}
	if j, err := Unpad(pt[16:]); err != nil || string(j) != v.IndexJSON || len(pt[16:])%512 != 0 {
		t.Fatalf("index entry unpads to %q (%v)", j, err)
	}
	if _, err := OpenSealedV3(blob, k, "sealed/item"); err == nil {
		t.Fatal("index entry opened under the item label")
	}
}

const xwingVectorPath = "../../decrypt/testdata/xwing.json"
