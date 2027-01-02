//go:build e2e

package main

// Helpers for the end-to-end test against a throwaway server (e2e/run.sh); never run against a real instance.
//   CF_URL, CF_CA, CF_EMAIL, CF_PASSWORD     the test server and account
//   CF_SETUP_TOKEN                           TestE2ECreateAccount: the setup token from the server's log
//   CF_EXPECT                                TestE2ECheckLibrary: how many items the library must hold
//   CF_WORK                                  the cipherfilm CLI test (e2e/cli.sh): its scratch folder

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base32"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"cipherfilm-tools/internal/cfcrypto"

	"golang.org/x/crypto/curve25519"
)

func e2eClient(t *testing.T) *client {
	c, err := newClient(os.Getenv("CF_URL"), os.Getenv("CF_EMAIL"), os.Getenv("CF_CA"), 4)
	if err != nil {
		t.Fatal(err)
	}
	// once two-step sign-in is on (TestE2EEnableTOTP), the helpers use up one of the recovery codes it saved
	c.askCode = func(string) (string, error) {
		b, err := os.ReadFile(filepath.Join(os.Getenv("CF_WORK"), "recovery"))
		lines := strings.Fields(string(b))
		if err != nil || len(lines) == 0 {
			return "", fmt.Errorf("no recovery code left: %v", err)
		}
		os.WriteFile(filepath.Join(os.Getenv("CF_WORK"), "recovery"), []byte(strings.Join(lines[1:], "\n")), 0o600)
		return lines[0], nil
	}
	return c
}

func (c *client) get(ctx context.Context, path string) ([]byte, error) {
	var b []byte
	err := c.do(ctx, "GET", path, nil, &b)
	return b, err
}

func TestE2ECreateAccount(t *testing.T) {
	email, password := cfcrypto.NormEmail(os.Getenv("CF_EMAIL")), os.Getenv("CF_PASSWORD")
	kdf := cfcrypto.KDFParams{Alg: "argon2id13", V: 1, Ops: 3, Mem: 64 << 20, Salt: cfcrypto.B64.EncodeToString(cfcrypto.RandBytes(16))}
	authKey, kek, err := deriveFromPassword(password, kdf)
	if err != nil {
		t.Fatal(err)
	}
	master, recovery, priv := cfcrypto.RandBytes(32), cfcrypto.RandBytes(32), cfcrypto.RandBytes(32)
	pub, _ := curve25519.X25519(priv, curve25519.Basepoint)
	body := map[string]any{
		"setup_token": os.Getenv("CF_SETUP_TOKEN"), "email": email, "kdf": kdf,
		"auth":                    cfcrypto.B64.EncodeToString(authKey),
		"wrapped_master_pw":       cfcrypto.B64.EncodeToString(cfcrypto.Seal(master, kek, "wrap/master/pw", email)),
		"wrapped_master_recovery": cfcrypto.B64.EncodeToString(cfcrypto.Seal(master, cfcrypto.Derive(recovery, "RECWRAP1", 2), "wrap/master/recovery", email)),
		"wrapped_privkey":         cfcrypto.B64.EncodeToString(cfcrypto.Seal(priv, master, "wrap/privkey", email)),
		"pubkey":                  cfcrypto.B64.EncodeToString(pub),
		"recovery_verifier":       cfcrypto.B64.EncodeToString(cfcrypto.Derive(recovery, "RECAUTH1", 1)),
	}
	c := e2eClient(t)
	var sb sessionBundle
	if err := c.do(context.Background(), "POST", "/api/setup", body, &sb); err != nil {
		t.Fatal(err)
	}
	c.csrf = sb.CSRF // the setup signed this client in: out again, so only the tools' own sessions are counted later
	if err := c.logout(); err != nil {
		t.Fatal(err)
	}
}

// TestE2ECheckLibrary signs in like the web app and checks every item's metadata, thumbnail and preview.
func TestE2ECheckLibrary(t *testing.T) {
	ctx := context.Background()
	c := e2eClient(t)
	master, _, err := c.login(ctx, os.Getenv("CF_PASSWORD"))
	if err != nil {
		t.Fatal(err)
	}
	keys := cfcrypto.NewKeyRing(master, c.wrappedPrivkey, c.email)
	var p listPage
	if err := c.do(ctx, "GET", "/api/items", nil, &p); err != nil {
		t.Fatal(err)
	}
	var raw struct {
		Items []struct {
			ID         string `json:"id"`
			Kind       string `json:"kind"`
			HasThumb   bool   `json:"has_thumb"`
			HasPreview bool   `json:"has_preview"`
		} `json:"items"`
	}
	if err := c.do(ctx, "GET", "/api/items", nil, &raw); err != nil {
		t.Fatal(err)
	}
	if want, _ := strconv.Atoi(os.Getenv("CF_EXPECT")); want != 0 && len(p.Items) != want {
		t.Fatalf("library holds %d items, want %d", len(p.Items), want)
	}
	for i, it := range p.Items {
		ik, err := keys.ItemKey(mustB64(t, it.WrappedItemKey), it.ID) // also sealed ones
		if err != nil {
			t.Fatal(err)
		}
		mj, err := cfcrypto.DecryptMeta(mustB64(t, it.MetaEnc), ik, it.ID)
		if err != nil {
			t.Fatal(err)
		}
		var m itemMeta
		if err := json.Unmarshal(mj, &m); err != nil {
			t.Fatal(err)
		}
		line := string(mj)
		info := raw.Items[i]
		if m.Mime == "" || m.CaptureTS == 0 || m.LastModified == 0 {
			t.Errorf("%s: incomplete metadata %s", m.Name, line)
		}
		if !info.HasThumb || !info.HasPreview {
			t.Logf("%-28s %s  (no thumbnail)", m.Name, line)
			if info.Kind == "image" {
				t.Errorf("%s: an image without thumbnail", m.Name)
			}
			continue
		}
		dims := ""
		for _, k := range []struct {
			path, label, ctx string
			max              int
		}{{"thumb", "thumb", "ITEMTHMB", thumbPx}, {"preview", "preview", "ITEMPREV", previewPx}} {
			blob, err := c.get(ctx, "/api/items/"+it.ID+"/"+k.path)
			if err != nil {
				t.Fatal(err)
			}
			pt, err := cfcrypto.Open(blob, cfcrypto.Derive(ik, k.ctx, 0), k.label, it.ID)
			if err != nil {
				t.Fatalf("%s: %s: %v", m.Name, k.label, err)
			}
			cfg, err := jpeg.DecodeConfig(bytes.NewReader(pt))
			if err != nil || max(cfg.Width, cfg.Height) > k.max {
				t.Fatalf("%s: %s is not a JPEG of at most %d px: %v %+v", m.Name, k.label, k.max, err, cfg)
			}
			if (cfg.Width > cfg.Height) != (m.Width > m.Height) && m.Width != m.Height {
				t.Errorf("%s: %s is %dx%d but the photo is %dx%d (orientation?)", m.Name, k.label, cfg.Width, cfg.Height, m.Width, m.Height)
			}
			if k.label == "preview" && m.Make == "TestCam" {
				// samples.swift marks the top left corner white and stores the photo sideways (orientation 6):
				// shown upright, the mark is at the top right
				img, _ := jpeg.Decode(bytes.NewReader(pt))
				b := img.Bounds()
				white := func(x, y int) bool {
					r, g, bl, _ := img.At(x, y).RGBA()
					return r > 0xe000 && g > 0xe000 && bl > 0xe000
				}
				if !white(b.Dx()*97/100, b.Dy()/20) || white(b.Dx()/20, b.Dy()/20) {
					t.Errorf("%s: the preview is not turned upright", m.Name)
				}
			}
			dims += " " + k.label + "=" + strconv.Itoa(cfg.Width) + "x" + strconv.Itoa(cfg.Height)
		}
		t.Logf("%-28s %s %s", m.Name, line, dims)
	}
}

// ---- the cipherfilm CLI test (e2e/cli.sh) ----

var (
	e2eMay = time.Date(2019, 5, 14, 12, 0, 0, 0, time.Local)
	e2eFeb = time.Date(2024, 2, 15, 12, 0, 0, 0, time.Local)
)

func e2eWrite(t *testing.T, root, rel string, data []byte, when time.Time) {
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatal(err)
	}
	os.Chtimes(p, when, when)
}

func drawn(t *testing.T, w, h int, seed uint8, asPNG bool) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{uint8(x) + seed, uint8(y) ^ seed, seed * 3, 255})
		}
	}
	var b bytes.Buffer
	if asPNG {
		png.Encode(&b, img)
	} else {
		jpeg.Encode(&b, img, &jpeg.Options{Quality: 90})
	}
	return b.Bytes()
}

// TestE2EMakeSamples writes synthetic photos to CF_WORK/photos: drawn JPEGs and a PNG with set file dates (the capture
// date, as they carry no EXIF), the same name twice in one month, the same photo twice (imported once), and a "video"
// of three parts that is random bytes. CF_WORK/big gets a 100 MB "video" for the interrupted export.
func TestE2EMakeSamples(t *testing.T) {
	root := filepath.Join(os.Getenv("CF_WORK"), "photos")
	first := drawn(t, 1200, 800, 1, false)
	e2eWrite(t, root, "IMG_0001.JPG", first, e2eMay)
	e2eWrite(t, root, "Trip/IMG_0001.JPG", drawn(t, 800, 1200, 2, false), e2eMay)
	e2eWrite(t, root, "Trip/copy/IMG_0001.JPG", first, e2eMay)
	e2eWrite(t, root, "screen.png", drawn(t, 640, 480, 3, true), e2eFeb)
	e2eWrite(t, root, "clip.mp4", cfcrypto.RandBytes(2*cfcrypto.SegPlain+12345), e2eFeb)
	e2eWrite(t, filepath.Join(os.Getenv("CF_WORK"), "big"), "long.mp4", cfcrypto.RandBytes(100<<20), e2eFeb)
}

type e2eItem struct {
	id   string
	name string
	size int64
}

func e2eLibrary(t *testing.T, c *client, master []byte, path string) []e2eItem {
	items, err := listAll(context.Background(), c, path, new(int64))
	if err != nil {
		t.Fatal(err)
	}
	keys := cfcrypto.NewKeyRing(master, c.wrappedPrivkey, c.email)
	var out []e2eItem
	for _, it := range items {
		e, err := openRecord(keys, it, false)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, e2eItem{e.ID, e.name, e.Size})
	}
	return out
}

// TestE2EAlbumAndTrash makes the album "Holiday ü" (both IMG_0001.JPG and clip.mp4) and moves screen.png to the trash.
func TestE2EAlbumAndTrash(t *testing.T) {
	ctx := context.Background()
	c := e2eClient(t)
	master, _, err := c.login(ctx, os.Getenv("CF_PASSWORD"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.logout()
	var album, trash []string
	for _, it := range e2eLibrary(t, c, master, "/api/items") {
		switch it.name {
		case "IMG_0001.JPG", "clip.mp4":
			album = append(album, it.id)
		case "screen.png":
			trash = append(trash, it.id)
		}
	}
	if len(album) != 3 || len(trash) != 1 {
		t.Fatalf("library: album %v, trash %v", album, trash)
	}
	id := hex.EncodeToString(cfcrypto.RandBytes(16))
	if err := c.do(ctx, "POST", "/api/albums", map[string]string{"id": id, "name_enc": cfcrypto.B64.EncodeToString(encryptAlbumName("Holiday ü", master, id))}, nil); err != nil {
		t.Fatal(err)
	}
	if err := c.do(ctx, "PUT", "/api/albums/"+id+"/items", map[string]any{"item_ids": album}, nil); err != nil {
		t.Fatal(err)
	}
	if err := c.do(ctx, "POST", "/api/items/trash", map[string]any{"item_ids": trash}, nil); err != nil {
		t.Fatal(err)
	}
}

// TestE2ECheckExport compares CF_WORK/out with the photos: every distinct original once, unchanged, at
// Library/<year>/<year-month>/ with its date; the album as links; the trash only with CF_TRASH=1.
func TestE2ECheckExport(t *testing.T) {
	work := os.Getenv("CF_WORK")
	out := filepath.Join(work, "out")
	want := map[[32]byte]string{}
	for _, dir := range []string{"photos", "big"} {
		filepath.WalkDir(filepath.Join(work, dir), func(p string, d fs.DirEntry, err error) error {
			if err == nil && d.Type().IsRegular() {
				b, _ := os.ReadFile(p)
				want[sha256.Sum256(b)] = p
			}
			return nil
		})
	}
	got := map[string][32]byte{}
	filepath.WalkDir(out, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && d.Name() == privDirName {
			return filepath.SkipDir
		}
		if d.Type().IsRegular() {
			b, _ := os.ReadFile(p)
			rel, _ := filepath.Rel(out, p)
			got[filepath.ToSlash(rel)] = sha256.Sum256(b)
			src := want[sha256.Sum256(b)]
			if src == "" {
				t.Errorf("%s: not one of the photos (changed?)", rel)
				return nil
			}
			a, _ := os.Stat(src)
			if !mustStat(t, p).ModTime().Equal(a.ModTime().Truncate(time.Millisecond)) {
				t.Errorf("%s: date %v, want %v", rel, mustStat(t, p).ModTime(), a.ModTime())
			}
		}
		return nil
	})
	var names []string
	for k := range got {
		names = append(names, k)
	}
	sort.Strings(names)
	t.Logf("exported: %v", names)
	may, feb := "Library/2019/2019-05/", "Library/2024/2024-02/"
	expect := []string{may + "IMG_0001.JPG", feb + "clip.mp4"}
	if os.Getenv("CF_BIG") == "1" {
		expect = append(expect, feb+"long.mp4")
	}
	if os.Getenv("CF_TRASH") == "1" {
		expect = append(expect, "Trash/2024/2024-02/screen.png")
	}
	for _, p := range expect {
		if _, ok := got[p]; !ok {
			t.Errorf("missing %s", p)
		}
	}
	renamed := 0
	for p := range got {
		if strings.HasPrefix(p, may+"IMG_0001-") && strings.HasSuffix(p, ".JPG") {
			renamed++
		}
	}
	if renamed != 1 || len(got) != len(expect)+1 {
		t.Errorf("want %d files (the second IMG_0001.JPG under another name), got %v", len(expect)+1, names)
	}
	links, _ := os.ReadDir(filepath.Join(out, "Albums", "Holiday ü"))
	if len(links) != 3 {
		t.Errorf("album folder holds %v", links)
	}
	for _, l := range links {
		if _, err := os.Stat(filepath.Join(out, "Albums", "Holiday ü", l.Name())); err != nil || l.Type()&fs.ModeSymlink == 0 {
			t.Errorf("album entry %s is not a working link: %v", l.Name(), err)
		}
	}
	if ents, _ := os.ReadDir(filepath.Join(out, privDirName, "partial")); len(ents) != 0 {
		t.Errorf("partial files left: %v", ents)
	}
}

func mustStat(t *testing.T, p string) os.FileInfo {
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi
}

func totpNow(secret []byte, step int64) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(step))
	m := hmac.New(sha1.New, secret)
	m.Write(msg[:])
	h := m.Sum(nil)
	off := h[len(h)-1] & 0x0f
	return fmt.Sprintf("%06d", (binary.BigEndian.Uint32(h[off:off+4])&0x7fffffff)%1000000)
}

// TestE2EEnableTOTP turns on two-step sign-in with an authenticator app; the secret and the recovery codes go to CF_WORK.
func TestE2EEnableTOTP(t *testing.T) {
	ctx := context.Background()
	c := e2eClient(t)
	if _, _, err := c.login(ctx, os.Getenv("CF_PASSWORD")); err != nil {
		t.Fatal(err)
	}
	defer c.logout()
	var setup struct{ Secret string }
	if err := c.do(ctx, "POST", "/api/me/2fa/setup", map[string]string{"current_auth": c.authProof}, &setup); err != nil {
		t.Fatal(err)
	}
	secret, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(setup.Secret)
	if err != nil {
		t.Fatal(err)
	}
	var on struct {
		RecoveryCodes []string `json:"recovery_codes"`
	}
	if err := c.do(ctx, "POST", "/api/me/2fa/enable", map[string]string{"code": totpNow(secret, time.Now().Unix()/30)}, &on); err != nil {
		t.Fatal(err)
	}
	work := os.Getenv("CF_WORK")
	os.WriteFile(filepath.Join(work, "totp"), []byte(hex.EncodeToString(secret)), 0o600)
	os.WriteFile(filepath.Join(work, "recovery"), []byte(strings.Join(on.RecoveryCodes, "\n")), 0o600)
}

// TestE2ETOTPCode waits for the next 30-second step (each step's code is accepted once) and writes its code to
// CF_WORK/code, for the CLI to read from standard input.
func TestE2ETOTPCode(t *testing.T) {
	work := os.Getenv("CF_WORK")
	h, _ := os.ReadFile(filepath.Join(work, "totp"))
	secret, err := hex.DecodeString(string(h))
	if err != nil {
		t.Fatal(err)
	}
	step := time.Now().Unix()/30 + 1
	time.Sleep(time.Until(time.Unix(step*30, 0)) + 500*time.Millisecond)
	os.WriteFile(filepath.Join(work, "code"), []byte(totpNow(secret, step)+"\n"), 0o600)
}

// TestE2ENoCLISession checks that every run of the CLI signed out: no session named "cipherfilm CLI" is left.
func TestE2ENoCLISession(t *testing.T) {
	ctx := context.Background()
	c := e2eClient(t)
	if _, _, err := c.login(ctx, os.Getenv("CF_PASSWORD")); err != nil {
		t.Fatal(err)
	}
	defer c.logout()
	var s struct {
		Sessions []struct {
			Device string `json:"device"`
		} `json:"sessions"`
	}
	if err := c.do(ctx, "GET", "/api/me/sessions", nil, &s); err != nil {
		t.Fatal(err)
	}
	for _, x := range s.Sessions {
		t.Logf("session: %q", x.Device)
	}
	if len(s.Sessions) != 1 {
		t.Fatalf("%d sessions left, want only this one", len(s.Sessions))
	}
}
