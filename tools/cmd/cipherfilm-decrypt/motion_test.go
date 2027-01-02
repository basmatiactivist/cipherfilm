package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"cipherfilm-tools/internal/cfcrypto"
)

// testdata/motion.json holds the metadata of motion photos and Live Photos (docs/MOTION.md) for four items of
// testdata/vectors.json (same ids, keys and segments; only meta_enc is new): a Live Photo (a photo whose `motion`
// names a MOV with from "pair", the MOV's `motion_of` naming the photo) and a motion photo (from "file", its extracted
// MP4). The metadata is sealed with this tool's own format (sealFor: a fixed nonce, so the file stays the same when
// written again). Write it again with CIPHERFILM_WRITE_MOTION_FIXTURE=1 go test -run TestMotionFixture.
type motionFixture struct {
	Comment string `json:"comment"`
	Items   []struct {
		File    int    `json:"file"` // index into vectors.json files
		Name    string `json:"name"`
		MetaEnc string `json:"meta_enc"`
	} `json:"items"`
}

func motionMetas(v vectors) []map[string]any {
	day := func(m time.Month, d int) int64 { return time.Date(2024, m, d, 10, 0, 0, 0, time.UTC).UnixMilli() }
	f := v.Files
	return []map[string]any{
		// the Live Photo: its photo (file 1) and MOV (file 2); the MOV's own date is in another month
		{"name": "IMG_0001.HEIC", "mime": "image/heic", "size": f[1].Size, "capture_ts": day(5, 1), "lastModified": day(5, 1),
			"motion": map[string]any{"id": f[2].ID, "from": "pair"}},
		{"name": "clip.MOV", "mime": "video/quicktime", "size": f[2].Size, "capture_ts": day(6, 9), "lastModified": day(6, 9),
			"duration": 2.5, "motion_of": f[1].ID},
		// the motion photo (file 3) and the video taken out of it (file 0)
		{"name": "PXL_1.jpg", "mime": "image/jpeg", "size": f[3].Size, "capture_ts": day(5, 2), "lastModified": day(5, 2),
			"motion": map[string]any{"id": f[0].ID, "from": "file"}},
		{"name": "PXL_1.mp4", "mime": "video/mp4", "size": f[0].Size, "capture_ts": day(5, 2), "lastModified": day(5, 2),
			"motion_of": f[3].ID},
	}
}

func TestMotionFixture(t *testing.T) {
	v := load(t)
	master, err := masterViaPassword(t, v, v.Password)
	if err != nil {
		t.Fatal(err)
	}
	files := []int{1, 2, 3, 0}
	if os.Getenv("CIPHERFILM_WRITE_MOTION_FIXTURE") == "1" {
		fx := motionFixture{Comment: "Motion photo and Live Photo metadata for items of vectors.json; see tools/cmd/cipherfilm-decrypt/motion_test.go"}
		for i, m := range motionMetas(v) {
			f := v.Files[files[i]]
			ik, err := cfcrypto.UnwrapItemKey(mustB64(f.WrappedItemKey), master, f.ID)
			if err != nil {
				t.Fatal(err)
			}
			mj, _ := json.Marshal(m)
			fx.Items = append(fx.Items, struct {
				File    int    `json:"file"`
				Name    string `json:"name"`
				MetaEnc string `json:"meta_enc"`
			}{files[i], m["name"].(string), cfcrypto.B64.EncodeToString(sealFor(t, append(mj, 0x80), cfcrypto.Derive(ik, "ITEMMETA", 0), "meta", f.ID))})
		}
		out, _ := json.MarshalIndent(fx, "", "  ")
		if err := os.WriteFile("../../decrypt/testdata/motion.json", append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile("../../decrypt/testdata/motion.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx motionFixture
	if err := json.Unmarshal(raw, &fx); err != nil || len(fx.Items) != 4 {
		t.Fatalf("motion.json: %v (%d items)", err, len(fx.Items))
	}
	keys := cfcrypto.NewKeyRing(master, v.WrappedPrivkey, v.Email)
	b := &backupDir{blobs: t.TempDir()}
	var rows []itemRow
	for _, x := range fx.Items {
		f := v.Files[x.File]
		seg := b.segmentPath(f.ID, 0)
		os.MkdirAll(filepath.Dir(seg), 0o700)
		if err := os.WriteFile(seg, mustB64(f.Segment0), 0o600); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, itemRow{ID: f.ID, Size: f.Size, Count: f.Count, Created: 1, WrappedKey: f.WrappedItemKey, MetaEnc: x.MetaEnc})
	}
	// the metadata decodes (the new fields don't stop it) and names the other item of each pair
	photo, mov, still, mp4 := v.Files[1].ID, v.Files[2].ID, v.Files[3].ID, v.Files[0].ID
	want := []struct{ id, from, of string }{{mov, "pair", ""}, {"", "", photo}, {mp4, "file", ""}, {"", "", still}}
	for i, it := range rows {
		m, _, _, err := openItem(it, keys)
		if err != nil {
			t.Fatalf("%s: %v", fx.Items[i].Name, err)
		}
		id, from := m.motionLink()
		if m.Name != fx.Items[i].Name || id != want[i].id || from != want[i].from || m.motionOf() != want[i].of {
			t.Fatalf("%s: motion %q %q, motion_of %q", m.Name, id, from, m.motionOf())
		}
	}
	if got := livePhotoPairs(rows, keys); len(got) != 1 || got[mov] != photo {
		t.Fatalf("pairs %v", got)
	}

	// every item is restored, the motion photo's video too; the MOV goes next to its photo under its name
	out := filepath.Join(t.TempDir(), "out")
	done, failures, _ := restoreItems(b, rows, keys, options{out: out})
	if len(failures) > 0 || len(done) != 4 {
		t.Fatalf("restored %d, failures %v", len(done), failures)
	}
	may := filepath.Join("Library", "2024", "2024-05")
	paths := map[string]string{
		photo: filepath.Join(may, "IMG_0001.HEIC"),
		mov:   filepath.Join(may, "IMG_0001.MOV"),
		still: filepath.Join(may, "PXL_1.jpg"),
		mp4:   filepath.Join(may, "PXL_1.mp4"),
	}
	for _, f := range v.Files {
		if done[f.ID].path != paths[f.ID] {
			t.Fatalf("%s restored as %q, want %q", f.ID, done[f.ID].path, paths[f.ID])
		}
		data, err := os.ReadFile(filepath.Join(out, paths[f.ID]))
		sum := sha256.Sum256(data)
		if err != nil || hex.EncodeToString(sum[:]) != f.SHA256 {
			t.Fatalf("%s: content differs (%v)", paths[f.ID], err)
		}
	}

	// the photo in the trash and the MOV not: no pair, each as it is
	rows[0].Trashed = sql.NullInt64{Int64: 1, Valid: true}
	if got := livePhotoPairs(rows, keys); len(got) != 0 {
		t.Fatalf("pairs across library and trash: %v", got)
	}
}

// A motion field of the wrong shape is no link, and never a reason to refuse the item.
func TestMalformedMotionFieldsStillRead(t *testing.T) {
	for _, raw := range []string{
		`{"name":"a.jpg","size":1,"capture_ts":1,"motion":"x","motion_of":7}`,
		`{"name":"a.jpg","size":1,"capture_ts":1,"motion":{"id":"../../x","from":"pair"},"motion_of":null}`,
		`{"name":"a.jpg","size":1,"capture_ts":1,"motion":{"id":"0123456789abcdef0123456789abcdef","from":"elsewhere"}}`,
	} {
		var m meta
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if id, from := m.motionLink(); id != "" || from != "" || m.motionOf() != "" {
			t.Fatalf("%s: read a link %q %q %q", raw, id, from, m.motionOf())
		}
	}
}
