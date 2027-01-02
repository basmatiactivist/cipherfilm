package cfcrypto

import (
	"bytes"
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"
	"crypto/sha3"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// The official X-Wing vectors (draft-connolly-cfrg-xwing-kem-11, ../decrypt/testdata/xwing-official.txt says where from): the
// Go X-Wing makes the same key pair from each seed and the same shared secret from each ciphertext, and the
// encapsulation below, written from the draft for this test only, the same ciphertext from each eseed.
type xwingOfficial struct{ Seed, Eseed, SS, SK, PK, CT string }

func loadXWingOfficial(t *testing.T, path string) []xwingOfficial {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var vs []xwingOfficial
	if err := json.Unmarshal(raw, &vs); err != nil {
		t.Fatal(err)
	}
	if len(vs) != 3 {
		t.Fatalf("%d official vectors, want 3", len(vs))
	}
	return vs
}

func officialHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// xwingEncapsulateDerand is the draft's EncapsulateDerand: eseed = ML-KEM randomness(32) || X25519 ephemeral secret(32).
func xwingEncapsulateDerand(t *testing.T, pk, eseed []byte) (ct, ss []byte) {
	t.Helper()
	ek, err := mlkem.NewEncapsulationKey768(pk[:1184])
	if err != nil {
		t.Fatal(err)
	}
	ssM, ctM, err := mlkemtest.Encapsulate768(ek, eseed[:32])
	if err != nil {
		t.Fatal(err)
	}
	eph, err := ecdh.X25519().NewPrivateKey(eseed[32:64])
	if err != nil {
		t.Fatal(err)
	}
	pkX, err := ecdh.X25519().NewPublicKey(pk[1184:])
	if err != nil {
		t.Fatal(err)
	}
	ssX, err := eph.ECDH(pkX)
	if err != nil {
		t.Fatal(err)
	}
	ctX := eph.PublicKey().Bytes()
	h := sha3.New256()
	for _, b := range [][]byte{ssM, ssX, ctX, pk[1184:], {0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c}} {
		h.Write(b)
	}
	return append(ctM, ctX...), h.Sum(nil)
}

func TestXWingOfficialVectors(t *testing.T) {
	for i, v := range loadXWingOfficial(t, xwingOfficialPath) {
		seed, pk, ct, ss := officialHex(t, v.Seed), officialHex(t, v.PK), officialHex(t, v.CT), officialHex(t, v.SS)
		if !bytes.Equal(officialHex(t, v.SK), seed) {
			t.Fatalf("vector %d: sk is not the seed", i)
		}
		k, err := NewXWingKey(seed)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(k.PublicKey(), pk) {
			t.Fatalf("vector %d: public key differs from the draft's", i)
		}
		gotCT, gotSS := xwingEncapsulateDerand(t, pk, officialHex(t, v.Eseed))
		if !bytes.Equal(gotCT, ct) || !bytes.Equal(gotSS, ss) {
			t.Fatalf("vector %d: encapsulation differs from the draft's", i)
		}
		if got, err := k.Decapsulate(ct); err != nil || !bytes.Equal(got, ss) {
			t.Fatalf("vector %d: decapsulation differs from the draft's (%v)", i, err)
		}
	}
}

func TestXWingWrongLengthRejected(t *testing.T) {
	v := loadXWingOfficial(t, xwingOfficialPath)[0]
	k, err := NewXWingKey(officialHex(t, v.Seed))
	if err != nil {
		t.Fatal(err)
	}
	ct := officialHex(t, v.CT)
	for _, bad := range [][]byte{nil, ct[:1088], ct[:len(ct)-1], append(bytes.Clone(ct), 0)} {
		if _, err := k.Decapsulate(bad); err == nil {
			t.Fatalf("a %d-byte ciphertext was accepted", len(bad))
		}
	}
	if _, err := NewXWingKey(officialHex(t, v.Seed)[:31]); err == nil {
		t.Fatal("a 31-byte seed was accepted")
	}
}

func TestXWingOfficialAllZeroX25519Rejected(t *testing.T) {
	v := loadXWingOfficial(t, xwingOfficialPath)[0]
	k, err := NewXWingKey(officialHex(t, v.Seed))
	if err != nil {
		t.Fatal(err)
	}
	// X25519 low-order points (here: 0 and 1, with a valid ML-KEM part) give an all-zero shared secret
	for _, lo := range []byte{0, 1} {
		ct := officialHex(t, v.CT)
		clear(ct[1088:])
		ct[1088] = lo
		if _, err := k.Decapsulate(ct); err == nil {
			t.Fatalf("all-zero X25519 shared secret accepted (point %d)", lo)
		}
	}
}

const xwingOfficialPath = "../../decrypt/testdata/xwing-official.json"
