package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// ---- vectors written by the web app's own crypto (tools/decrypt/testdata/vectors.json) ----

type vectors struct {
	Email, Password string
	KDF             cfcrypto.KDFParams `json:"kdf"`
	WrappedMasterPW string             `json:"wrapped_master_pw"`
	Files           []struct {
		ID             string
		Size           int64
		Count          int64
		WrappedItemKey string `json:"wrapped_item_key"`
		MetaEnc        string `json:"meta_enc"`
		Segment0       string
		SHA256, Name   string
	}
}

func mustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := cfcrypto.B64.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func loadVectors(t *testing.T) vectors {
	raw, err := os.ReadFile("../../decrypt/testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// Re-encrypting what the web app encrypted, with the same random header and nonces, must give the same bytes:
// then this tool writes exactly the app's format.
func TestEncryptionMatchesTheWebAppByteForByte(t *testing.T) {
	v := loadVectors(t)
	_, kek, err := deriveFromPassword(v.Password, v.KDF)
	if err != nil {
		t.Fatal(err)
	}
	master, err := unlockMasterKey(v.Email, kek, mustB64(t, v.WrappedMasterPW))
	if err != nil {
		t.Fatalf("password unlock: %v", err)
	}
	if _, kek2, _ := deriveFromPassword(v.Password+"x", v.KDF); func() bool { _, e := unlockMasterKey(v.Email, kek2, mustB64(t, v.WrappedMasterPW)); return e == nil }() {
		t.Fatal("wrong password unlocked the master key")
	}
	for _, f := range v.Files {
		wk := mustB64(t, f.WrappedItemKey)
		ik, err := cfcrypto.UnwrapItemKey(wk, master, f.ID)
		if err != nil {
			t.Fatalf("%s: item key: %v", f.Name, err)
		}
		if got := cfcrypto.SealWithNonce(ik, master, "wrap/item", f.ID, wk[1:25]); !bytes.Equal(got, wk) {
			t.Fatalf("%s: item key wrap differs from the app's", f.Name)
		}
		me := mustB64(t, f.MetaEnc)
		metaJSON, err := cfcrypto.DecryptMeta(me, ik, f.ID)
		if err != nil {
			t.Fatalf("%s: meta: %v", f.Name, err)
		}
		if got := cfcrypto.SealWithNonce(cfcrypto.Pad(metaJSON, cfcrypto.MetaPad), cfcrypto.Derive(ik, "ITEMMETA", 0), "meta", f.ID, me[1:25]); !bytes.Equal(got, me) {
			t.Fatalf("%s: metadata (padding or seal) differs from the app's", f.Name)
		}
		seg := mustB64(t, f.Segment0)
		plain, err := cfcrypto.DecryptSegment(ik, f.ID, 0, f.Count, f.Size, seg)
		if err != nil {
			t.Fatalf("%s: segment: %v", f.Name, err)
		}
		if sum := sha256.Sum256(plain); hex.EncodeToString(sum[:]) != f.SHA256 {
			t.Fatalf("%s: content differs", f.Name)
		}
		again, err := cfcrypto.EncryptSegmentWithHeader(ik, f.ID, 0, f.Count, f.Size, plain, seg[:cfcrypto.SSHeader])
		if err != nil || !bytes.Equal(again, seg) {
			t.Fatalf("%s: segment encryption differs from the app's (err %v)", f.Name, err)
		}
	}
}

func TestSegmentsRoundTrip(t *testing.T) {
	key := cfcrypto.RandBytes(32)
	id := "00112233445566778899aabbccddeeff"
	for _, size := range []int64{0, 1, cfcrypto.ChunkSize - 1, cfcrypto.ChunkSize, cfcrypto.ChunkSize + 1, cfcrypto.SegPlain - 1, cfcrypto.SegPlain, cfcrypto.SegPlain + 1, 2*cfcrypto.SegPlain + 12345} {
		data := cfcrypto.RandBytes(int(size))
		count := cfcrypto.SegmentCount(size)
		var back []byte
		for i := int64(0); i < count; i++ {
			l := int64(0)
			if size > 0 {
				l = cfcrypto.SegmentPlainLen(size, i)
			}
			ct, err := cfcrypto.EncryptSegment(key, id, i, count, size, data[i*cfcrypto.SegPlain:i*cfcrypto.SegPlain+l])
			if err != nil {
				t.Fatalf("size %d seg %d: %v", size, i, err)
			}
			if int64(len(ct)) != cfcrypto.CipherLen(l) {
				t.Fatalf("size %d seg %d: length %d, want %d", size, i, len(ct), cfcrypto.CipherLen(l))
			}
			pt, err := cfcrypto.DecryptSegment(key, id, i, count, size, ct)
			if err != nil {
				t.Fatalf("size %d seg %d: decrypt: %v", size, i, err)
			}
			back = append(back, pt...)
			ct[len(ct)/2] ^= 1
			if _, err := cfcrypto.DecryptSegment(key, id, i, count, size, ct); err == nil {
				t.Fatalf("size %d seg %d: flipped bit not detected", size, i)
			}
		}
		if !bytes.Equal(back, data) {
			t.Fatalf("size %d: round trip differs", size)
		}
	}
	if _, err := cfcrypto.EncryptSegment(key, id, 0, 1, 10, make([]byte, 9)); err == nil {
		t.Fatal("wrong segment length accepted")
	}
}

func TestMetaAndThumbsRoundTrip(t *testing.T) {
	ik := cfcrypto.RandBytes(32)
	id := "ffeeddccbbaa99887766554433221100"
	m := itemMeta{Name: "IMG_0001.HEIC", Mime: "image/heic", Size: 123, LastModified: 1, CaptureTS: 2, Width: 4032, Height: 3024, GPS: &gpsMeta{47.37, 8.54}}
	j, _ := json.Marshal(m)
	blob := cfcrypto.EncryptMeta(j, ik, id)
	if (len(blob)-1-24-16)%cfcrypto.MetaPad != 0 {
		t.Fatalf("metadata not padded to %d bytes: %d", cfcrypto.MetaPad, len(blob))
	}
	back, err := cfcrypto.DecryptMeta(blob, ik, id)
	if err != nil || !bytes.Equal(back, j) {
		t.Fatalf("meta round trip: %v", err)
	}
	if _, err := cfcrypto.DecryptMeta(blob, ik, "ffeeddccbbaa99887766554433221101"); err == nil {
		t.Fatal("metadata accepted under another item id")
	}
	if pt, err := cfcrypto.Open(cfcrypto.EncryptThumb([]byte("jpeg"), ik, id), cfcrypto.Derive(ik, "ITEMTHMB", 0), "thumb", id); err != nil || string(pt) != "jpeg" {
		t.Fatal("thumbnail round trip")
	}
	if pt, err := cfcrypto.Open(cfcrypto.EncryptPreview([]byte("jpeg"), ik, id), cfcrypto.Derive(ik, "ITEMPREV", 0), "preview", id); err != nil || string(pt) != "jpeg" {
		t.Fatal("preview round trip")
	}
}

// album names: seal(pad(name, 64), KDF(master, "ALBUMNAM", 0), "album/name", album id), web/src/crypto/item.ts
func encryptAlbumName(name string, master []byte, albumID string) []byte {
	return cfcrypto.Seal(cfcrypto.Pad([]byte(name), 64), cfcrypto.Derive(master, "ALBUMNAM", 0), "album/name", albumID)
}
