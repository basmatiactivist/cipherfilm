package main

// Motion photos and Live Photos (docs/MOTION.md), found on this computer before anything is uploaded:
//
//   - embedded: an MP4 appended to a JPEG or HEIC (Google's XMP GCamera:MicroVideo / Camera:MotionPhoto with a
//     Container:Directory, Samsung's "MotionPhoto_Data" trailer). The bytes are only taken for a video when they walk
//     as an MP4/QuickTime file: an ftyp box with a video brand, then well-formed boxes that hold a moov box.
//   - paired: an Apple Live Photo's HEIC/JPEG and MOV, both chosen in one import, matched by Apple's content
//     identifier, else by base name and capture time (at most 1 s apart).
//
// The files are untrusted: every read is bounded, and anything that doesn't check out is "no motion photo".

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	motionTailWindow = 64 << 20 // how far from the end a video is looked for (motion parts are a few MB)
	motionEndSlack   = 64 << 10 // a video found by searching must end this close to the end of the file
	walkMaxBoxes     = 100_000  // boxes one walk of a video's top-level chain reads at most
	// the search of the tail for a video whose offset the markers got wrong looks at this many ftyp candidates and
	// reads this many boxes in all: a crafted tail of many tiny ftyp boxes would otherwise cost a walk per candidate
	searchMaxCands   = 64
	searchMaxBoxes   = 200_000
	livePhotoMaxSecs = 15   // a longer video is never a Live Photo's MOV
	livePhotoMaxGap  = 1000 // ms between the capture dates of a pair matched by name
	appleContentKey  = "com.apple.quicktime.content.identifier"
)

// heifBrands are ftyp brands of still images (HEIF, AVIF): such a box chain is a picture, not a video.
var heifBrands = map[string]bool{
	"heic": true, "heix": true, "heim": true, "heis": true, "hevc": true, "hevx": true, "hevm": true, "hevs": true,
	"mif1": true, "mif2": true, "msf1": true, "avif": true, "avis": true, "avci": true, "jpeg": true,
}

func printable4(b []byte) bool {
	if len(b) != 4 {
		return false
	}
	for _, c := range b {
		if c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}

// walkVideo checks that an MP4/QuickTime file starts at start: an ftyp box with a non-HEIF brand first, then a chain of
// well-formed boxes (32-bit sizes, 1 for a 64-bit size, printable types) that holds a moov box. The video ends where
// the chain stops (so a trailer after it, such as Samsung's SEFT block, is not part of it).
func walkVideo(r io.ReaderAt, start, size int64) (end int64, ok bool) {
	budget := walkMaxBoxes
	return walkVideoBudget(r, start, size, &budget)
}

// walkVideoBudget is walkVideo that takes each box it reads from *budget and stops when it is used up, so that
// several walks over one untrusted file share one bound on their total work.
func walkVideoBudget(r io.ReaderAt, start, size int64, budget *int) (end int64, ok bool) {
	if start < 0 || start >= size {
		return 0, false
	}
	h := make([]byte, 16)
	pos, first, moov := start, true, false
	for ; pos+8 <= size; *budget-- {
		if *budget <= 0 {
			return 0, false
		}
		if _, err := r.ReadAt(h[:8], pos); err != nil {
			break
		}
		typ := h[4:8]
		if !printable4(typ) {
			break
		}
		sz, hdr := uint64(binary.BigEndian.Uint32(h)), uint64(8)
		switch sz {
		case 1:
			if pos+16 > size {
				return finishWalk(pos, first, moov)
			}
			if _, err := r.ReadAt(h[8:16], pos+8); err != nil {
				return finishWalk(pos, first, moov)
			}
			sz, hdr = binary.BigEndian.Uint64(h[8:]), 16
		case 0:
			sz = uint64(size - pos) // the last box runs to the end of the file
		}
		if sz < hdr || sz > uint64(size-pos) {
			break
		}
		if first {
			if string(typ) != "ftyp" || sz < hdr+8 {
				return 0, false
			}
			brand := make([]byte, 4)
			if _, err := r.ReadAt(brand, pos+int64(hdr)); err != nil || !printable4(brand) || heifBrands[string(brand)] {
				return 0, false
			}
			first = false
		}
		if string(typ) == "moov" {
			moov = true
		}
		pos += int64(sz)
	}
	return finishWalk(pos, first, moov)
}

func finishWalk(pos int64, first, moov bool) (int64, bool) {
	if first || !moov {
		return 0, false
	}
	return pos, true
}

var (
	xmpContainerItem = regexp.MustCompile(`(?s)<Container:Item\b[^>]*?/>|<Container:Item\b[^>]*>.*?</Container:Item>`)
	xmpCache         = map[string][2]*regexp.Regexp{}
)

// xmpValue reads a property of an XMP packet in either of its forms, NAME="v" or <NAME>v</NAME>. name is a regular
// expression (a prefix and a property name).
func xmpValue(x, name string) (string, bool) {
	res, ok := xmpCache[name]
	if !ok {
		res = [2]*regexp.Regexp{
			regexp.MustCompile(`(?:^|[\s<"'])` + name + `\s*=\s*["']([^"']*)["']`),
			regexp.MustCompile(`<` + name + `>\s*([^<]*?)\s*</` + name + `>`),
		}
	}
	for _, re := range res {
		if m := re.FindStringSubmatch(x); m != nil {
			return strings.TrimSpace(m[1]), true
		}
	}
	return "", false
}

func init() {
	// built once, so xmpValue needs no lock when several files are read at the same time
	for _, n := range []string{`GCamera:MicroVideo`, `GCamera:MicroVideoOffset`, `G?Camera:MotionPhoto`, `Item:Semantic`, `Item:Length`} {
		xmpCache[n] = [2]*regexp.Regexp{
			regexp.MustCompile(`(?:^|[\s<"'])` + n + `\s*=\s*["']([^"']*)["']`),
			regexp.MustCompile(`<` + n + `>\s*([^<]*?)\s*</` + n + `>`),
		}
	}
}

// containerVideoLength is the distance from the end of the file to the start of the video that a Container:Directory
// describes: the length of the MotionPhoto item plus the lengths of the items listed after it.
func containerVideoLength(x string) (int64, bool) {
	items := xmpContainerItem.FindAllString(x, 64)
	at := -1
	lengths := make([]int64, len(items))
	for i, it := range items {
		if s, ok := xmpValue(it, `Item:Length`); ok {
			n, err := strconv.ParseInt(s, 10, 64)
			if err != nil || n < 0 {
				return 0, false
			}
			lengths[i] = n
		}
		if s, _ := xmpValue(it, `Item:Semantic`); s == "MotionPhoto" && at < 0 {
			at = i
		}
	}
	if at < 0 || lengths[at] == 0 {
		return 0, false
	}
	var total int64
	for _, n := range lengths[at:] {
		if total += n; total < 0 || total > math.MaxInt64/2 {
			return 0, false
		}
	}
	return total, true
}

const xmpNS = "http://ns.adobe.com/xap/1.0/\x00"

// readXMP returns the XMP packet of a JPEG (its APP1 segment) or HEIC (its rdf+xml item), "" if there is none.
func readXMP(r io.ReaderAt, size int64, jpegFile bool) string {
	if jpegFile {
		pos := int64(2)
		h := make([]byte, 4)
		for n := 0; pos+4 <= min(size, exifReadLimit) && n < 1000; n++ {
			if _, err := r.ReadAt(h, pos); err != nil || h[0] != 0xFF {
				return ""
			}
			m := h[1]
			if m == 0xFF {
				pos++
				continue
			}
			if m == 0xD8 || m == 0x01 || (m >= 0xD0 && m <= 0xD7) {
				pos += 2
				continue
			}
			if m == 0xDA || m == 0xD9 {
				return ""
			}
			l := int64(binary.BigEndian.Uint16(h[2:]))
			if l < 2 {
				return ""
			}
			if m == 0xE1 && l > int64(2+len(xmpNS)) {
				b := make([]byte, l-2)
				if _, err := r.ReadAt(b, pos+4); err == nil && bytes.HasPrefix(b, []byte(xmpNS)) {
					return string(b[len(xmpNS):])
				}
			}
			pos += 2 + l
		}
		return ""
	}
	if off, ok := heifXMPOffset(r, size); ok {
		if x := xmpAt(r, off, size); x != "" {
			return x
		}
	}
	// a writer that keeps it elsewhere near the start
	head := make([]byte, min(size, 256<<10))
	n, _ := r.ReadAt(head, 0)
	if i := bytes.Index(head[:n], []byte("<x:xmpmeta")); i >= 0 {
		return xmpAt(bytes.NewReader(head[:n]), int64(i), int64(n))
	}
	return ""
}

// xmpAt reads an XMP packet that starts at off, up to its closing tag (at most 256 KiB).
func xmpAt(r io.ReaderAt, off, size int64) string {
	b := make([]byte, min(size-off, 256<<10))
	n, _ := r.ReadAt(b, off)
	b = b[:n]
	end := bytes.Index(b, []byte("</x:xmpmeta>"))
	if end < 0 {
		return ""
	}
	return string(b[:end+len("</x:xmpmeta>")])
}

// heifXMPOffset follows meta → iinf (a "mime" item of type application/rdf+xml) → iloc.
func heifXMPOffset(r io.ReaderAt, size int64) (int64, bool) {
	meta, ok := find(boxes(r, 0, size), "meta")
	if !ok || meta.end-meta.start < 4 {
		return 0, false
	}
	inner := boxes(r, meta.start+4, meta.end)
	iinf, ok1 := find(inner, "iinf")
	iloc, ok2 := find(inner, "iloc")
	if !ok1 || !ok2 {
		return 0, false
	}
	ib, err := readAll(r, iinf, 1<<20)
	if err != nil || len(ib) < 6 {
		return 0, false
	}
	p := 6
	if ib[0] != 0 {
		p = 8
	}
	if len(ib) < p {
		return 0, false
	}
	var id uint32
	for _, e := range boxesInBytes(ib[p:]) {
		if e.typ != "infe" || len(e.data) < 12 || e.data[0] < 2 {
			continue
		}
		q := 4
		var this uint32
		if e.data[0] == 2 {
			this = uint32(binary.BigEndian.Uint16(e.data[q:]))
			q += 2
		} else {
			this = binary.BigEndian.Uint32(e.data[q:])
			q += 4
		}
		q += 2
		if q+4 > len(e.data) || string(e.data[q:q+4]) != "mime" {
			continue
		}
		rest := e.data[q+4:]
		parts := bytes.SplitN(rest, []byte{0}, 3) // item name, content type, ...
		if len(parts) >= 2 && string(parts[1]) == "application/rdf+xml" {
			id = this
			break
		}
	}
	if id == 0 {
		return 0, false
	}
	lb, err := readAll(r, iloc, 1<<20)
	if err != nil {
		return 0, false
	}
	off, err := ilocFind(lb, id)
	if err != nil || off <= 0 || off >= size {
		return 0, false
	}
	return off, true
}

// findEmbeddedVideo finds the MP4 inside a JPEG or HEIC motion photo: the bytes [start, end) of the file.
func findEmbeddedVideo(r io.ReaderAt, size int64) (start, end int64, ok bool) {
	if size < 64 {
		return 0, 0, false
	}
	head := make([]byte, 12)
	if _, err := r.ReadAt(head, 0); err != nil {
		return 0, 0, false
	}
	isJPEG := head[0] == 0xFF && head[1] == 0xD8
	isHEIF := string(head[4:8]) == "ftyp" && heifBrands[string(head[8:12])]
	if !isJPEG && !isHEIF {
		return 0, 0, false
	}
	var cands []int64
	markers := false
	if x := readXMP(r, size, isJPEG); x != "" {
		if s, ok := xmpValue(x, `GCamera:MicroVideoOffset`); ok {
			markers = true
			if n, err := strconv.ParseInt(s, 10, 64); err == nil && n > 0 && n < size {
				cands = append(cands, size-n)
			}
		} else if s, _ := xmpValue(x, `GCamera:MicroVideo`); s == "1" {
			markers = true
		}
		if s, _ := xmpValue(x, `G?Camera:MotionPhoto`); s == "1" {
			markers = true
		}
		if n, ok := containerVideoLength(x); ok {
			markers = true
			if n < size {
				cands = append(cands, size-n)
			}
		}
	}
	// Samsung: SEFT at the very end, the video right after the marker
	var tail []byte
	tailFrom := max(0, size-motionTailWindow)
	readTail := func() []byte {
		if tail == nil {
			tail = make([]byte, size-tailFrom)
			n, _ := r.ReadAt(tail, tailFrom)
			tail = tail[:n]
		}
		return tail
	}
	end4 := make([]byte, 4)
	if _, err := r.ReadAt(end4, size-4); err == nil && string(end4) == "SEFT" {
		if i := bytes.LastIndex(readTail(), []byte("MotionPhoto_Data")); i >= 0 {
			markers = true
			cands = append(cands, tailFrom+int64(i)+int64(len("MotionPhoto_Data")))
		}
	}
	for _, c := range cands {
		if e, ok := walkVideo(r, c, size); ok && c > 0 {
			return c, e, true
		}
	}
	if !markers {
		return 0, 0, false
	}
	// the markers' offset is off: the earliest video in the tail that ends (nearly) at the end of the file
	t := readTail()
	best := int64(-1)
	budget, n := searchMaxBoxes, 0
	for i := bytes.LastIndex(t, []byte("ftyp")); i >= 4 && n < searchMaxCands && budget > 0; i = bytes.LastIndex(t[:i], []byte("ftyp")) {
		c := tailFrom + int64(i) - 4
		if c <= 0 {
			break
		}
		n++
		if e, ok := walkVideoBudget(r, c, size, &budget); ok && e >= size-motionEndSlack {
			best, end = c, e
		}
	}
	if best > 0 {
		return best, end, true
	}
	return 0, 0, false
}

// ---- Apple content identifier ----

// appleContentID reads tag 0x0011 of an Apple MakerNote: "Apple iOS\0", a version, "MM", then a big-endian IFD at
// offset 14 whose offsets count from the start of the MakerNote.
func appleContentID(mn []byte) string {
	if len(mn) < 16 || string(mn[:10]) != "Apple iOS\x00" || mn[10] != 0 || string(mn[12:14]) != "MM" {
		return ""
	}
	n := int(binary.BigEndian.Uint16(mn[14:]))
	p := 16
	for i := 0; i < n && i < 1000 && p+12 <= len(mn); i, p = i+1, p+12 {
		tag, typ, count := binary.BigEndian.Uint16(mn[p:]), binary.BigEndian.Uint16(mn[p+2:]), int(binary.BigEndian.Uint32(mn[p+4:]))
		if tag != 0x0011 {
			continue
		}
		if typ != 2 || count <= 0 || count > 256 {
			return ""
		}
		var v []byte
		if count <= 4 {
			v = mn[p+8 : p+8+count]
		} else {
			off := int(binary.BigEndian.Uint32(mn[p+8:]))
			if off < 0 || off > len(mn)-count {
				return ""
			}
			v = mn[off : off+count]
		}
		return cleanID(v)
	}
	return ""
}

// cleanID keeps an identifier only if it is printable ASCII (a UUID in practice).
func cleanID(v []byte) string {
	if i := bytes.IndexByte(v, 0); i >= 0 {
		v = v[:i]
	}
	v = bytes.TrimSpace(v)
	if len(v) == 0 || len(v) > 128 {
		return ""
	}
	for _, c := range v {
		if c < 0x21 || c > 0x7e {
			return ""
		}
	}
	return string(v)
}

// videoContentID reads com.apple.quicktime.content.identifier from the movie's keys + ilst metadata.
func videoContentID(r io.ReaderAt, moov []box) string {
	metas := []box{}
	if m, ok := find(moov, "meta"); ok {
		metas = append(metas, m)
	}
	if udta, ok := find(moov, "udta"); ok {
		if m, ok := find(boxes(r, udta.start, udta.end), "meta"); ok {
			metas = append(metas, m)
		}
	}
	for _, m := range metas {
		if v, ok := metaText(r, m, appleContentKey); ok {
			if id := cleanID(v); id != "" {
				return id
			}
		}
	}
	return ""
}

// ---- pairing Live Photos ----

// pairCand is what pairing needs to know about one photo or video of the import.
type pairCand struct {
	f     *localFile
	cid   string  // Apple content identifier, "" if none
	ts    int64   // capture time from the file itself (ms)
	hasTS bool    // the file holds a capture time
	dur   float64 // seconds, videos only
}

func baseKey(f *localFile) string {
	return strings.ToLower(filepath.Join(filepath.Dir(f.Path), strings.TrimSuffix(f.Name, filepath.Ext(f.Name))))
}

// pairLivePhotos matches photos and videos one to one: the same content identifier, else the same base name in the
// same folder (case ignored), no identifiers that differ, both capture times known and at most 1 s apart. A video
// longer than 15 s never pairs. It returns photo → video.
func pairLivePhotos(photos, videos []pairCand) map[*localFile]*localFile {
	out := map[*localFile]*localFile{}
	used := map[*localFile]bool{}
	ok := func(v pairCand) bool { return !used[v.f] && v.dur <= livePhotoMaxSecs }
	byID := map[string][]int{}
	for i, v := range videos {
		if v.cid != "" {
			byID[v.cid] = append(byID[v.cid], i)
		}
	}
	for _, p := range photos {
		if p.cid == "" {
			continue
		}
		for _, i := range byID[p.cid] {
			if ok(videos[i]) {
				out[p.f], used[videos[i].f] = videos[i].f, true
				break
			}
		}
	}
	byName := map[string][]int{}
	for i, v := range videos {
		byName[baseKey(v.f)] = append(byName[baseKey(v.f)], i)
	}
	for _, p := range photos {
		if out[p.f] != nil || !p.hasTS {
			continue
		}
		best, gap := -1, int64(livePhotoMaxGap+1)
		for _, i := range byName[baseKey(p.f)] {
			v := videos[i]
			if !ok(v) || !v.hasTS || (p.cid != "" && v.cid != "" && p.cid != v.cid) {
				continue
			}
			d := p.ts - v.ts
			if d < 0 {
				d = -d
			}
			if d < gap {
				best, gap = i, d
			}
		}
		if best >= 0 {
			out[p.f], used[videos[best].f] = videos[best].f, true
		}
	}
	return out
}

func isLivePhotoStill(f *localFile) bool {
	return f.Mime == "image/heic" || f.Mime == "image/heif" || f.Mime == "image/jpeg"
}

func isLivePhotoMovie(f *localFile) bool { return f.Mime == "video/quicktime" }

// pairInfo reads what pairing needs from a file's header.
func pairInfo(f *localFile) pairCand {
	c := pairCand{f: f}
	h, err := os.Open(f.Path)
	if err != nil {
		return c
	}
	defer h.Close()
	if f.Kind == "image" {
		if x, err := safeExif(h, f.Size); err == nil {
			c.cid = x.ContentID
			if t, _, ok := x.captureTime(time.Local); ok {
				c.ts, c.hasTS = t.UnixMilli(), true
			}
		}
	} else if v, err := safeVideo(h, f.Size); err == nil {
		c.cid, c.dur = v.ContentID, v.Duration
		if !v.Created.IsZero() {
			c.ts, c.hasTS = v.Created.UnixMilli(), true
		}
	}
	return c
}

// unit is one job of an import: a file, with the MOV of its Live Photo when it has one.
type unit struct {
	f, mov *localFile
}

// planUnits pairs the Live Photos among the files; a paired MOV goes with its photo, not on its own.
func planUnits(files []*localFile) (units []unit, pairs int) {
	var photos, videos []pairCand
	for _, f := range files {
		switch {
		case isLivePhotoStill(f):
			photos = append(photos, pairInfo(f))
		case isLivePhotoMovie(f):
			videos = append(videos, pairInfo(f))
		}
	}
	match := pairLivePhotos(photos, videos)
	paired := map[*localFile]bool{}
	for _, v := range match {
		paired[v] = true
	}
	for _, f := range files {
		if paired[f] {
			continue
		}
		units = append(units, unit{f: f, mov: match[f]})
	}
	sort.SliceStable(units, func(i, j int) bool { return units[i].f.Rel < units[j].f.Rel })
	return units, len(match)
}
