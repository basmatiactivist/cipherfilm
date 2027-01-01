package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"cipherfilm-tools/internal/cfcrypto"
)

// An item whose key is sealed to the account's public key may come from the server: it is written, and linked into
// albums, with a photo or video extension only. An item wrapped under the master key keeps its name. Everything
// written is private to the person.
func TestExportNamesOfSealedItemsAndModes(t *testing.T) {
	e := newExportRun(t)
	now := time.Date(2022, 5, 5, 5, 5, 5, 0, time.Local)
	exe := e.fake.add("invoice.exe", cfcrypto.RandBytes(20), now, itemOpt{sealed: true})
	bidi := e.fake.add("IMG_\u202egpj.exe", cfcrypto.RandBytes(21), now, itemOpt{sealed: true})
	photo := e.fake.add("IMG_0001.JPG", cfcrypto.RandBytes(22), now, itemOpt{sealed: true})
	video := e.fake.add("clip.MOV", cfcrypto.RandBytes(23), now, itemOpt{sealed: true})
	bare := e.fake.add("noext", cfcrypto.RandBytes(24), now, itemOpt{sealed: true})
	own := e.fake.add("own.exe", cfcrypto.RandBytes(25), now, itemOpt{})
	ownBidi := e.fake.add("own\u200b\u202egpj.exe", cfcrypto.RandBytes(26), now, itemOpt{})
	e.fake.album("Trip", exe, photo)

	if code, _, err := e.run(exportOptions{}); code != 0 || err != nil {
		t.Fatalf("export: %d %v", code, err)
	}
	dir := "Library/" + ym(now) + "/"
	want := map[string][]byte{
		dir + "invoice.exe.bin": exe.data,
		dir + "IMG_gpj.exe.bin": bidi.data,
		dir + "IMG_0001.JPG":    photo.data,
		dir + "clip.MOV":        video.data,
		dir + "noext.bin":       bare.data,
		dir + "own.exe":         own.data,
		dir + "owngpj.exe":      ownBidi.data,
	}
	got := e.files()
	if len(got) != len(want) {
		t.Fatalf("got files %v", got)
	}
	for p, data := range want {
		if got[p] != sha256.Sum256(data) {
			t.Fatalf("%s missing or different (have %v)", p, got)
		}
	}
	if runtime.GOOS == "windows" {
		return
	}
	trip := filepath.Join(e.out, "Albums", "Trip")
	ents, _ := os.ReadDir(trip)
	var names []string
	for _, d := range ents {
		names = append(names, d.Name())
	}
	if strings.Join(names, "|") != "IMG_0001.JPG|invoice.exe.bin" {
		t.Fatalf("album links %v", names)
	}
	for p := range want {
		fi, err := os.Stat(filepath.Join(e.out, filepath.FromSlash(p)))
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("%s: mode %v %v", p, fi.Mode().Perm(), err)
		}
	}
	for _, d := range []string{"Library", filepath.Join("Library", "2022"), filepath.Join("Library", "2022", "2022-05"), "Albums", filepath.Join("Albums", "Trip")} {
		if fi, err := os.Stat(filepath.Join(e.out, d)); err != nil || fi.Mode().Perm() != 0o700 {
			t.Fatalf("folder %s: mode %v %v", d, fi.Mode().Perm(), err)
		}
	}
}

// listServer answers /api/items with pages of the given entries, one entry per page.
func listServer(t *testing.T, entries []map[string]any) *client {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := strconv.Atoi(r.URL.Query().Get("after"))
		next := ""
		if n+1 < len(entries) {
			next = strconv.Itoa(n + 1)
		}
		json.NewEncoder(w).Encode(map[string]any{"items": entries[n : n+1], "next": next})
	}))
	t.Cleanup(srv.Close)
	c, err := newClient(srv.URL, "x@example.org", "", 2)
	if err != nil {
		t.Fatal(err)
	}
	c.http.Transport = srv.Client().Transport.(*http.Transport).Clone()
	c.backoff = func(int) time.Duration { return time.Millisecond }
	return c
}

// What the server lists is not kept beyond the lengths a real entry has, and not past a fixed total.
func TestListAllKeepsABoundedAmount(t *testing.T) {
	id := strings.Repeat("a", 32)
	entry := func(id, wrapped, meta string) map[string]any {
		return map[string]any{"id": id, "size": 1, "segment_count": 1, "wrapped_item_key": wrapped, "meta_enc": meta, "created_at": 1}
	}
	c := listServer(t, []map[string]any{
		entry(id, "AAAA", strings.Repeat("m", 1000)),
		entry(id, "AAAA", strings.Repeat("m", maxMetaEncLen+1)),
		entry(id, strings.Repeat("w", maxWrappedLen+1), "AAAA"),
		entry(strings.Repeat("i", 1<<20), "AAAA", "AAAA"),
	})
	var kept int64
	items, err := listAll(context.Background(), c, "/api/items", &kept)
	if err != nil || len(items) != 4 {
		t.Fatalf("%d items, %v", len(items), err)
	}
	if kept > 2000+4*recordOverhead {
		t.Fatalf("kept %d bytes of the list", kept)
	}
	if items[0].MetaEnc != strings.Repeat("m", 1000) {
		t.Fatal("an ordinary entry was changed")
	}
	for i, why := range map[int]string{1: "missing metadata", 2: "missing key", 3: "unexpected item id"} {
		if err := checkRecord(items[i]); err == nil || err.Error() != why {
			t.Errorf("entry %d: %v, want %q", i, err, why)
		}
	}

	// the total is counted across lists (the library and the trash) and ends the export when it is passed
	kept = maxListBytes - 1000
	if _, err := listAll(context.Background(), c, "/api/items", &kept); err == nil || !strings.Contains(err.Error(), "larger than any library") {
		t.Fatalf("over the limit: %v", err)
	}
}
