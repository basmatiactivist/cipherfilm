package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cipherfilm-tools/internal/cfcrypto"
)

// Synthetic files only: tiny JPEGs, HEICs and MP4s built here, never real photos.

const mp4Epoch = 2082844800 // seconds from 1904 to 1970

func cat(parts ...[]byte) []byte { return bytes.Join(parts, nil) }

func le32(v int) []byte { return binary.LittleEndian.AppendUint32(nil, uint32(v)) }

func mvhd(created time.Time, durMs int) []byte {
	b := make([]byte, 100)
	binary.BigEndian.PutUint32(b[4:], uint32(created.Unix()+mp4Epoch))
	binary.BigEndian.PutUint32(b[8:], uint32(created.Unix()+mp4Epoch))
	binary.BigEndian.PutUint32(b[12:], 1000)
	binary.BigEndian.PutUint32(b[16:], uint32(durMs))
	return bmff("mvhd", b)
}

// testMP4 is ftyp(brand) + moov(mvhd, extra...) + mdat.
func testMP4(brand string, created time.Time, durMs int, extra ...[]byte) []byte {
	return cat(bmff("ftyp", []byte(brand), be32(0), []byte("isom")),
		bmff("moov", append([][]byte{mvhd(created, durMs)}, extra...)...),
		bmff("mdat", bytes.Repeat([]byte{0xAB}, 300)))
}

// testJPEG is SOI, the given APP1 segments, an APP1 XMP packet (if any), a minimal scan and EOI.
func testJPEG(xmp string, app1 ...[]byte) []byte {
	b := []byte{0xFF, 0xD8}
	seg := func(m byte, payload []byte) {
		b = append(b, 0xFF, m)
		b = binary.BigEndian.AppendUint16(b, uint16(len(payload)+2))
		b = append(b, payload...)
	}
	for _, a := range app1 {
		seg(0xE1, a)
	}
	if xmp != "" {
		seg(0xE1, append([]byte(xmpNS), xmp...))
	}
	seg(0xDA, []byte{1, 1, 0, 0, 0x3f, 0})
	return append(b, 0x12, 0x34, 0x56, 0xFF, 0xD9)
}

// xmpPacket wraps the attributes and children of an rdf:Description; desc starts after "<rdf:Description ".
func xmpPacket(desc string) string {
	return `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
		`<rdf:Description ` + desc + `</rdf:Description></rdf:RDF></x:xmpmeta>`
}

func microVideoXMP(offset int) string {
	return xmpPacket(fmt.Sprintf(`xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="%d">`, offset))
}

func containerXMP(videoLen int, after ...int) string {
	items := ""
	for _, n := range after {
		items += fmt.Sprintf(`<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="GainMap" Item:Length="%d"/></rdf:li>`, n)
	}
	return xmpPacket(`xmlns:Camera="http://ns.google.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" ` +
		`xmlns:Item="http://ns.google.com/photos/1.0/container/item/" Camera:MotionPhoto="1" Camera:MotionPhotoVersion="1">` +
		`<Container:Directory><rdf:Seq>` +
		`<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>` +
		fmt.Sprintf(`<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="%d" Item:Padding="0"/></rdf:li>`, videoLen) +
		items + `</rdf:Seq></Container:Directory>`)
}

// testHEIC is a HEIC whose XMP packet is an rdf+xml item in mdat.
func testHEIC(xmp string) []byte {
	ftyp := bmff("ftyp", []byte("heic"), be32(0), []byte("mif1heic"))
	infe := bmff("infe", []byte{2, 0, 0, 0}, []byte{0, 1}, []byte{0, 0}, []byte("mime"), []byte{0}, []byte("application/rdf+xml\x00"))
	iinf := bmff("iinf", []byte{0, 0, 0, 0}, []byte{0, 1}, infe)
	meta := func(off int) []byte {
		iloc := bmff("iloc", []byte{0, 0, 0, 0}, []byte{0x44, 0x00}, []byte{0, 1}, []byte{0, 1}, []byte{0, 0}, []byte{0, 1}, be32(off), be32(len(xmp)))
		return bmff("meta", be32(0), bmff("hdlr", make([]byte, 24)), iinf, iloc)
	}
	start := len(ftyp) + len(meta(0)) + 8
	return cat(ftyp, meta(start), bmff("mdat", []byte(xmp)))
}

// samsungTrailer is Samsung's SEF data after the photo: the marker, the video, another entry, the directory and SEFT.
func samsungTrailer(video []byte) []byte {
	return cat([]byte{0, 0, 0x30, 0x0a}, le32(16), []byte("MotionPhoto_Data"), video,
		[]byte{0, 0, 0x30, 0x0a}, le32(4), []byte("Junk"), []byte("SEFH"), le32(1), le32(2), le32(40), []byte("SEFT"))
}

func embedded(t *testing.T, data []byte) (int64, int64, bool) {
	t.Helper()
	return findEmbeddedVideo(bytes.NewReader(data), int64(len(data)))
}

func TestEmbeddedMotionPhotos(t *testing.T) {
	when := time.Date(2024, 3, 1, 9, 0, 0, 0, time.UTC)
	video := testMP4("isom", when, 1500)
	heifVideo := testMP4("heic", when, 1500) // a box chain with a HEIF brand: a picture, never a video
	gain := bytes.Repeat([]byte{0}, 100)
	elementForm := xmpPacket(fmt.Sprintf(`xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"><GCamera:MicroVideo>1</GCamera:MicroVideo><GCamera:MicroVideoOffset>%d</GCamera:MicroVideoOffset>`, len(video)))
	cases := []struct {
		name  string
		photo []byte // the photo without the video
		tail  []byte // what follows the video
		video []byte
		want  bool
	}{
		{"MicroVideo", testJPEG(microVideoXMP(len(video))), nil, video, true},
		{"MicroVideo, element form", testJPEG(elementForm), nil, video, true},
		{"MotionPhoto container", testJPEG(containerXMP(len(video))), nil, video, true},
		{"MotionPhoto container, an item after the video", testJPEG(containerXMP(len(video), len(gain))), gain, video, true},
		{"HEIC MotionPhoto container", testHEIC(containerXMP(len(video))), nil, video, true},
		{"corrupt offset: found by searching", testJPEG(microVideoXMP(len(video) + 7)), nil, video, true},
		{"corrupt container length: found by searching", testJPEG(containerXMP(len(video) - 30)), nil, video, true},
		{"HEIF brand is no video", testJPEG(microVideoXMP(len(heifVideo))), nil, heifVideo, false},
		{"no markers: an appended MP4 is ignored", testJPEG(""), nil, video, false},
		{"markers but no video", testJPEG(microVideoXMP(500)), nil, bytes.Repeat([]byte{7}, 600), false},
	}
	for _, c := range cases {
		data := cat(c.photo, c.video, c.tail)
		start, end, ok := embedded(t, data)
		if ok != c.want {
			t.Errorf("%s: found %v, want %v", c.name, ok, c.want)
			continue
		}
		if ok && (start != int64(len(c.photo)) || end != start+int64(len(c.video))) {
			t.Errorf("%s: video at [%d, %d), want [%d, %d)", c.name, start, end, len(c.photo), len(c.photo)+len(c.video))
		}
	}

	// Samsung: the video after MotionPhoto_Data, the SEFT block after it is not part of it
	photo := testJPEG("")
	data := cat(photo, samsungTrailer(video))
	start, end, ok := embedded(t, data)
	if !ok || !bytes.Equal(data[start:end], video) {
		t.Fatalf("samsung: %v [%d, %d)", ok, start, end)
	}
	// the same marker without the SEFT ending is not looked for
	if _, _, ok := embedded(t, data[:len(data)-4]); ok {
		t.Fatal("samsung marker found without the SEFT trailer")
	}
	// a PNG or a plain MP4 is never a motion photo
	for _, d := range [][]byte{video, cat([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 100), video)} {
		if _, _, ok := embedded(t, d); ok {
			t.Fatal("found a motion photo in something that is not a JPEG or HEIC")
		}
	}
}

func TestWalkVideo(t *testing.T) {
	when := time.Date(2024, 3, 1, 9, 0, 0, 0, time.UTC)
	video := testMP4("mp42", when, 1000)
	r := func(b []byte) (int64, bool) { return walkVideo(bytes.NewReader(b), 0, int64(len(b))) }
	if end, ok := r(video); !ok || end != int64(len(video)) {
		t.Fatalf("plain: %d %v", end, ok)
	}
	// a 64-bit mdat
	large := cat(be32(1), []byte("mdat"), binary.BigEndian.AppendUint64(nil, 16+20), make([]byte, 20))
	v64 := cat(bmff("ftyp", []byte("qt  "), be32(0)), large, bmff("moov", mvhd(when, 1)))
	if end, ok := r(v64); !ok || end != int64(len(v64)) {
		t.Fatalf("64-bit: %d %v", end, ok)
	}
	noMoov := cat(bmff("ftyp", []byte("isom"), be32(0)), bmff("mdat", make([]byte, 10)))
	notFtyp := cat(bmff("moov", mvhd(when, 1)), bmff("ftyp", []byte("isom"), be32(0)))
	badType := cat(bmff("ftyp", []byte("isom"), be32(0)), bmff("mo\x01v", nil), bmff("moov", mvhd(when, 1)))
	tooLong := cat(bmff("ftyp", []byte("isom"), be32(0)), be32(1000), []byte("moov"))
	for name, b := range map[string][]byte{"no moov": noMoov, "moov before ftyp": notFtyp, "unprintable type before moov": badType, "box past the end": tooLong} {
		if _, ok := r(b); ok {
			t.Errorf("%s: accepted", name)
		}
	}
}

// A tail of many tiny ftyp boxes without a moov: the search for a misplaced video gives up after a bounded number of
// reads instead of walking the rest of the chain once per box.
func TestEmbeddedSearchIsBounded(t *testing.T) {
	box := bmff("ftyp", []byte("isom"), be32(0)) // 16 bytes
	data := cat(testJPEG(xmpPacket(`xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1">`)),
		bytes.Repeat(box, 200_000))
	cr := &countingReaderAt{r: bytes.NewReader(data)}
	if _, _, ok := findEmbeddedVideo(cr, int64(len(data))); ok {
		t.Fatal("found a video in a chain without moov")
	}
	if cr.n > 3*searchMaxBoxes {
		t.Fatalf("%d reads, want at most %d", cr.n, 3*searchMaxBoxes)
	}
	// a real video right after the photo is still found by searching when the offset is off
	when := time.Date(2024, 3, 1, 9, 0, 0, 0, time.UTC)
	video := testMP4("isom", when, 1500)
	photo := testJPEG(microVideoXMP(len(video) + 7))
	d := cat(photo, video)
	if start, _, ok := embedded(t, d); !ok || start != int64(len(photo)) {
		t.Fatalf("searching: %d %v", start, ok)
	}
}

// appleMakerNote is Apple's MakerNote with the content identifier as tag 0x0011 (out of line, at an offset counted
// from the MakerNote's start).
func appleMakerNote(id string) []byte {
	entry := func(tag, typ uint16, count int, v []byte) []byte {
		b := binary.BigEndian.AppendUint16(nil, tag)
		b = binary.BigEndian.AppendUint16(b, typ)
		return append(append(b, be32(count)...), v...)
	}
	val := append([]byte(id), 0)
	dataAt := 14 + 2 + 2*12 + 4
	mn := append([]byte("Apple iOS\x00"), 0, 1, 'M', 'M')
	mn = binary.BigEndian.AppendUint16(mn, 2)
	mn = append(mn, entry(0x0001, 9, 1, be32(14))...)
	mn = append(mn, entry(0x0011, 2, len(val), be32(dataAt))...)
	mn = append(mn, 0, 0, 0, 0)
	return append(mn, val...)
}

// appleTIFF is a big-endian TIFF: IFD0 pointing at an Exif IFD with the capture date, its offset and a MakerNote.
func appleTIFF(date, offset string, makerNote []byte) []byte {
	type ent struct {
		tag, typ uint16
		data     []byte
	}
	be := binary.BigEndian
	str := func(s string) []byte { return append([]byte(s), 0) }
	exif := []ent{{0x9003, 2, str(date)}, {0x9011, 2, str(offset)}}
	if makerNote != nil {
		exif = append(exif, ent{0x927C, 7, makerNote})
	}
	exifAt := 8 + 2 + 12 + 4
	dataAt := exifAt + 2 + 12*len(exif) + 4
	out := append([]byte("MM\x00*"), be32(8)...)
	out = be.AppendUint16(out, 1)
	out = append(out, be.AppendUint16(be.AppendUint16(nil, 0x8769), 4)...)
	out = append(out, be32(1)...)
	out = append(out, be32(exifAt)...)
	out = append(out, 0, 0, 0, 0)
	out = be.AppendUint16(out, uint16(len(exif)))
	var tail []byte
	for _, e := range exif {
		out = be.AppendUint16(out, e.tag)
		out = be.AppendUint16(out, e.typ)
		out = append(out, be32(len(e.data))...)
		if len(e.data) <= 4 {
			v := make([]byte, 4)
			copy(v, e.data)
			out = append(out, v...)
		} else {
			out = append(out, be32(dataAt+len(tail))...)
			tail = append(tail, e.data...)
		}
	}
	out = append(out, 0, 0, 0, 0)
	return append(out, tail...)
}

func exifApp1(tiff []byte) []byte { return append([]byte("Exif\x00\x00"), tiff...) }

// appleKeysMeta is QuickTime keys + ilst metadata holding the given key/value pairs.
func appleKeysMeta(kv ...string) []byte {
	var keys, items [][]byte
	for i := 0; i+1 < len(kv); i += 2 {
		keys = append(keys, append(append(be32(8+len(kv[i])), "mdta"...), kv[i]...))
		items = append(items, bmff(string(be32(i/2+1)), bmff("data", be32(1), be32(0), []byte(kv[i+1]))))
	}
	return bmff("meta", bmff("hdlr", make([]byte, 8), []byte("mdta"), make([]byte, 13)),
		bmff("keys", append([][]byte{be32(0), be32(len(keys))}, keys...)...), bmff("ilst", items...))
}

func TestAppleContentIdentifier(t *testing.T) {
	const id = "0A1B2C3D-4E5F-4061-8293-A4B5C6D7E8F9"
	if got := appleContentID(appleMakerNote(id)); got != id {
		t.Fatalf("makernote: %q", got)
	}
	for name, mn := range map[string][]byte{
		"not Apple":   append([]byte("Nikon\x00\x00\x00\x00\x00\x00\x01MM"), appleMakerNote(id)[14:]...),
		"short":       []byte("Apple iOS\x00"),
		"offset past": append(appleMakerNote(id)[:len(appleMakerNote(id))-len(id)-1], 'x'),
	} {
		if got := appleContentID(mn); got != "" {
			t.Errorf("%s: %q", name, got)
		}
	}
	// read through EXIF, in a JPEG
	jpg := testJPEG("", exifApp1(appleTIFF("2024:05:01 10:00:00", "+02:00", appleMakerNote(id))))
	x, err := readExif(bytes.NewReader(jpg), int64(len(jpg)))
	if err != nil || x.ContentID != id {
		t.Fatalf("exif: %v %+v", err, x)
	}
	if ts, _, ok := x.captureTime(time.UTC); !ok || !ts.Equal(time.Date(2024, 5, 1, 8, 0, 0, 0, time.UTC)) {
		t.Fatalf("capture %v", ts)
	}
	// and in a MOV's QuickTime metadata, next to other keys
	for _, moovFirst := range []bool{true, false} {
		mov := movie(moovFirst, mvhd(time.Date(2024, 5, 1, 8, 0, 0, 0, time.UTC), 2500),
			appleKeysMeta("com.apple.quicktime.make", "Apple", appleContentKey, id))
		v, err := readVideo(bytes.NewReader(mov), int64(len(mov)))
		if err != nil || v.ContentID != id || v.Duration != 2.5 {
			t.Fatalf("mov: %v %+v", err, v)
		}
	}
	// an identifier with control characters is no identifier
	mov := movie(true, mvhd(time.Now(), 1), appleKeysMeta(appleContentKey, "bad\x1bid"))
	if v, _ := readVideo(bytes.NewReader(mov), int64(len(mov))); v.ContentID != "" {
		t.Fatalf("got %q", v.ContentID)
	}
}

func TestPairingLivePhotos(t *testing.T) {
	lf := func(p string) *localFile { return &localFile{Path: p, Name: filepath.Base(p)} }
	const t0 = int64(1714550400000)
	photo := func(p, cid string, ts int64) pairCand { return pairCand{f: lf(p), cid: cid, ts: ts, hasTS: ts != 0} }
	video := func(p, cid string, ts int64, dur float64) pairCand {
		return pairCand{f: lf(p), cid: cid, ts: ts, hasTS: ts != 0, dur: dur}
	}
	cases := []struct {
		name   string
		photos []pairCand
		videos []pairCand
		want   map[string]string // photo path → video path
	}{
		{"content id, names differ", []pairCand{photo("/a/IMG_1.HEIC", "X", t0)}, []pairCand{video("/b/other.MOV", "X", 0, 3)}, map[string]string{"/a/IMG_1.HEIC": "/b/other.MOV"}},
		{"name and time within 1 s", []pairCand{photo("/a/IMG_2.HEIC", "", t0)}, []pairCand{video("/a/img_2.mov", "", t0+900, 3)}, map[string]string{"/a/IMG_2.HEIC": "/a/img_2.mov"}},
		{"time too far apart", []pairCand{photo("/a/IMG_3.HEIC", "", t0)}, []pairCand{video("/a/IMG_3.MOV", "", t0+1500, 3)}, map[string]string{}},
		{"a capture time missing", []pairCand{photo("/a/IMG_4.HEIC", "", t0)}, []pairCand{video("/a/IMG_4.MOV", "", 0, 3)}, map[string]string{}},
		{"conflicting content ids", []pairCand{photo("/a/IMG_5.HEIC", "X", t0)}, []pairCand{video("/a/IMG_5.MOV", "Y", t0, 3)}, map[string]string{}},
		{"one id missing still pairs by name", []pairCand{photo("/a/IMG_6.HEIC", "X", t0)}, []pairCand{video("/a/IMG_6.MOV", "", t0, 3)}, map[string]string{"/a/IMG_6.HEIC": "/a/IMG_6.MOV"}},
		{"long video never pairs", []pairCand{photo("/a/IMG_7.HEIC", "X", t0)}, []pairCand{video("/a/IMG_7.MOV", "X", t0, 15.5)}, map[string]string{}},
		{"other folder: no name pairing", []pairCand{photo("/a/IMG_8.HEIC", "", t0)}, []pairCand{video("/b/IMG_8.MOV", "", t0, 3)}, map[string]string{}},
		{"one to one", []pairCand{photo("/a/IMG_9.HEIC", "X", t0), photo("/a/IMG_9.JPG", "X", t0)}, []pairCand{video("/a/IMG_9.MOV", "X", t0, 3)}, map[string]string{"/a/IMG_9.HEIC": "/a/IMG_9.MOV"}},
		{"the closer of two by time", []pairCand{photo("/a/IMG_10.HEIC", "", t0)}, []pairCand{video("/a/IMG_10.MOV", "", t0+800, 3), video("/a/IMG_10.mov", "", t0+100, 3)}, map[string]string{"/a/IMG_10.HEIC": "/a/IMG_10.mov"}},
	}
	for _, c := range cases {
		got := map[string]string{}
		for p, v := range pairLivePhotos(c.photos, c.videos) {
			got[p.Path] = v.Path
		}
		if fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// uploadedMeta decrypts the metadata of every finished item: name → (id, meta).
func uploadedMeta(t *testing.T, f *fakeServer, master []byte) map[string]struct {
	id string
	m  itemMeta
} {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]struct {
		id string
		m  itemMeta
	}{}
	for id, it := range f.items {
		if it.state != "ready" {
			continue
		}
		ik, err := cfcrypto.UnwrapItemKey(mustB64(t, it.wrapped), master, id)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := cfcrypto.DecryptMeta(mustB64(t, it.meta), ik, id)
		if err != nil {
			t.Fatal(err)
		}
		var m itemMeta
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		out[m.Name] = struct {
			id string
			m  itemMeta
		}{id, m}
	}
	return out
}

type motionFolder struct {
	dir   string
	video []byte // the video inside motion.jpg
}

func writeMotionFolder(t *testing.T) motionFolder {
	t.Helper()
	dir := t.TempDir()
	put := func(name string, data []byte) {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	video := testMP4("isom", time.Date(2024, 3, 1, 9, 0, 0, 0, time.UTC), 1500)
	put("motion.jpg", cat(testJPEG(microVideoXMP(len(video))), video))
	// a Live Photo matched by its content identifier (the names differ)
	const id = "11111111-2222-4333-8444-555555555555"
	put("IMG_0001.JPG", testJPEG("", exifApp1(appleTIFF("2024:05:01 10:00:00", "+02:00", appleMakerNote(id)))))
	put("IMG_9999.MOV", movie(true, mvhd(time.Date(2024, 5, 1, 8, 0, 0, 0, time.UTC), 2500), appleKeysMeta(appleContentKey, id)))
	// one matched by name and time
	put("IMG_0002.JPG", testJPEG("", exifApp1(appleTIFF("2024:05:02 10:00:00", "+02:00", nil))))
	put("IMG_0002.mov", movie(false, mvhd(time.Date(2024, 5, 2, 8, 0, 0, 0, time.UTC), 2000)))
	// same name, 5 s apart: two ordinary items
	put("IMG_0003.JPG", testJPEG("", exifApp1(appleTIFF("2024:05:03 10:00:00", "+02:00", nil))))
	put("IMG_0003.MOV", movie(false, mvhd(time.Date(2024, 5, 3, 8, 0, 5, 0, time.UTC), 2000)))
	return motionFolder{dir, video}
}

func runImport(t *testing.T, srv *httptest.Server, email, password, dir string) int {
	t.Helper()
	t.Setenv("CIPHERFILM_PASSWORD", password)
	testClient = func(c *client) {
		c.http.Transport = srv.Client().Transport.(*http.Transport).Clone()
		c.backoff = func(int) time.Duration { return time.Millisecond }
	}
	defer func() { testClient = nil }()
	var log bytes.Buffer
	code, err := run(context.Background(), options{server: srv.URL, email: email, parallel: 2, segments: 2}, dir, &log)
	t.Log(log.String())
	if err != nil {
		t.Logf("run: %v", err)
	}
	return code
}

func TestImportLinksMotionPhotosAndLivePhotos(t *testing.T) {
	const email, password = "motion@example.org", "pw"
	fake, master := newFake(t, email, password)
	srv := httptest.NewTLSServer(fake)
	defer srv.Close()
	mf := writeMotionFolder(t)
	t.Setenv("CIPHERFILM_UPLOAD_STATE", t.TempDir())

	if code := runImport(t, srv, email, password, mf.dir); code != 0 {
		t.Fatalf("exit %d", code)
	}
	got := uploadedMeta(t, fake, master)
	if len(got) != 8 {
		t.Fatalf("%d items, want 8: %v", len(got), got)
	}
	link := func(photo, video, from string) {
		t.Helper()
		p, v := got[photo], got[video]
		if p.m.Motion == nil || p.m.Motion.ID != v.id || p.m.Motion.From != from || v.m.MotionOf != p.id || p.m.MotionOf != "" || v.m.Motion != nil {
			t.Fatalf("%s ↔ %s: photo %+v / video motion_of %q (ids %s, %s)", photo, video, p.m.Motion, v.m.MotionOf, p.id, v.id)
		}
	}
	link("motion.jpg", "motion.mp4", "file")
	link("IMG_0001.JPG", "IMG_9999.MOV", "pair")
	link("IMG_0002.JPG", "IMG_0002.mov", "pair")
	for _, n := range []string{"IMG_0003.JPG", "IMG_0003.MOV"} {
		if m := got[n].m; m.Motion != nil || m.MotionOf != "" {
			t.Fatalf("%s linked: %+v", n, m)
		}
	}
	mp4 := got["motion.mp4"].m
	if mp4.Mime != "video/mp4" || mp4.Size != int64(len(mf.video)) || mp4.Duration != 1.5 ||
		mp4.CaptureTS != time.Date(2024, 3, 1, 9, 0, 0, 0, time.UTC).UnixMilli() {
		t.Fatalf("motion.mp4 meta: %+v", mp4)
	}
	sums := fake.decryptAll(t, master)
	if sums["motion.mp4"] != sha256.Sum256(mf.video) {
		t.Fatal("the extracted video differs from the bytes in the photo")
	}
	orig, _ := os.ReadFile(filepath.Join(mf.dir, "motion.jpg"))
	if sums["motion.jpg"] != sha256.Sum256(orig) {
		t.Fatal("the photo was not uploaded unchanged")
	}

	// again with the same resume file: nothing is sent twice
	before := len(fake.items)
	fake.segPuts = 0
	if code := runImport(t, srv, email, password, mf.dir); code != 0 || fake.segPuts != 0 || len(fake.items) != before {
		t.Fatalf("second run: exit %d, %d parts, %d → %d items", code, fake.segPuts, before, len(fake.items))
	}
	// and with a fresh one: everything is found in the library, the extracted video is not uploaded again either
	t.Setenv("CIPHERFILM_UPLOAD_STATE", t.TempDir())
	if code := runImport(t, srv, email, password, mf.dir); code != 0 || fake.segPuts != 0 || len(fake.items) != before {
		t.Fatalf("third run: exit %d, %d parts, %d → %d items", code, fake.segPuts, before, len(fake.items))
	}
}

func TestImportResumesAPairStoppedBeforeThePhoto(t *testing.T) {
	const email, password = "motion@example.org", "pw"
	fake, master := newFake(t, email, password)
	srv := httptest.NewTLSServer(fake)
	defer srv.Close()
	mf := writeMotionFolder(t)
	t.Setenv("CIPHERFILM_UPLOAD_STATE", t.TempDir())
	// the videos are finished (naming their photos), the photos are not
	fake.noPhotos = true
	if code := runImport(t, srv, email, password, mf.dir); code == 0 {
		t.Fatal("first run reported success")
	}
	if n := len(uploadedMeta(t, fake, master)); n != 4 {
		t.Fatalf("%d items finished in the first run, want the 4 videos", n)
	}
	fake.noPhotos, fake.segPuts = false, 0
	if code := runImport(t, srv, email, password, mf.dir); code != 0 {
		t.Fatalf("second run: exit %d", code)
	}
	got := uploadedMeta(t, fake, master)
	if len(got) != 8 || fake.segPuts != 0 {
		t.Fatalf("%d items, want 8; %d parts sent again", len(got), fake.segPuts)
	}
	for photo, video := range map[string]string{"motion.jpg": "motion.mp4", "IMG_0001.JPG": "IMG_9999.MOV", "IMG_0002.JPG": "IMG_0002.mov"} {
		p, v := got[photo], got[video]
		// a video finished in the first run names the photo; the photo, finished now, names it back
		if p.m.Motion == nil || p.m.Motion.ID != v.id || v.m.MotionOf != p.id {
			t.Fatalf("%s ↔ %s not linked after resuming: %+v / %q", photo, video, p.m.Motion, v.m.MotionOf)
		}
	}
}

func TestImportPhotoWithoutItsVideoWhenTheVideoFails(t *testing.T) {
	const email, password = "motion@example.org", "pw"
	fake, master := newFake(t, email, password)
	srv := httptest.NewTLSServer(fake)
	defer srv.Close()
	mf := writeMotionFolder(t)
	t.Setenv("CIPHERFILM_UPLOAD_STATE", t.TempDir())
	fake.noVideos = true
	// the MOVs fail (counted, so the run asks to be repeated); the motion photo's video only gives a note
	if code := runImport(t, srv, email, password, mf.dir); code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	got := uploadedMeta(t, fake, master)
	for _, n := range []string{"motion.jpg", "IMG_0001.JPG", "IMG_0002.JPG", "IMG_0003.JPG"} {
		if it, ok := got[n]; !ok || it.m.Motion != nil {
			t.Fatalf("%s: uploaded %v, motion %+v", n, ok, it.m.Motion)
		}
	}
	if len(got) != 4 {
		t.Fatalf("%d items, want the 4 photos", len(got))
	}
}

func TestExportWritesLivePhotosTogether(t *testing.T) {
	e := newExportRun(t)
	d1 := time.Date(2024, 5, 1, 10, 0, 0, 0, time.Local)
	d2 := time.Date(2024, 6, 9, 10, 0, 0, 0, time.Local) // the MOV's own date would put it in another folder
	id := func() string { return hex.EncodeToString(cfcrypto.RandBytes(16)) }
	photoID, movID, filePhotoID, mp4ID, otherID := id(), id(), id(), id(), id()

	e.fake.add("IMG_0001.mov", cfcrypto.RandBytes(40), d1, itemOpt{extraMeta: map[string]any{"mime": "video/quicktime"}}) // takes the plain name
	photo := e.fake.add("IMG_0001.HEIC", cfcrypto.RandBytes(300), d1, itemOpt{id: photoID, extraMeta: map[string]any{"mime": "image/heic", "motion": map[string]any{"id": movID, "from": "pair"}}})
	mov := e.fake.add("clip.MOV", cfcrypto.RandBytes(200), d2, itemOpt{id: movID, extraMeta: map[string]any{"mime": "video/quicktime", "motion_of": photoID}})
	fp := e.fake.add("PXL_1.jpg", cfcrypto.RandBytes(500), d1, itemOpt{id: filePhotoID, extraMeta: map[string]any{"motion": map[string]any{"id": mp4ID, "from": "file"}}})
	e.fake.add("PXL_1.mp4", cfcrypto.RandBytes(100), d1, itemOpt{id: mp4ID, extraMeta: map[string]any{"mime": "video/mp4", "motion_of": filePhotoID}})
	// a video whose photo doesn't name it back is an ordinary video
	orphan := e.fake.add("orphan.mp4", cfcrypto.RandBytes(70), d2, itemOpt{id: otherID, extraMeta: map[string]any{"mime": "video/mp4", "motion_of": photoID}})
	e.fake.album("Trip", photo, mov)

	code, log, err := e.run(exportOptions{})
	if code != 0 || err != nil {
		t.Fatalf("export: %d %v", code, err)
	}
	got := e.files()
	lib := "Library/" + ym(d1) + "/"
	want := map[string][]byte{
		lib + "IMG_0001.HEIC":                  photo.data,
		lib + "IMG_0001-" + movID[:6] + ".MOV": mov.data, // next to its photo, under its name; the plain name was taken
		lib + "PXL_1.jpg":                      fp.data,
		"Library/" + ym(d2) + "/orphan.mp4":    orphan.data,
		lib + "IMG_0001.mov":                   e.fake.items[0].data,
	}
	for p, data := range want {
		if got[p] != sha256.Sum256(data) {
			t.Errorf("%s missing or wrong (have %v)", p, keys(got))
		}
	}
	if len(got) != len(want) {
		t.Errorf("%d files, want %d: %v", len(got), len(want), keys(got))
	}
	for _, n := range []string{"IMG_0001.HEIC", "IMG_0001-" + movID[:6] + ".MOV"} { // the album links both
		if _, err := os.Stat(filepath.Join(e.out, "Albums", "Trip", n)); err != nil {
			t.Errorf("album: %v", err)
		}
	}
	if !strings.Contains(log, "motion photo videos") {
		t.Errorf("no note about the motion photo videos left out: %s", log)
	}
	// a second run finds everything in place
	if code, _, err := e.run(exportOptions{}); code != 0 || err != nil || len(e.files()) != len(want) {
		t.Fatalf("second run: %d %v", code, err)
	}
}

func TestExportPairAcrossLibraryAndTrashIsNotLinked(t *testing.T) {
	e := newExportRun(t)
	d1 := time.Date(2024, 5, 1, 10, 0, 0, 0, time.Local)
	d2 := time.Date(2024, 7, 1, 10, 0, 0, 0, time.Local)
	photoID, movID := hex.EncodeToString(cfcrypto.RandBytes(16)), hex.EncodeToString(cfcrypto.RandBytes(16))
	photo := e.fake.add("IMG_7.JPG", cfcrypto.RandBytes(30), d1, itemOpt{trashed: true, id: photoID, extraMeta: map[string]any{"motion": map[string]any{"id": movID, "from": "pair"}}})
	mov := e.fake.add("clip.MOV", cfcrypto.RandBytes(20), d2, itemOpt{id: movID, extraMeta: map[string]any{"mime": "video/quicktime", "motion_of": photoID}})
	if code, _, err := e.run(exportOptions{includeTrash: true}); code != 0 || err != nil {
		t.Fatalf("export: %d %v", code, err)
	}
	got := e.files()
	if got["Trash/"+ym(d1)+"/IMG_7.JPG"] != sha256.Sum256(photo.data) || got["Library/"+ym(d2)+"/clip.MOV"] != sha256.Sum256(mov.data) || len(got) != 2 {
		t.Fatalf("files: %v", keys(got))
	}
}

func keys(m map[string][32]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

// The detector reads untrusted files: any bytes give an answer inside the file, never a panic or a runaway read.
func FuzzFindEmbeddedVideo(f *testing.F) {
	when := time.Date(2024, 3, 1, 9, 0, 0, 0, time.UTC)
	video := testMP4("isom", when, 1500)
	f.Add(cat(testJPEG(microVideoXMP(len(video))), video))
	f.Add(cat(testJPEG(containerXMP(len(video))), video))
	f.Add(cat(testHEIC(containerXMP(len(video))), video))
	f.Add(cat(testJPEG(""), samsungTrailer(video)))
	f.Add(cat(testJPEG(microVideoXMP(len(video)+9)), video))
	f.Add(appleMakerNote("ID"))
	f.Fuzz(func(t *testing.T, data []byte) {
		start, end, ok := findEmbeddedVideo(bytes.NewReader(data), int64(len(data)))
		if ok && (start <= 0 || end <= start || end > int64(len(data))) {
			t.Fatalf("video at [%d, %d) of %d bytes", start, end, len(data))
		}
		appleContentID(data)
	})
}
