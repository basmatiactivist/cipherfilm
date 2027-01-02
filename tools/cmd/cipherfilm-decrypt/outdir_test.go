package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// restoreFixture is one restorable item of the test vectors (an empty file), under a name of the test's choice.
func restoreFixture(t *testing.T) (*backupDir, *cfcrypto.KeyRing, func(name string) itemRow) {
	t.Helper()
	v := load(t)
	master, err := masterViaPassword(t, v, v.Password)
	if err != nil {
		t.Fatal(err)
	}
	keys := cfcrypto.NewKeyRing(master, v.WrappedPrivkey, v.Email)
	f := v.Files[0]
	ik, err := cfcrypto.UnwrapItemKey(mustB64(f.WrappedItemKey), master, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	b := &backupDir{blobs: t.TempDir()}
	seg := b.segmentPath(f.ID, 0)
	os.MkdirAll(filepath.Dir(seg), 0o700)
	if err := os.WriteFile(seg, mustB64(f.Segment0), 0o600); err != nil {
		t.Fatal(err)
	}
	own := cfcrypto.B64.EncodeToString(sealFor(t, ik, master, "wrap/item", f.ID))
	return b, keys, func(name string) itemRow {
		// captured 2024-05-01 (UTC): Library/2024/2024-05
		mj, _ := json.Marshal(map[string]any{"name": name, "mime": "image/jpeg", "size": f.Size, "capture_ts": 1714565000000})
		return itemRow{ID: f.ID, Size: f.Size, Count: f.Count, Created: 1, WrappedKey: own, MetaEnc: cfcrypto.B64.EncodeToString(sealFor(t, append(mj, 0x80), cfcrypto.Derive(ik, "ITEMMETA", 0), "meta", f.ID))}
	}
}

// Audit #34: a folder link inside --out (as a hostile backup folder can hold, when --out lies in it) is never written
// through, and --out inside the backup folder is refused outright.
func TestNoWriteThroughLinkedFolders(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks need extra rights on Windows")
	}
	b, keys, item := restoreFixture(t)
	work := t.TempDir()
	out, elsewhere := filepath.Join(work, "out"), filepath.Join(work, "elsewhere")
	os.MkdirAll(filepath.Join(out, "Library"), 0o700)
	os.MkdirAll(elsewhere, 0o700)
	if err := os.Symlink(elsewhere, filepath.Join(out, "Library", "2024")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := restoreItem(b, item("IMG_0001.JPG"), keys, options{out: out}, map[string]bool{}); !errors.Is(err, errLinkInPath) {
		t.Fatalf("restored through a linked folder: %v", err)
	}
	if es, _ := os.ReadDir(elsewhere); len(es) != 0 {
		t.Fatalf("written outside --out: %v", es)
	}
	// a file where a folder belongs is refused too
	os.Remove(filepath.Join(out, "Library", "2024"))
	os.WriteFile(filepath.Join(out, "Library", "2024"), nil, 0o600)
	if err := mkdirUnder(out, filepath.Join("Library", "2024", "2024-05")); !errors.Is(err, errLinkInPath) {
		t.Fatalf("file in the path: %v", err)
	}
	// album folders the same way
	os.Symlink(elsewhere, filepath.Join(out, "Albums"))
	if err := mkdirUnder(out, filepath.Join("Albums", "Holiday")); !errors.Is(err, errLinkInPath) {
		t.Fatalf("linked Albums: %v", err)
	}

	// --out inside the backup folder (or its blobs folder), also by way of a link to it: refused
	root := filepath.Join(work, "backup")
	blobs := filepath.Join(root, "blobs")
	os.MkdirAll(blobs, 0o700)
	os.Symlink(root, filepath.Join(work, "to-backup"))
	for _, o := range []string{root, filepath.Join(root, "cipherfilm-restored"), filepath.Join(blobs, "x"), filepath.Join(work, "to-backup", "restored")} {
		if _, err := prepareOut(o, root, blobs); err == nil || !strings.Contains(err.Error(), "inside the backup folder") {
			t.Errorf("--out %s: %v", o, err)
		}
	}
	got, err := prepareOut(filepath.Join(work, "restored"), root, blobs)
	if err != nil {
		t.Fatal(err)
	}
	if want, _ := filepath.EvalSymlinks(filepath.Join(work, "restored")); got != want {
		t.Fatalf("prepared %s, want %s", got, want)
	}
}

// Audit #35: a name in the 8.3 short form could stand for another restored file's short name on Windows (or FAT) and be
// written over it: such names are made long, and a file already in --out is never replaced.
func TestShortNamesAndExistingFilesAreNeverWrittenOver(t *testing.T) {
	id := "0123456789abcdef0123456789abcdef"
	for in, want := range map[string]string{
		"IMG_00~1.JPG": "IMG_00~1-012345.JPG", "img_20~12.jpeg": "img_20~12.jpeg", "PROGRA~1": "PROGRA~1-012345",
		"IM4A3F~1.MOV": "IM4A3F~1-012345.MOV", "~1.jpg": "~1-012345.jpg", "IMG_0001.JPG": "IMG_0001.JPG",
		"a~b.jpg": "a~b.jpg", "LONGNAME~1.JPG": "LONGNAME~1.JPG", "IMG~1.HEIC": "IMG~1.HEIC",
	} {
		if got := notShortName(in, id); got != want {
			t.Errorf("%q → %q, want %q", in, got, want)
		}
	}

	b, keys, item := restoreFixture(t)
	out := filepath.Join(t.TempDir(), "out")
	dir := filepath.Join(out, "Library", "2024", "2024-05")
	os.MkdirAll(dir, 0o700)
	// the person's file already there: kept as it is, the restored item gets another name
	mine := filepath.Join(dir, "IMG_0001.JPG")
	os.WriteFile(mine, []byte("mine"), 0o600)
	rel, _, err := restoreItem(b, item("IMG_0001.JPG"), keys, options{out: out}, map[string]bool{})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(rel) == "IMG_0001.JPG" {
		t.Fatalf("restored over an existing file: %s", rel)
	}
	if got, _ := os.ReadFile(mine); string(got) != "mine" {
		t.Fatal("the existing file was changed")
	}
	// a temp file a stopped run left behind is neither reused nor replaced: the item gets another name
	left := filepath.Join(dir, "IMG_0002.JPG.partial")
	os.WriteFile(left, []byte("half"), 0o600)
	rel, _, err = restoreItem(b, item("IMG_0002.JPG"), keys, options{out: out}, map[string]bool{})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(rel) == "IMG_0002.JPG" {
		t.Fatalf("restored next to a leftover temp file under its name: %s", rel)
	}
	if got, _ := os.ReadFile(left); string(got) != "half" {
		t.Fatal("the leftover temp file was changed")
	}
	// a short-form name is restored under a long one
	rel, _, err = restoreItem(b, item("IMG_00~1.JPG"), keys, options{out: out}, map[string]bool{})
	if err != nil {
		t.Fatal(err)
	}
	if base := filepath.Base(rel); shortName.MatchString(base) && len(strings.TrimSuffix(base, filepath.Ext(base))) <= 8 {
		t.Fatalf("restored under a short name: %s", rel)
	}
	// and the final move never replaces a file that appeared meanwhile
	tmp := filepath.Join(dir, "x.partial")
	os.WriteFile(tmp, []byte("new"), 0o600)
	if err := place(tmp, mine); err == nil {
		t.Fatal("place replaced an existing file")
	}
	if got, _ := os.ReadFile(mine); string(got) != "mine" {
		t.Fatal("the existing file was changed")
	}
}
