package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
	"cipherfilm-tools/internal/layout"

	"golang.org/x/crypto/curve25519"
	naclbox "golang.org/x/crypto/nacl/box"
)

func TestSafeNameDropsBidiAndInvisibleCharacters(t *testing.T) {
	cases := map[string]string{
		"IMG_\u202egpj.exe":                      "IMG_gpj.exe",
		"a\u200bb\u200c\u200d\u200e\u200f.jpg":   "ab.jpg",
		"\u202a\u202b\u202c\u202d\u202ex.png":    "x.png",
		"\u2066\u2067\u2068\u2069y.heic":         "y.heic",
		"\ufeffz\u061c.mov":                      "z.mov",
		"co\u200bn":                              "_con", // a device name once the invisible character is gone
		".\u200b.":                               "id",
		"\u202e":                                 "id",
		"Ferien \u2013 am Meer \u00e9\u4e16.jpg": "Ferien \u2013 am Meer \u00e9\u4e16.jpg", // visible characters stay
	}
	for in, want := range cases {
		if got := layout.SafeName(in, "id"); got != want {
			t.Errorf("safeName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestSealedNameKeepsOnlyPhotoAndVideoExtensions(t *testing.T) {
	cases := map[string]string{
		"IMG_0001.JPG":    "IMG_0001.JPG",
		"clip.mov":        "clip.mov",
		"pic.heic":        "pic.heic",
		"v.3gp":           "v.3gp",
		"setup.exe":       "setup.exe.bin",
		"IMG_1.jpg.lnk":   "IMG_1.jpg.lnk.bin",
		"run.scr":         "run.scr.bin",
		"noextension":     "noextension.bin",
		"script.JPG.cmd":  "script.JPG.cmd.bin",
		"0123456789abcde": "0123456789abcde.bin",
	}
	for in, want := range cases {
		if got := layout.SealedName(in); got != want {
			t.Errorf("sealedName(%q) = %q, want %q", in, got, want)
		}
	}
	long := layout.SafeName(strings.Repeat("ü", 150)+".exe", "id")
	if got := layout.SealedName(long); len(got) > 200 || !strings.HasSuffix(got, ".bin") || !strings.HasPrefix(got, "üü") {
		t.Fatalf("long name: %q (%d bytes)", got, len(got))
	}
}

// An item whose key is sealed to the account's public key may come from the server: it is written with a photo or
// video extension only; an item wrapped under the master key keeps its name. Files are private to the person.
func TestRestoreNamesAndModes(t *testing.T) {
	v := load(t)
	master, err := masterViaPassword(t, v, v.Password)
	if err != nil {
		t.Fatal(err)
	}
	keys := cfcrypto.NewKeyRing(master, v.WrappedPrivkey, v.Email)
	f := v.Files[0] // an empty file: its one segment needs no other data
	ik, err := cfcrypto.UnwrapItemKey(mustB64(f.WrappedItemKey), master, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	blobs := t.TempDir()
	b := &backupDir{blobs: blobs}
	seg := b.segmentPath(f.ID, 0)
	os.MkdirAll(filepath.Dir(seg), 0o700)
	if err := os.WriteFile(seg, mustB64(f.Segment0), 0o600); err != nil {
		t.Fatal(err)
	}
	metaFor := func(name string) string {
		mj, _ := json.Marshal(map[string]any{"name": name, "mime": "image/jpeg", "size": f.Size, "capture_ts": 1714565000000})
		return cfcrypto.B64.EncodeToString(sealFor(t, append(mj, 0x80), cfcrypto.Derive(ik, "ITEMMETA", 0), "meta", f.ID))
	}
	sk, err := cfcrypto.Open(mustB64(v.WrappedPrivkey), master, "wrap/privkey", cfcrypto.NormEmail(v.Email))
	if err != nil {
		t.Fatal(err)
	}
	pk, err := curve25519.X25519(sk, curve25519.Basepoint) // the account's public key, which the server has too
	if err != nil {
		t.Fatal(err)
	}
	var pub [32]byte
	copy(pub[:], pk)
	idb, _ := hex.DecodeString(f.ID)
	sealedKey, err := naclbox.SealAnonymous([]byte{2}, append(append([]byte{}, ik...), idb...), &pub, rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ownKey := cfcrypto.B64.EncodeToString(sealFor(t, ik, master, "wrap/item", f.ID))

	out := filepath.Join(t.TempDir(), "out")
	for _, c := range []struct {
		name, wrapped, want string
	}{
		{"setup.exe", cfcrypto.B64.EncodeToString(sealedKey), "setup.exe.bin"},
		{"IMG_\u202egpj.exe", cfcrypto.B64.EncodeToString(sealedKey), "IMG_gpj.exe.bin"},
		{"IMG_0001.JPG", cfcrypto.B64.EncodeToString(sealedKey), "IMG_0001.JPG"},
		{"own.exe", ownKey, "own.exe"},
		{"own\u202egpj.exe", ownKey, "owngpj.exe"},
	} {
		it := itemRow{ID: f.ID, Size: f.Size, Count: f.Count, Created: 1, WrappedKey: c.wrapped, MetaEnc: metaFor(c.name)}
		rel, _, err := restoreItem(b, it, keys, options{out: out}, map[string]bool{})
		if err != nil {
			t.Fatalf("%q: %v", c.name, err)
		}
		if filepath.Base(rel) != c.want {
			t.Errorf("%q written as %q, want %q", c.name, filepath.Base(rel), c.want)
		}
		if runtime.GOOS == "windows" {
			continue
		}
		fi, err := os.Stat(filepath.Join(out, rel))
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("%s: mode %v %v", rel, fi.Mode().Perm(), err)
		}
		for d := filepath.Dir(filepath.Join(out, rel)); d != filepath.Dir(out); d = filepath.Dir(d) {
			if fi, err := os.Stat(d); err != nil || fi.Mode().Perm() != 0o700 {
				t.Fatalf("folder %s: mode %v %v", d, fi.Mode().Perm(), err)
			}
		}
	}
}

// restoreItem decrypts one item and writes it to Library/YYYY/YYYY-MM/name (or Trash/). It returns the relative path.
func restoreItem(b *backupDir, it itemRow, keys *cfcrypto.KeyRing, o options, used map[string]bool) (string, int64, error) {
	return restoreItemAs(b, it, keys, o, used, "")
}
