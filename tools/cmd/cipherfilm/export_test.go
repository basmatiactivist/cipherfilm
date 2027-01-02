package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"cipherfilm-tools/internal/cfcrypto"

	"golang.org/x/crypto/curve25519"
	naclbox "golang.org/x/crypto/nacl/box"
)

// exportFake is a server for `cipherfilm export`: sign-in (with an optional second step), the item and trash lists
// (paged), segment downloads, albums and sign-out, and it can be told to misbehave like a hostile server would.
type exportFake struct {
	t      *testing.T
	mu     sync.Mutex
	email  string
	kdf    cfcrypto.KDFParams
	auth   string
	wmpw   string
	wpriv  string
	pub    []byte
	master []byte
	csrf   string
	cookie string

	items  []*fakeExportItem
	albums []map[string]any
	page   int // items per page

	totp        string // the code the second step wants ("" = no two-step sign-in)
	passkeyOnly bool
	recovery    string

	segGets      int
	failSegsFrom int // segment GETs after this many answer 500 (0: never)
	loopPages    bool
	logouts      int
	devices      map[string]bool

	userID string                                            // the account's id (default "u1")
	extra  func(w http.ResponseWriter, r *http.Request) bool // more routes (export_shared_test.go); true: answered
}

type fakeExportItem struct {
	id, wrapped, meta string
	size, count       int64
	created           int64
	trashed           bool
	segs              [][]byte
	data              []byte
	name              string
}

func newExportFake(t *testing.T, email, password string) *exportFake {
	f := &exportFake{t: t, email: cfcrypto.NormEmail(email), csrf: "c1", cookie: "s1", page: 2, devices: map[string]bool{}}
	f.kdf = cfcrypto.KDFParams{Alg: "argon2id13", V: 1, Ops: minOps, Mem: minMem, Salt: cfcrypto.B64.EncodeToString(cfcrypto.RandBytes(16))}
	authKey, kek, err := deriveFromPassword(password, f.kdf)
	if err != nil {
		t.Fatal(err)
	}
	f.master = cfcrypto.RandBytes(32)
	f.auth = cfcrypto.B64.EncodeToString(authKey)
	f.wmpw = cfcrypto.B64.EncodeToString(cfcrypto.Seal(f.master, kek, "wrap/master/pw", f.email))
	priv := cfcrypto.RandBytes(32)
	f.pub, _ = curve25519.X25519(priv, curve25519.Basepoint)
	f.wpriv = cfcrypto.B64.EncodeToString(cfcrypto.Seal(priv, f.master, "wrap/privkey", f.email))
	return f
}

type itemOpt struct {
	trashed, locked, sealed bool
	metaSize                *int64
	extraMeta               map[string]any
	sha                     string
	id                      string // the item's id (default: a random one)
}

// add encrypts data as the web app would and stores it; created orders the items like the server's created_at.
func (f *exportFake) add(name string, data []byte, capture time.Time, o itemOpt) *fakeExportItem {
	f.t.Helper()
	id := hex.EncodeToString(cfcrypto.RandBytes(16))
	if o.id != "" {
		id = o.id
	}
	ik := cfcrypto.RandBytes(32)
	size := int64(len(data))
	count := cfcrypto.SegmentCount(size)
	var wrapped []byte
	if o.sealed {
		idb, _ := hex.DecodeString(id)
		var pk [32]byte
		copy(pk[:], f.pub)
		s, err := naclbox.SealAnonymous(nil, append(append([]byte{}, ik...), idb...), &pk, nil)
		if err != nil {
			f.t.Fatal(err)
		}
		wrapped = append([]byte{2}, s...)
	} else {
		wrapped = cfcrypto.WrapItemKey(ik, f.master, id)
	}
	sum := sha256.Sum256(data)
	m := map[string]any{"name": name, "mime": "image/jpeg", "size": size, "capture_ts": capture.UnixMilli(), "lastModified": capture.UnixMilli(), "sha256": hex.EncodeToString(sum[:])}
	if o.sha != "" {
		m["sha256"] = o.sha
	}
	if o.metaSize != nil {
		m["size"] = *o.metaSize
	}
	if o.locked {
		m["locked"] = true
	}
	for k, v := range o.extraMeta {
		m[k] = v
	}
	mj, _ := json.Marshal(m)
	it := &fakeExportItem{id: id, wrapped: cfcrypto.B64.EncodeToString(wrapped), meta: cfcrypto.B64.EncodeToString(cfcrypto.EncryptMeta(mj, ik, id)),
		size: size, count: count, created: int64(1000 + len(f.items)), trashed: o.trashed, data: data, name: name}
	for i := int64(0); i < count; i++ {
		l := cfcrypto.SegmentPlainLen(size, i)
		ct, err := cfcrypto.EncryptSegment(ik, id, i, count, size, data[i*cfcrypto.SegPlain:i*cfcrypto.SegPlain+l])
		if err != nil {
			f.t.Fatal(err)
		}
		it.segs = append(it.segs, ct)
	}
	f.items = append(f.items, it)
	return it
}

func (f *exportFake) album(name string, items ...*fakeExportItem) string {
	id := hex.EncodeToString(cfcrypto.RandBytes(16))
	ids := []string{}
	for _, it := range items {
		ids = append(ids, it.id)
	}
	f.albums = append(f.albums, map[string]any{"id": id, "name_enc": cfcrypto.B64.EncodeToString(encryptAlbumName(name, f.master, id)), "item_ids": ids})
	return id
}

func (f *exportFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	reply := func(code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(v)
	}
	fail := func(code int, msg string) { reply(code, map[string]string{"error": msg}) }
	f.devices[r.Header.Get("X-CF-Device")] = true
	bundle := func() map[string]any {
		http.SetCookie(w, &http.Cookie{Name: "__Host-sid", Value: f.cookie, Path: "/", Secure: true, HttpOnly: true})
		uid := f.userID
		if uid == "" {
			uid = "u1"
		}
		return map[string]any{"user": map[string]string{"id": uid, "email": f.email}, "csrf": f.csrf, "wrapped_master_pw": f.wmpw, "wrapped_privkey": f.wpriv}
	}
	p := r.URL.Path
	switch p {
	case "/api/auth/params":
		reply(200, f.kdf)
		return
	case "/api/auth/login":
		var req struct{ Email, Auth string }
		json.NewDecoder(r.Body).Decode(&req)
		if req.Email != f.email || req.Auth != f.auth {
			fail(401, "wrong e-mail or password")
			return
		}
		if f.totp != "" || f.passkeyOnly {
			reply(401, map[string]any{"error": "two-step", "code": "two_factor_required", "pending": "pend1", "totp": !f.passkeyOnly, "passkey": f.passkeyOnly})
			return
		}
		reply(200, bundle())
		return
	case "/api/auth/login/2fa":
		var req struct{ Pending, Code string }
		json.NewDecoder(r.Body).Decode(&req)
		if req.Pending != "pend1" {
			reply(401, map[string]string{"error": "expired", "code": "two_factor_expired"})
			return
		}
		if (f.totp == "" || req.Code != f.totp) && (f.recovery == "" || req.Code != f.recovery) {
			reply(401, map[string]string{"error": "that code isn't right", "code": "wrong_code"})
			return
		}
		reply(200, bundle())
		return
	}
	if c, err := r.Cookie("__Host-sid"); err != nil || c.Value != f.cookie {
		fail(401, "not signed in")
		return
	}
	if r.Method != "GET" && r.Header.Get("X-CSRF-Token") != f.csrf {
		fail(403, "bad csrf token")
		return
	}
	if f.extra != nil && f.extra(w, r) {
		return
	}
	parts := strings.Split(strings.Trim(p, "/"), "/")
	switch {
	case r.Method == "POST" && p == "/api/auth/logout":
		f.logouts++
		f.cookie = "gone"
		reply(200, map[string]bool{"ok": true})
	case r.Method == "GET" && (p == "/api/items" || p == "/api/trash"):
		var list []*fakeExportItem
		for _, it := range f.items {
			if it.trashed == (p == "/api/trash") {
				list = append(list, it)
			}
		}
		start := 0
		if a := r.URL.Query().Get("after"); a != "" {
			start, _ = strconv.Atoi(a)
		}
		end := min(start+f.page, len(list))
		out := []map[string]any{}
		for _, it := range list[start:end] {
			out = append(out, map[string]any{"id": it.id, "kind": "image", "size": it.size, "segment_count": it.count, "wrapped_item_key": it.wrapped, "meta_enc": it.meta, "created_at": it.created})
		}
		next := ""
		if end < len(list) || f.loopPages {
			next = strconv.Itoa(end)
			if f.loopPages {
				next = "0"
			}
		}
		reply(200, map[string]any{"items": out, "next": next})
	case r.Method == "GET" && p == "/api/albums":
		reply(200, map[string]any{"albums": f.albums})
	case r.Method == "GET" && len(parts) == 5 && parts[1] == "items" && parts[3] == "segments":
		f.segGets++
		if f.failSegsFrom > 0 && f.segGets > f.failSegsFrom {
			fail(500, "broken")
			return
		}
		n, _ := strconv.Atoi(parts[4])
		for _, it := range f.items {
			if it.id == parts[2] && n >= 0 && n < len(it.segs) {
				w.Header().Set("Content-Type", "application/octet-stream")
				w.Write(it.segs[n])
				return
			}
		}
		fail(404, "not found")
	default:
		fail(404, "not found")
	}
}

type exportRun struct {
	t    *testing.T
	srv  *httptest.Server
	fake *exportFake
	out  string
	pw   string
	ask  func(string) (string, error)
}

func newExportRun(t *testing.T) *exportRun {
	fake := newExportFake(t, "Tester@Example.org", "pw ü 1")
	srv := httptest.NewTLSServer(fake)
	t.Cleanup(srv.Close)
	pw := filepath.Join(t.TempDir(), "pw")
	os.WriteFile(pw, []byte("pw ü 1\n"), 0o600)
	return &exportRun{t: t, srv: srv, fake: fake, out: filepath.Join(t.TempDir(), "export"), pw: pw}
}

func (e *exportRun) run(o exportOptions) (int, string, error) {
	o.server, o.email, o.pwFile, o.out = e.srv.URL, "tester@example.org", e.pw, e.out
	if o.parallel == 0 {
		o.parallel = 2
	}
	testClient = func(c *client) {
		c.http.Transport = e.srv.Client().Transport.(*http.Transport).Clone()
		c.backoff = func(int) time.Duration { return time.Millisecond }
		c.askCode = e.ask
	}
	defer func() { testClient = nil }()
	var log bytes.Buffer
	code, err := runExport(context.Background(), o, &log)
	e.t.Log(log.String())
	return code, log.String(), err
}

// files lists every regular file below out (not the tool's own notes) with its SHA-256.
func (e *exportRun) files() map[string][32]byte {
	out := map[string][32]byte{}
	filepath.WalkDir(e.out, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && d.Name() == privDirName {
			return filepath.SkipDir
		}
		if d.Type().IsRegular() {
			b, _ := os.ReadFile(p)
			rel, _ := filepath.Rel(e.out, p)
			out[filepath.ToSlash(rel)] = sha256.Sum256(b)
		}
		return nil
	})
	return out
}

func ym(t time.Time) string { return t.Format("2006") + "/" + t.Format("2006-01") }

func TestExportWritesTheLibraryAndOnlyNewItemsLater(t *testing.T) {
	e := newExportRun(t)
	d1 := time.Date(2021, 6, 15, 12, 0, 0, 0, time.Local)
	d2 := time.Date(2023, 1, 2, 12, 0, 0, 0, time.Local)
	a := e.fake.add("IMG_0001.JPG", cfcrypto.RandBytes(1000), d1, itemOpt{})
	b := e.fake.add("clip.mov", cfcrypto.RandBytes(2*cfcrypto.SegPlain+123), d2, itemOpt{})
	c := e.fake.add("img_0001.jpg", cfcrypto.RandBytes(10), d1, itemOpt{sealed: true}) // same name on a case-insensitive disk
	e.fake.add("empty.png", nil, d2, itemOpt{})
	tr := e.fake.add("gone.jpg", cfcrypto.RandBytes(50), d2, itemOpt{trashed: true})
	e.fake.album("Trip", a, b, c)
	e.fake.album("Trip", a) // a second album of the same name gets a folder of its own

	code, log, err := e.run(exportOptions{})
	if code != 0 || err != nil {
		t.Fatalf("export: %d %v", code, err)
	}
	got := e.files()
	want := map[string][]byte{
		"Library/" + ym(d1) + "/IMG_0001.JPG":                  a.data,
		"Library/" + ym(d1) + "/img_0001-" + c.id[:6] + ".jpg": c.data,
		"Library/" + ym(d2) + "/clip.mov":                      b.data,
		"Library/" + ym(d2) + "/empty.png":                     nil,
	}
	if len(got) != len(want) {
		t.Fatalf("got files %v", got)
	}
	for p, data := range want {
		if got[p] != sha256.Sum256(data) {
			t.Fatalf("%s missing or different (have %v)", p, got)
		}
	}
	fi, _ := os.Stat(filepath.Join(e.out, "Library", ym(d2), "clip.mov"))
	if !fi.ModTime().Equal(d2) {
		t.Fatalf("file date %v, want the capture date %v", fi.ModTime(), d2)
	}
	if runtime.GOOS != "windows" {
		ents, _ := os.ReadDir(filepath.Join(e.out, "Albums"))
		if len(ents) != 2 || !strings.HasPrefix(ents[1].Name(), "Trip-") {
			t.Fatalf("want two album folders, got %v", ents)
		}
		trip := ""
		for _, d := range ents {
			if l, _ := os.ReadDir(filepath.Join(e.out, "Albums", d.Name())); len(l) == 3 {
				trip = filepath.Join(e.out, "Albums", d.Name())
			}
		}
		target, err := os.Readlink(filepath.Join(trip, "clip.mov"))
		if err != nil || target != filepath.Join("..", "..", "Library", "2023", "2023-01", "clip.mov") {
			t.Fatalf("album link: %q %v", target, err)
		}
		if b, err := os.ReadFile(filepath.Join(trip, "img_0001-"+c.id[:6]+".jpg")); err != nil || !bytes.Equal(b, c.data) {
			t.Fatalf("album link to the renamed file: %v", err)
		}
	}
	if fi, _ := os.Stat(filepath.Join(e.out, privDirName)); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o700 {
		t.Fatalf("the notes folder is %v", fi.Mode().Perm())
	}
	if e.fake.logouts != 1 || !e.fake.devices[deviceName] || len(e.fake.devices) != 1 {
		t.Fatalf("logouts %d, device names %v", e.fake.logouts, e.fake.devices)
	}
	if !strings.Contains(log, "Exported 4 new, 0 already") {
		t.Fatal("unexpected summary")
	}

	// second run: nothing downloaded, nothing changed; then with the trash, and a new item
	e.fake.segGets, e.fake.cookie = 0, "s2"
	if code, log, _ := e.run(exportOptions{}); code != 0 || e.fake.segGets != 0 || !strings.Contains(log, "Exported 0 new, 4 already") {
		t.Fatalf("second run: code %d, %d segments fetched", code, e.fake.segGets)
	}
	n := e.fake.add("new.jpg", cfcrypto.RandBytes(77), d1, itemOpt{})
	e.fake.cookie = "s3"
	if code, _, _ := e.run(exportOptions{includeTrash: true}); code != 0 || e.fake.segGets != 2 {
		t.Fatalf("third run: code %d, %d segments fetched (want 2)", code, e.fake.segGets)
	}
	got = e.files()
	if got["Trash/"+ym(d2)+"/gone.jpg"] != sha256.Sum256(tr.data) || got["Library/"+ym(d1)+"/new.jpg"] != sha256.Sum256(n.data) {
		t.Fatalf("trash or new item missing: %v", got)
	}

	// a file deleted here comes back at its place; a file of the person's own is never overwritten
	os.Remove(filepath.Join(e.out, "Library", ym(d1), "new.jpg"))
	os.WriteFile(filepath.Join(e.out, "Library", ym(d2), "mine.jpg"), []byte("mine"), 0o600)
	e.fake.add("mine.jpg", cfcrypto.RandBytes(5), d2, itemOpt{})
	e.fake.cookie = "s4"
	if code, _, _ := e.run(exportOptions{}); code != 0 {
		t.Fatal("fourth run failed")
	}
	got = e.files()
	if got["Library/"+ym(d1)+"/new.jpg"] != sha256.Sum256(n.data) || got["Library/"+ym(d2)+"/mine.jpg"] != sha256.Sum256([]byte("mine")) {
		t.Fatalf("deleted file not restored or own file overwritten: %v", got)
	}
}

func TestExportContinuesAnInterruptedDownload(t *testing.T) {
	e := newExportRun(t)
	big := e.fake.add("big.mov", cfcrypto.RandBytes(5*cfcrypto.SegPlain+9), time.Now(), itemOpt{})
	e.fake.failSegsFrom = 3 // the line breaks after three parts
	if code, _, _ := e.run(exportOptions{parallel: 1}); code == 0 {
		t.Fatal("reported success although the download broke")
	}
	part := filepath.Join(e.out, privDirName, "partial", big.id)
	fi, err := os.Stat(part)
	if err != nil || fi.Size() != 3*cfcrypto.SegPlain || (runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600) {
		t.Fatalf("partial file: %v %v", fi, err)
	}
	if len(e.files()) != 0 {
		t.Fatal("an unfinished file was put in place")
	}
	e.fake.failSegsFrom, e.fake.segGets, e.fake.cookie = 0, 0, "s2"
	code, log, _ := e.run(exportOptions{})
	if code != 0 || !strings.Contains(log, "1 continued") {
		t.Fatalf("second run: %d", code)
	}
	// the three parts that arrived were kept
	if e.fake.segGets != 3 {
		t.Fatalf("fetched %d parts, want 3", e.fake.segGets)
	}
	if got := e.files(); len(got) != 1 || func() bool {
		for _, v := range got {
			return v != sha256.Sum256(big.data)
		}
		return true
	}() {
		t.Fatalf("resumed file differs: %v", got)
	}
	if _, err := os.Stat(part); err == nil {
		t.Fatal("the partial file was left behind")
	}
}

// Parts kept from a stopped run belong to the key they were checked under: an item the server lists later under the
// same id but with another key (one it sealed to the account's public key itself, say) starts from the first part.
func TestExportDropsPartsOfAnotherKey(t *testing.T) {
	e := newExportRun(t)
	id := hex.EncodeToString(cfcrypto.RandBytes(16))
	size := 5*cfcrypto.SegPlain + 9
	e.fake.add("inserted.mov", cfcrypto.RandBytes(size), time.Now(), itemOpt{id: id, sealed: true})
	e.fake.failSegsFrom = 3
	if code, _, _ := e.run(exportOptions{parallel: 1}); code == 0 {
		t.Fatal("reported success although the download broke")
	}
	if fi, err := os.Stat(filepath.Join(e.out, privDirName, "partial", id)); err != nil || fi.Size() != 3*cfcrypto.SegPlain {
		t.Fatalf("partial file: %v %v", fi, err)
	}
	e.fake.items = nil
	real := e.fake.add("real.mov", cfcrypto.RandBytes(size), time.Now(), itemOpt{id: id})
	e.fake.failSegsFrom, e.fake.segGets, e.fake.cookie = 0, 0, "s2"
	code, log, _ := e.run(exportOptions{})
	if code != 0 || strings.Contains(log, "1 continued") {
		t.Fatalf("second run: %d\n%s", code, log)
	}
	if e.fake.segGets != int(real.count) {
		t.Fatalf("fetched %d parts, want all %d", e.fake.segGets, real.count)
	}
	got := e.files()
	if len(got) != 1 {
		t.Fatalf("files: %v", got)
	}
	for _, v := range got {
		if v != sha256.Sum256(real.data) {
			t.Fatal("the exported file is not the real item")
		}
	}
}

// A link planted where a partial file goes is refused: the file it points to is never truncated or written.
func TestExportRefusesALinkInThePartialFolder(t *testing.T) {
	e := newExportRun(t)
	it := e.fake.add("a.jpg", cfcrypto.RandBytes(100), time.Now(), itemOpt{})
	dir := filepath.Join(e.out, privDirName, "partial")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "victim")
	os.WriteFile(target, []byte("keep me"), 0o600)
	if err := os.Symlink(target, filepath.Join(dir, it.id)); err != nil {
		t.Skip("no symbolic links here:", err)
	}
	if code, log, _ := e.run(exportOptions{}); code == 0 || !strings.Contains(log, "unexpected file") {
		t.Fatalf("code %d\n%s", code, log)
	}
	if b, _ := os.ReadFile(target); string(b) != "keep me" {
		t.Fatalf("the link's target was changed: %q", b)
	}
}

// A hostile server can withhold or damage items, but whatever it sends that does not authenticate under the account's
// keys is not written, and nothing lands outside --out.
func TestExportRefusesWhatDoesNotAuthenticate(t *testing.T) {
	e := newExportRun(t)
	now := time.Date(2022, 3, 3, 3, 3, 3, 0, time.Local)
	good := e.fake.add("good.jpg", cfcrypto.RandBytes(100), now, itemOpt{})
	flipped := e.fake.add("flipped.jpg", cfcrypto.RandBytes(100), now, itemOpt{})
	flipped.segs[0][50] ^= 1
	swapped := e.fake.add("swapped.jpg", cfcrypto.RandBytes(100), now, itemOpt{})
	swapped.segs[0] = good.segs[0] // another item's (valid) data
	oversized := e.fake.add("oversized.jpg", cfcrypto.RandBytes(100), now, itemOpt{})
	oversized.segs[0] = append(oversized.segs[0], make([]byte, 10<<20)...)
	other := newExportFake(t, "x@example.org", "other")
	forged := other.add("forged.jpg", cfcrypto.RandBytes(100), now, itemOpt{}) // keys of another account
	e.fake.items = append(e.fake.items, forged)
	wrongSize := int64(99)
	e.fake.add("size.jpg", cfcrypto.RandBytes(100), now, itemOpt{metaSize: &wrongSize})
	e.fake.add("checksum.jpg", cfcrypto.RandBytes(100), now, itemOpt{sha: strings.Repeat("ab", 32)})
	bad := e.fake.add("badid.jpg", cfcrypto.RandBytes(10), now, itemOpt{})
	bad.id = "../../../../../../tmp/cf-evil"
	huge := e.fake.add("huge.jpg", cfcrypto.RandBytes(10), now, itemOpt{})
	huge.size, huge.count = 1<<40, cfcrypto.SegmentCount(1<<40)
	cnt := e.fake.add("count.jpg", cfcrypto.RandBytes(10), now, itemOpt{})
	cnt.count = 7
	// another item's metadata, moved over: bound to its own id, it does not open
	moved := e.fake.add("moved.jpg", cfcrypto.RandBytes(10), now, itemOpt{})
	moved.meta = good.meta

	code, log, _ := e.run(exportOptions{})
	if code != 1 {
		t.Fatalf("exit code %d, want 1", code)
	}
	got := e.files()
	if len(got) != 1 || got["Library/"+ym(now)+"/good.jpg"] != sha256.Sum256(good.data) {
		t.Fatalf("only the good item may be written, got %v", got)
	}
	for _, s := range []string{"flipped", "swapped", "oversized", forged.id, "size in its metadata", "checksum", "unexpected id", "implausible size", "number of parts", moved.id, "Exported 1 new, 0 already in the folder, 10 failed (of 11)"} {
		if !strings.Contains(log, s) {
			t.Errorf("the report does not mention %q", s)
		}
	}
	if _, err := os.Stat("/tmp/cf-evil"); err == nil {
		t.Fatal("wrote outside --out")
	}
	ents, _ := os.ReadDir(filepath.Join(e.out, privDirName, "partial"))
	for _, d := range ents {
		if d.Name() == bad.id || strings.Contains(d.Name(), "..") {
			t.Fatal("a partial file named by the server")
		}
	}
}

func TestExportNamesStayInsideTheFolder(t *testing.T) {
	e := newExportRun(t)
	now := time.Date(2020, 2, 2, 2, 2, 2, 0, time.Local)
	names := []string{"../../../escape.jpg", "..", ".", "/etc/passwd", `a\..\..\b.jpg`, "con:trol\x1b[31m.jpg", "", "Ω/≠\u0085.jpg", strings.Repeat("ü", 300) + ".jpg"}
	var its []*fakeExportItem
	for _, n := range names {
		its = append(its, e.fake.add(n, cfcrypto.RandBytes(20), now, itemOpt{}))
	}
	e.fake.album("../../../../outside", its...)
	e.fake.album("..", its[0])
	if code, _, err := e.run(exportOptions{}); code != 0 {
		t.Fatalf("export: %d %v", code, err)
	}
	got := e.files()
	if len(got) != len(names) {
		t.Fatalf("want %d files, got %v", len(names), got)
	}
	for p := range got {
		if !strings.HasPrefix(p, "Library/"+ym(now)+"/") || strings.Count(p, "/") != 3 || strings.ContainsAny(p, "\\:\x1b") {
			t.Fatalf("unexpected path %q", p)
		}
	}
	ents, _ := os.ReadDir(filepath.Join(e.out, "Albums"))
	for _, d := range ents {
		if strings.Contains(d.Name(), "..") && d.Name() != "_.._.._.._outside" {
			t.Fatalf("album folder %q", d.Name())
		}
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(e.out), "outside")); err == nil {
		t.Fatal("album folder outside --out")
	}
}

// A link planted inside the export folder (Library -> elsewhere) is not followed.
func TestExportDoesNotWriteThroughALinkInTheFolder(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symbolic links need extra rights on Windows")
	}
	e := newExportRun(t)
	elsewhere := t.TempDir()
	os.MkdirAll(e.out, 0o700)
	if err := os.Symlink(elsewhere, filepath.Join(e.out, "Library")); err != nil {
		t.Fatal(err)
	}
	e.fake.add("a.jpg", cfcrypto.RandBytes(20), time.Now(), itemOpt{})
	if code, _, _ := e.run(exportOptions{}); code == 0 {
		t.Fatal("reported success")
	}
	ents, _ := os.ReadDir(elsewhere)
	if len(ents) != 0 {
		t.Fatalf("wrote through the link: %v", ents)
	}
}

func TestExportLockedFolderAndAnotherAccountsFolder(t *testing.T) {
	e := newExportRun(t)
	e.fake.add("open.jpg", cfcrypto.RandBytes(20), time.Now(), itemOpt{})
	e.fake.add("locked.jpg", cfcrypto.RandBytes(20), time.Now(), itemOpt{locked: true})
	e.fake.add("odd.jpg", cfcrypto.RandBytes(20), time.Now(), itemOpt{extraMeta: map[string]any{"locked": "yes", "capture_ts": "soon", "name": 7}})
	code, log, _ := e.run(exportOptions{skipLocked: true})
	if code != 0 || len(e.files()) != 2 || !strings.Contains(log, "Left out 1 items in your locked folder") {
		t.Fatalf("code %d, files %v", code, e.files())
	}
	e.fake.cookie = "s2"
	code, log, _ = e.run(exportOptions{})
	if code != 0 || len(e.files()) != 3 || !strings.Contains(log, "1 of them are in your locked folder") {
		t.Fatalf("code %d, files %v", code, e.files())
	}
	// the same folder for another account is refused
	os.WriteFile(filepath.Join(e.out, privDirName, "account"), []byte(`{"server":"https://x","user":"u2"}`), 0o600)
	e.fake.cookie = "s3"
	if code, _, err := e.run(exportOptions{}); code == 0 || err != errOtherAccount {
		t.Fatalf("another account's folder: %d %v", code, err)
	}
}

func TestExportListThatNeverEndsIsRefused(t *testing.T) {
	e := newExportRun(t)
	for i := 0; i < 3; i++ {
		e.fake.add(fmt.Sprintf("%d.jpg", i), cfcrypto.RandBytes(5), time.Now(), itemOpt{})
	}
	e.fake.loopPages = true
	if code, _, err := e.run(exportOptions{}); code == 0 || err == nil || !strings.Contains(err.Error(), "does not end") {
		t.Fatalf("got %d %v", code, err)
	}
	if e.fake.logouts != 1 {
		t.Fatal("did not sign out after the error")
	}
}

func TestTwoStepSignIn(t *testing.T) {
	e := newExportRun(t)
	e.fake.add("a.jpg", cfcrypto.RandBytes(5), time.Now(), itemOpt{})
	e.fake.totp = "123456"
	var asked []string
	answers := []string{"000000", "123456"}
	e.ask = func(kind string) (string, error) {
		asked = append(asked, kind)
		a := answers[0]
		answers = answers[1:]
		return a, nil
	}
	if code, _, err := e.run(exportOptions{}); code != 0 || err != nil || strings.Join(asked, ",") != "totp,totp" {
		t.Fatalf("code %d %v, asked %v", code, err, asked)
	}
	// only passkeys: a recovery code is asked for; none given ends with a clear message
	e.fake.totp, e.fake.passkeyOnly, e.fake.recovery, e.fake.cookie = "", true, "abcd-efgh", "s2"
	e.ask = func(kind string) (string, error) {
		if kind != "recovery" {
			t.Fatalf("asked for %s", kind)
		}
		return "", nil
	}
	if _, _, err := e.run(exportOptions{}); err != errPasskeyOnly {
		t.Fatalf("passkey only: %v", err)
	}
	e.ask = func(string) (string, error) { return "abcd-efgh", nil }
	if code, _, err := e.run(exportOptions{}); code != 0 || err != nil {
		t.Fatalf("recovery code: %d %v", code, err)
	}
	// nobody to ask (no terminal): a clear error, never a hang
	e.ask = nil
	e.fake.totp, e.fake.passkeyOnly = "123456", false
	if _, _, err := e.run(exportOptions{}); err == nil || !strings.Contains(err.Error(), "two-step") {
		t.Fatalf("no terminal: %v", err)
	}
}

func TestDecryptSideMatchesTheWebAppVectors(t *testing.T) {
	v := loadVectors(t)
	_, kek, _ := deriveFromPassword(v.Password, v.KDF)
	master, err := unlockMasterKey(v.Email, kek, mustB64(t, v.WrappedMasterPW))
	if err != nil {
		t.Fatal(err)
	}
	var all struct {
		WrappedPrivkey string `json:"wrapped_privkey"`
		Sealed         struct {
			ID, Name       string
			Size           int64
			WrappedItemKey string `json:"wrapped_item_key"`
			MetaEnc        string `json:"meta_enc"`
		}
		Album struct {
			ID, Name string
			NameEnc  string `json:"name_enc"`
		}
	}
	raw, _ := os.ReadFile("../../decrypt/testdata/vectors.json")
	json.Unmarshal(raw, &all)
	keys := cfcrypto.NewKeyRing(master, all.WrappedPrivkey, v.Email)
	for _, f := range v.Files {
		e, err := openRecord(keys, remoteItem{ID: f.ID, Size: f.Size, Count: f.Count, WrappedItemKey: f.WrappedItemKey, MetaEnc: f.MetaEnc}, false)
		if err != nil {
			t.Fatalf("%s: %v", f.Name, err)
		}
		if e.name != f.Name {
			t.Fatalf("name %q, want %q", e.name, f.Name)
		}
		if _, err := openRecord(keys, remoteItem{ID: f.ID, Size: f.Size + 1, Count: cfcrypto.SegmentCount(f.Size + 1), WrappedItemKey: f.WrappedItemKey, MetaEnc: f.MetaEnc}, false); err == nil {
			t.Fatalf("%s: another size accepted", f.Name)
		}
	}
	s := all.Sealed
	e, err := openRecord(keys, remoteItem{ID: s.ID, Size: s.Size, Count: cfcrypto.SegmentCount(s.Size), WrappedItemKey: s.WrappedItemKey, MetaEnc: s.MetaEnc}, false)
	if err != nil || e.name != s.Name {
		t.Fatalf("sealed item: %v", err)
	}
	name, err := cfcrypto.DecryptAlbumName(mustB64(t, all.Album.NameEnc), master, all.Album.ID)
	if err != nil || name != all.Album.Name {
		t.Fatalf("album name %q %v", name, err)
	}
	if _, err := cfcrypto.DecryptAlbumName(mustB64(t, all.Album.NameEnc), master, strings.Repeat("0", 32)); err == nil {
		t.Fatal("album name accepted under another id")
	}
}
