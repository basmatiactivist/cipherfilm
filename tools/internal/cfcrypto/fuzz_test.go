package cfcrypto

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/curve25519"
	naclbox "golang.org/x/crypto/nacl/box"
)

// Everything a backup folder or a server sends is untrusted: the parsers below must reject any bytes cleanly, never
// panic, and only ever accept what they were built to accept. `go test` runs the seeds; `go test -fuzz=Name` explores.

var fuzzKey = bytes.Repeat([]byte{7}, 32)

const fuzzID = "0123456789abcdef0123456789abcdef"

func sealFor(t testing.TB, plain, key []byte, label, owner string) []byte {
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		t.Fatal(err)
	}
	nonce := bytes.Repeat([]byte{1}, 24)
	return aead.Seal(append([]byte{1}, nonce...), nonce, plain, adFor(label, owner))
}

func mustB64(s string) []byte { b, _ := B64.DecodeString(s); return b }

func FuzzOpenWrapped(f *testing.F) {
	f.Add(sealFor(f, []byte("item key"), fuzzKey, "wrap/item", fuzzID), "wrap/item", fuzzID)
	f.Add(sealFor(f, append([]byte(`{"name":"a.jpg"}`), 0x80, 0, 0), fuzzKey, "meta", fuzzID), "meta", fuzzID)
	f.Add([]byte{1}, "", "")
	f.Add([]byte{}, "meta", "x")
	f.Fuzz(func(t *testing.T, blob []byte, label, owner string) {
		pt, err := Open(blob, fuzzKey, label, owner)
		if err == nil && len(pt) != len(blob)-1-24-16 {
			t.Fatalf("opened %d bytes from a %d-byte blob", len(pt), len(blob))
		}
		DecryptMeta(blob, fuzzKey, owner)
		DecryptAlbumName(blob, fuzzKey, owner)
	})
}

func FuzzUnpad(f *testing.F) {
	f.Add([]byte{0x80})
	f.Add([]byte{'a', 0x80, 0, 0})
	f.Add([]byte{0, 0})
	f.Add([]byte{})
	f.Fuzz(func(t *testing.T, b []byte) {
		out, err := Unpad(b)
		if err != nil {
			return
		}
		if len(out) >= len(b) || b[len(out)] != 0x80 || !bytes.Equal(out, b[:len(out)]) {
			t.Fatalf("unpad(%x) = %x", b, out)
		}
	})
}

func FuzzOpenSealedItemKey(f *testing.F) {
	pub, priv, err := naclbox.GenerateKey(rand.Reader)
	if err != nil {
		f.Fatal(err)
	}
	pk, err := curve25519.X25519(priv[:], curve25519.Basepoint)
	if err != nil || !bytes.Equal(pk, pub[:]) {
		f.Fatal("key pair mismatch")
	}
	idBytes := []byte{0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef}
	sealed, err := naclbox.SealAnonymous([]byte{2}, append(bytes.Repeat([]byte{9}, 32), idBytes...), pub, rand.Reader)
	if err != nil {
		f.Fatal(err)
	}
	f.Add(sealed, fuzzID)
	f.Add(sealed, "ffffffffffffffffffffffffffffffff")
	f.Add(make([]byte, SealedItemKeyLen), fuzzID)
	f.Add([]byte{2}, "zz")
	if raw, err := os.ReadFile("../../decrypt/testdata/xwing.json"); err == nil { // a version-3 key (another master key: must not open)
		var v struct {
			Wrapped string `json:"wrapped_item_key"`
			ID      string `json:"item_id"`
		}
		if json.Unmarshal(raw, &v) == nil {
			if b, err := B64.DecodeString(v.Wrapped); err == nil {
				f.Add(b, v.ID)
			}
		}
	}
	f.Add([]byte{3}, fuzzID)
	ring := &KeyRing{master: fuzzKey, pk: pk, sk: priv[:]}
	f.Fuzz(func(t *testing.T, blob []byte, itemID string) {
		k, err := OpenSealedItemKey(blob, pk, priv[:], itemID)
		if err == nil && (len(k) != 32 || strings.ToLower(itemID) != fuzzID) {
			t.Fatalf("sealed key for %q opened (%d bytes)", itemID, len(k))
		}
		ring.ItemKey(blob, itemID)
	})
}

func FuzzDecryptSegment(f *testing.F) {
	var v struct {
		Files []struct {
			ID          string
			Size, Count int64
			Segment0    string
		}
	}
	if raw, err := os.ReadFile("../../decrypt/testdata/vectors.json"); err == nil && json.Unmarshal(raw, &v) == nil {
		for _, file := range v.Files {
			f.Add(mustB64(file.Segment0), file.ID, int64(0), file.Count, file.Size)
		}
	}
	f.Add(make([]byte, CipherLen(0)), fuzzID, int64(0), int64(1), int64(0))
	f.Add(make([]byte, CipherLen(10)), fuzzID, int64(0), int64(1), int64(10))
	f.Add([]byte{}, "", int64(-1), int64(0), int64(-5))
	f.Add([]byte{1, 2, 3}, fuzzID, int64(1<<40), int64(1<<62), int64(1<<62))
	f.Fuzz(func(t *testing.T, blob []byte, itemID string, i, count, total int64) {
		out, err := DecryptSegment(fuzzKey, itemID, i, count, total, blob)
		if err == nil && (int64(len(out)) > SegPlain || int64(len(blob)) != CipherLen(int64(len(out)))) {
			t.Fatalf("decrypted %d bytes from a %d-byte segment", len(out), len(blob))
		}
	})
}

func FuzzPadUnpad(f *testing.F) {
	f.Add([]byte(`{"name":"a.jpg"}`), 256)
	f.Add([]byte{}, 1)
	f.Add([]byte{0x80, 0, 0}, 16)
	f.Fuzz(func(t *testing.T, b []byte, block int) {
		if block <= 0 || block > 1<<16 {
			return
		}
		p := Pad(b, block)
		if len(p)%block != 0 || len(p) <= len(b) {
			t.Fatalf("pad(%d bytes, %d) = %d bytes", len(b), block, len(p))
		}
		got, err := Unpad(p)
		if err != nil || !bytes.Equal(got, b) {
			t.Fatalf("unpad(pad(%x)) = %x, %v", b, got, err)
		}
		Unpad(b)
	})
}
