package main

// `cipherfilm export`: signs in, reads the library (and the trash and the albums), downloads every original, verifies
// and decrypts it with the account's keys in exactly the web app's format, and writes it under the same layout as
// cipherfilm-decrypt. The server is not trusted with anything but availability: every id, size, name and byte it sends
// is checked before it is used, and only what authenticates under the account's keys is kept.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"cipherfilm-tools/internal/cfcrypto"
	"cipherfilm-tools/internal/layout"

	"golang.org/x/term"
)

const exportUsage = `cipherfilm export: download your library, verify and decrypt it, into a folder on this computer.

Usage:
  cipherfilm export --server https://photos.example.com --email you@example.org --out FOLDER [options]

Originals come back unchanged under FOLDER/Library/<year>/<year-month>/, your albums as folders of links under
FOLDER/Albums/, file dates set to the capture date. Run the same command again later: only what is new is downloaded,
and a download that was stopped continues. Nothing in FOLDER is ever deleted or overwritten.

Options:
  --server URL          your Cipherfilm address (https://...)
  --email ADDRESS       your account
  --out FOLDER          where to write (default ./cipherfilm-export)
  --password-file F     read the password from a file (default: ask)
  --include-trash       also export what is in the trash, under FOLDER/Trash/
  --skip-locked         leave out the items in the locked folder (default: they are exported with the rest)
  --no-albums           do not create the Albums folder
  --shared              also export the albums and libraries others share with you (read-only copies), under
                        FOLDER/Shared/<name>/, after checking each owner's signed list of members
  --parallel N          files downloaded at the same time (default 3, at most 8)
  --ca-file F           also trust this certificate authority (PEM), for a server with its own certificate
`

type exportOptions struct {
	server, email, pwFile, caFile, out string
	includeTrash, skipLocked, noAlbums bool
	shared                             bool
	parallel                           int
}

func mainExport(args []string) int {
	var o exportOptions
	fs := flag.NewFlagSet("cipherfilm export", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&o.server, "server", "", "")
	fs.StringVar(&o.email, "email", "", "")
	fs.StringVar(&o.pwFile, "password-file", "", "")
	fs.StringVar(&o.caFile, "ca-file", "", "")
	fs.StringVar(&o.out, "out", "cipherfilm-export", "")
	fs.BoolVar(&o.includeTrash, "include-trash", false, "")
	fs.BoolVar(&o.skipLocked, "skip-locked", false, "")
	fs.BoolVar(&o.noAlbums, "no-albums", false, "")
	fs.BoolVar(&o.shared, "shared", false, "")
	fs.IntVar(&o.parallel, "parallel", 3, "")
	err := fs.Parse(args)
	if errors.Is(err, flag.ErrHelp) {
		fmt.Print(exportUsage)
		return 0
	}
	if err != nil || fs.NArg() != 0 || o.server == "" || o.email == "" || o.out == "" {
		fmt.Fprint(os.Stderr, exportUsage)
		return 2
	}
	if o.parallel < 1 || o.parallel > 8 {
		fmt.Fprintln(os.Stderr, "error: --parallel must be 1-8")
		return 2
	}
	ctx, stop := interruptible()
	defer stop()
	code, err := runExport(ctx, o, os.Stderr)
	if err != nil {
		fmt.Fprintln(os.Stderr, "\nerror:", clean(err.Error()))
	}
	return code
}

// Bounds on what the server may send: far above any real library, low enough that a hostile server can't make the
// tool run out of memory or loop for ever. The item lists are held whole: at most maxListBytes of them (one page of up to
// the client's answer limit is read on top), each entry cut to the lengths checkRecord allows before it is kept.
const (
	maxListItems   = 1_000_000
	maxListBytes   = 2 << 30
	maxListPages   = 100_000
	maxWrappedLen  = 512
	maxMetaEncLen  = 64 << 10
	maxAlbums      = 10_000
	maxAlbumLinks  = 1_000_000
	maxAlbumNameEn = 2048
)

type remoteItem struct {
	ID             string `json:"id"`
	Size           int64  `json:"size"`
	Count          int64  `json:"segment_count"`
	WrappedItemKey string `json:"wrapped_item_key"`
	MetaEnc        string `json:"meta_enc"`
	Created        int64  `json:"created_at"`
}

type itemList struct {
	Items []remoteItem `json:"items"`
	Next  string       `json:"next"`
}

// listAll reads every page of /api/items or /api/trash. A list that does not end, repeats a cursor or grows past any
// real library is refused. kept counts the bytes held, across the lists of one run.
func listAll(ctx context.Context, c *client, path string, kept *int64) ([]remoteItem, error) {
	var out []remoteItem
	seen := map[string]bool{}
	next := ""
	for page := 0; ; page++ {
		if page >= maxListPages {
			return nil, errors.New("the server's item list does not end")
		}
		p := path
		if next != "" {
			p += "?after=" + url.QueryEscape(next)
		}
		var l itemList
		if err := c.do(ctx, "GET", p, nil, &l); err != nil {
			return nil, err
		}
		for _, it := range l.Items {
			it = trimRecord(it)
			if *kept += int64(len(it.ID)+len(it.WrappedItemKey)+len(it.MetaEnc)) + recordOverhead; *kept > maxListBytes {
				return nil, errors.New("the server's item list is larger than any library's")
			}
			out = append(out, it)
		}
		if len(out) > maxListItems {
			return nil, errors.New("the server lists more items than any library holds")
		}
		if l.Next == "" {
			return out, nil
		}
		if seen[l.Next] || len(l.Items) == 0 || len(l.Next) > 128 {
			return nil, errors.New("the server's item list does not end")
		}
		seen[l.Next] = true
		next = l.Next
	}
}

// recordOverhead is what a kept entry costs besides its strings.
const recordOverhead = 128

// trimRecord empties the fields of a list entry that are longer than checkRecord allows, so a page's oversized entries
// are not kept: such an entry still fails checkRecord later, with the same message, and is reported as not exported.
func trimRecord(it remoteItem) remoteItem {
	if len(it.ID) > 32 {
		it.ID = "-"
	}
	if len(it.WrappedItemKey) > maxWrappedLen {
		it.WrappedItemKey = ""
	}
	if len(it.MetaEnc) > maxMetaEncLen {
		it.MetaEnc = ""
	}
	return it
}

// exportItem is a list entry whose key and metadata authenticated.
type exportItem struct {
	remoteItem
	trashed bool
	key     []byte
	name    string
	when    time.Time
	locked  bool
	sha     string // the original's SHA-256 from the metadata, "" if it has none
	sealed  bool   // its key is sealed to the account's public key, not wrapped under the master key
	rel     string // where it goes, relative to --out
	kind    string // image | video | other, as its metadata says

	motionID, motionFrom string      // a photo's motion: the video's id and "file" or "pair"
	motionOf             string      // a video's motion_of: its photo's id
	pairOf               *exportItem // a Live Photo's MOV: its (linked) photo, written next to it under its name

	// a photo of a share the account joined (exportshared.go); zero for the account's own
	share   string    // the share's id
	preview bool      // only its preview is given out (orig = 0): that is written, as a JPEG
	man     *manifest // where it is noted as done, under doneKey (nil: the export's own done.jsonl, under the id)
	doneKey string
}

// src is where the item's files are on the server.
func (e *exportItem) src() string {
	if e.share != "" {
		return "/api/shares/" + e.share + "/items/" + e.ID
	}
	return "/api/items/" + e.ID
}

// linkMotion finds the linked motion photos among the items (docs/MOTION.md): the photo's motion names the video, the
// video's motion_of names the photo, both are exported from the same list, the photo is an image and the video a
// video. A Live Photo's MOV ("pair") is marked to go next to its photo; the video taken out of a motion photo's own
// file ("file") is returned, to be left out (the photo's file holds it). Anything else is an ordinary item.
func linkMotion(items []*exportItem) (inside map[string]bool) {
	inside = map[string]bool{}
	byID := map[string]*exportItem{}
	for _, e := range items {
		byID[e.ID] = e
	}
	for _, p := range items {
		if p.motionID == "" || p.motionID == p.ID || p.kind != "image" {
			continue
		}
		v := byID[p.motionID]
		if v == nil || v.motionOf != p.ID || v.kind != "video" || v.trashed != p.trashed || v.pairOf != nil || inside[v.ID] {
			continue
		}
		switch p.motionFrom {
		case "pair":
			v.pairOf = p
		case "file":
			inside[v.ID] = true
		}
	}
	return inside
}

// pairName is where a Live Photo's MOV goes: next to its photo, under the photo's base name with its own extension.
func pairName(photoRel string, v *exportItem) string {
	name := layout.SafeName(v.name, v.ID)
	if v.sealed {
		name = layout.SealedName(name)
	}
	ext := filepath.Ext(name)
	if len(ext) > 16 {
		ext = ""
	}
	base := filepath.Base(photoRel)
	base = strings.TrimSuffix(base, filepath.Ext(base))
	return filepath.Join(filepath.Dir(photoRel), base+ext)
}

var sha256Re = regexp.MustCompile(`^[0-9a-f]{64}$`)

// checkRecord refuses list entries a real server never sends, before any of their fields is used.
func checkRecord(it remoteItem) error {
	switch {
	case !idRe.MatchString(it.ID):
		return errors.New("unexpected item id")
	case it.Size < 0 || it.Size > maxFileBytes:
		return errors.New("implausible size")
	case it.Count != cfcrypto.SegmentCount(it.Size):
		return errors.New("the number of parts does not match the size")
	case it.WrappedItemKey == "" || len(it.WrappedItemKey) > maxWrappedLen:
		return errors.New("missing key")
	case it.MetaEnc == "" || len(it.MetaEnc) > maxMetaEncLen:
		return errors.New("missing metadata")
	}
	return nil
}

// msTime accepts a date only as a number a time can hold (web/src/items.ts wellFormed does the same).
func msTime(v any) (time.Time, bool) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || math.Abs(f) > 8.64e15 {
		return time.Time{}, false
	}
	return time.UnixMilli(int64(f)), true
}

// openRecord opens an entry's item key (wrapped under the master key, or sealed to the account's key pair by the
// phone's background backup) and its metadata. The metadata's size must be the server's: the segments are bound to it.
func openRecord(keys *cfcrypto.KeyRing, it remoteItem, trashed bool) (*exportItem, error) {
	if err := checkRecord(it); err != nil {
		return nil, err
	}
	wk, err := cfcrypto.B64.DecodeString(it.WrappedItemKey)
	if err != nil {
		return nil, errors.New("missing key")
	}
	ik, err := keys.ItemKey(wk, it.ID)
	if err != nil {
		return nil, errors.New("its key could not be verified")
	}
	mb, err := cfcrypto.B64.DecodeString(it.MetaEnc)
	if err != nil {
		return nil, errors.New("missing metadata")
	}
	raw, err := cfcrypto.DecryptMeta(mb, ik, it.ID)
	if err != nil {
		return nil, errors.New("its metadata could not be verified")
	}
	var m struct {
		Name      any `json:"name"`
		Size      any `json:"size"`
		CaptureTS any `json:"capture_ts"`
		Locked    any `json:"locked"`
		SHA256    any `json:"sha256"`
		Mime      any `json:"mime"`
		Motion    any `json:"motion"`
		MotionOf  any `json:"motion_of"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, errors.New("its metadata is unreadable")
	}
	if s, ok := m.Size.(float64); !ok || s != float64(it.Size) {
		return nil, errors.New("the size in its metadata does not match the server's")
	}
	e := &exportItem{remoteItem: it, trashed: trashed, key: ik, sealed: cfcrypto.IsSealed(wk)}
	e.name, _ = m.Name.(string)
	// as cipherfilm-decrypt: the capture date, else (none, or not after 1970) the upload date
	var ok bool
	if e.when, ok = msTime(m.CaptureTS); !ok || e.when.UnixMilli() <= 0 {
		e.when = time.Unix(max(0, min(it.Created, 253402300799)), 0)
	}
	e.locked = m.Locked == true
	if s, _ := m.SHA256.(string); sha256Re.MatchString(s) {
		e.sha = s
	}
	mime, _ := m.Mime.(string)
	e.kind = layout.KindOf(mime, e.name)
	if mo, ok := m.Motion.(map[string]any); ok {
		id, _ := mo["id"].(string)
		from, _ := mo["from"].(string)
		if idRe.MatchString(id) && (from == "file" || from == "pair") {
			e.motionID, e.motionFrom = id, from
		}
	}
	if of, _ := m.MotionOf.(string); idRe.MatchString(of) {
		e.motionOf = of
	}
	return e, nil
}

// placeFor is where an item goes, as cipherfilm-decrypt puts it.
func placeFor(e *exportItem) string {
	base := "Library"
	if e.trashed {
		base = "Trash"
	}
	name := layout.SafeName(e.name, e.ID)
	if e.sealed { // possibly not made by the person's own devices
		name = layout.SealedName(name)
	}
	return filepath.Join(base, e.when.Format("2006"), e.when.Format("2006-01"), name)
}

type exporter struct {
	c          *client
	out, priv  string
	man        *manifest
	log        io.Writer
	tty        bool
	downloaded atomic.Int64 // plaintext bytes written in this run
	resumed    atomic.Int64 // items continued from an earlier, stopped run
}

func runExport(ctx context.Context, o exportOptions, w io.Writer) (int, error) {
	log := &lockedWriter{w: w}
	c, err := newClient(o.server, o.email, o.caFile, o.parallel+2)
	if err != nil {
		return 2, err
	}
	c.askCode = askCode
	if testClient != nil {
		testClient(c)
	}
	out, err := filepath.Abs(o.out)
	if err != nil {
		return 2, err
	}
	if err := os.MkdirAll(out, 0o700); err != nil {
		return 1, err
	}
	if fi, err := os.Stat(out); err != nil || !fi.IsDir() {
		return 2, fmt.Errorf("%s is not a folder", out)
	}
	priv := filepath.Join(out, privDirName)
	if err := mkdirUnder(out, privDirName); err != nil {
		return 1, err
	}
	os.Chmod(priv, 0o700)
	if err := mkdirUnder(priv, "partial"); err != nil {
		return 1, err
	}
	os.Chmod(filepath.Join(priv, "partial"), 0o700)
	unlock, err := lockFile(filepath.Join(priv, "lock"))
	if err != nil {
		return 1, err
	}
	defer unlock()

	pw, err := readPassword(o.pwFile, false)
	if err != nil {
		return 1, err
	}
	fmt.Fprintln(log, "Signing in…")
	master, userID, err := c.login(ctx, pw)
	pw = ""
	defer signOut(c, log)
	if err != nil {
		return 1, err
	}
	defer clear(master)
	if err := claimFolder(priv, c.base.String(), userID); err != nil {
		return 1, err
	}
	man, err := openManifest(out, priv)
	if err != nil {
		return 1, fmt.Errorf("the export's notes in %s: %w", priv, err)
	}
	defer man.close()
	keys := cfcrypto.NewKeyRing(master, c.wrappedPrivkey, c.email)

	fmt.Fprintln(log, "Reading your library…")
	var listed int64
	lib, err := listAll(ctx, c, "/api/items", &listed)
	if err != nil {
		return 1, err
	}
	var trash []remoteItem
	if o.includeTrash {
		if trash, err = listAll(ctx, c, "/api/trash", &listed); err != nil {
			return 1, err
		}
	}

	var failures []string
	failedItems := 0
	fail := func(id, why string) { failures = append(failures, id+": "+why) }
	failItem := func(id, why string) { fail(id, why); failedItems++ }
	var items []*exportItem
	seen := map[string]bool{}
	lockedSkipped, lockedIn := 0, 0
	for n, list := range [][]remoteItem{lib, trash} {
		for _, it := range list {
			if seen[it.ID] { // an item listed twice (or in the library and the trash): the first one counts
				continue
			}
			e, err := openRecord(keys, it, n == 1)
			if err != nil {
				id := it.ID
				if !idRe.MatchString(id) {
					id = "(an entry with an unexpected id)"
				}
				failItem(id, err.Error())
				continue
			}
			seen[it.ID] = true
			if e.locked {
				if o.skipLocked {
					lockedSkipped++
					continue
				}
				lockedIn++
			}
			items = append(items, e)
		}
	}
	defer func() {
		for _, e := range items {
			clear(e.key)
		}
	}()
	// the order cipherfilm-decrypt uses, so the same item gets the plain name in both
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Created != items[j].Created {
			return items[i].Created < items[j].Created
		}
		return items[i].ID < items[j].ID
	})

	// the video taken out of a motion photo is not written: the photo's own file holds it
	inside := linkMotion(items)
	if len(inside) > 0 {
		kept := items[:0]
		for _, e := range items {
			if inside[e.ID] {
				clear(e.key)
				continue
			}
			kept = append(kept, e)
		}
		items = kept
	}

	x := &exporter{c: c, out: out, priv: priv, man: man, log: log}
	x.tty = w == io.Writer(os.Stderr) && term.IsTerminal(int(os.Stderr.Fd()))

	// what is there already, and where the new ones go
	pathFailures := 0 // items counted in failedItems that are also in items
	used := map[string]bool{}
	for _, e := range man.entries {
		used[layout.NameKey(e.Path)] = true
	}
	done := map[string]string{} // item id → its file, relative to out (from this run or an earlier one)
	var todo []*exportItem
	var need int64
	// photos and everything else first, then the MOVs of Live Photos, named after their photos
	ordered := make([]*exportItem, 0, len(items))
	for _, e := range items {
		if e.pairOf == nil {
			ordered = append(ordered, e)
		}
	}
	for _, e := range items {
		if e.pairOf != nil {
			ordered = append(ordered, e)
		}
	}
	for _, e := range ordered {
		if d, ok := man.get(e.ID); ok {
			if fi, err := os.Lstat(filepath.Join(out, d.Path)); err == nil && fi.Mode().IsRegular() && fi.Size() == e.Size {
				done[e.ID] = d.Path
				continue
			}
			// deleted here: written again, at the same place (for a sealed item only if that place passes layout.SealedName)
			if !exists(filepath.Join(out, d.Path)) && d.Size == e.Size && (!e.sealed || layout.MediaExt[strings.ToLower(filepath.Ext(d.Path))]) {
				e.rel = d.Path
			}
		}
		if e.rel == "" {
			want := placeFor(e)
			if p := e.pairOf; p != nil {
				if r, ok := done[p.ID]; ok {
					want = pairName(r, e)
				} else if p.rel != "" {
					want = pairName(p.rel, e)
				}
			}
			e.rel = layout.FreeName(want, e.ID, used, func(r string) bool { return exists(filepath.Join(out, r)) })
		}
		if !within(out, filepath.Join(out, e.rel)) {
			failItem(e.ID, "unexpected output path")
			pathFailures++
			e.rel = ""
			continue
		}
		todo = append(todo, e)
		need += e.Size
	}
	already := len(done)
	fmt.Fprintf(log, "%d items in your library%s; %d already in the folder, %d to download (%s).\n", len(items),
		map[bool]string{true: " and trash", false: ""}[o.includeTrash], already, len(todo), human(float64(need)))

	// downloads, a few at a time
	fatal, interrupted := x.downloadAll(ctx, todo, o.parallel, need, func(e *exportItem) { done[e.ID] = e.rel },
		func(e *exportItem, err error) {
			failItem(e.ID, fmt.Sprintf("%s: %v", e.rel, err))
			pathFailures++
		})

	albums := 0
	if !o.noAlbums && !interrupted && fatal == nil {
		albums = x.writeAlbums(ctx, master, done, fail)
	}
	var sh *sharedResult
	if o.shared && !interrupted && fatal == nil {
		sh = x.exportShared(ctx, o.parallel, master, userID, seen, &listed, fail)
		fatal, interrupted = sh.fatal, sh.interrupted
	}

	written := len(done) - already
	fmt.Fprintf(log, "Exported %d new, %d already in the folder, %d failed (of %d).", written, already, failedItems, len(items)+failedItems-pathFailures)
	if x.resumed.Load() > 0 {
		fmt.Fprintf(log, " %d continued where an earlier run stopped.", x.resumed.Load())
	}
	fmt.Fprintln(log)
	if lockedIn > 0 {
		fmt.Fprintf(log, "%d of them are in your locked folder (--skip-locked leaves those out).\n", lockedIn)
	}
	if len(inside) > 0 {
		fmt.Fprintf(log, "Left out %d motion photo videos: each is inside its photo's file.\n", len(inside))
	}
	if lockedSkipped > 0 {
		fmt.Fprintf(log, "Left out %d items in your locked folder (--skip-locked).\n", lockedSkipped)
	}
	if albums > 0 {
		fmt.Fprintf(log, "%d albums in %s.\n", albums, filepath.Join(out, "Albums"))
	}
	if sh != nil {
		sh.summary(log, out)
	}
	if len(failures) > 0 {
		fmt.Fprintln(log, "Not exported:")
		for _, f := range failures {
			fmt.Fprintln(log, "  -", clean(f))
		}
	}
	switch {
	case fatal != nil:
		return 1, fmt.Errorf("%v\nWhat was exported so far is kept; run the same command again to continue", fatal)
	case interrupted:
		fmt.Fprintln(log, "Stopped. Run the same command again to continue where it stopped.")
		return 130, nil
	case failedItems > 0 || (sh != nil && sh.failedItems > 0):
		fmt.Fprintln(log, "Run the same command again to retry these. Where it says \"could not be verified\" or \"failed verification\",\n"+
			"the server sent data that does not authenticate under your keys (altered or damaged); such data is never written.")
		return 1, nil
	case len(failures) > 0:
		return 1, nil
	}
	fmt.Fprintf(log, "All done: %s\n", out)
	return 0, nil
}

var errChecksum = errors.New("the file does not match the checksum in its metadata")

// exportOne downloads, verifies and decrypts one item into a private partial file and moves it into place only when
// every part authenticated. A partial file from a stopped run is continued at its first incomplete part.
func (x *exporter) exportOne(ctx context.Context, e *exportItem) error {
	if e.preview {
		return x.exportPreview(ctx, e)
	}
	part := filepath.Join(x.priv, "partial", e.ID)
	if e.share != "" { // apart from the account's own copy of the same item, if it has one
		part = filepath.Join(x.priv, "partial", e.share+"-"+e.ID)
	}
	f, fi, err := openPartial(part)
	if err != nil {
		return err
	}
	closed := false
	defer func() {
		if !closed {
			f.Close()
		}
	}()
	// whole parts an earlier run wrote and synced (counted in <id>.n) are kept: they were verified before they were
	// written, under the key the count names (a part made under another key for the same id is never kept). The
	// last part is always fetched again.
	tag := partialTag(e)
	k := min(readCount(part+".n", tag), fi.Size()/cfcrypto.SegPlain, e.Count-1)
	if fi.Size() > e.Size || k < 0 {
		k = 0
	}
	if err := f.Truncate(k * cfcrypto.SegPlain); err != nil {
		return err
	}
	h := sha256.New()
	if k > 0 {
		if _, err := io.Copy(h, io.NewSectionReader(f, 0, k*cfcrypto.SegPlain)); err != nil {
			return err
		}
		x.resumed.Add(1)
		x.downloaded.Add(k * cfcrypto.SegPlain)
	}
	if _, err := f.Seek(k*cfcrypto.SegPlain, io.SeekStart); err != nil {
		return err
	}
	for i := k; i < e.Count; i++ {
		b := &capped{max: cfcrypto.CipherLen(cfcrypto.SegmentPlainLen(e.Size, i))}
		if err := x.c.do(ctx, "GET", fmt.Sprintf("%s/segments/%d", e.src(), i), nil, b); err != nil {
			return fmt.Errorf("part %d: %w", i+1, err)
		}
		plain, err := cfcrypto.DecryptSegment(e.key, e.ID, i, e.Count, e.Size, b.b)
		if err != nil {
			return fmt.Errorf("part %d failed verification", i+1)
		}
		h.Write(plain)
		if _, err := f.Write(plain); err != nil {
			return err
		}
		x.downloaded.Add(int64(len(plain)))
		if e.Count > 1 && i < e.Count-1 {
			if err := f.Sync(); err != nil {
				return err
			}
			writeCount(part+".n", i+1, tag)
		}
	}
	if err := f.Sync(); err != nil {
		return err
	}
	closed = true
	if err := f.Close(); err != nil {
		return err
	}
	if e.sha != "" && hex.EncodeToString(h.Sum(nil)) != e.sha {
		os.Remove(part)
		os.Remove(part + ".n")
		return errChecksum
	}
	if err := x.place(e, part, e.Size); err != nil {
		return err
	}
	os.Remove(part + ".n")
	return nil
}

// place moves a finished, verified partial file to its place (never over a file that is there), sets its date and
// notes it as done.
func (x *exporter) place(e *exportItem, part string, size int64) error {
	dst := filepath.Join(x.out, e.rel)
	if !within(x.out, dst) {
		return errors.New("unexpected output path")
	}
	if err := mkdirUnder(x.out, filepath.Dir(e.rel)); err != nil {
		return err
	}
	// a hard link never replaces a file that is there; file systems without links (FAT, exFAT) get a rename after a check
	if err := os.Link(part, dst); err == nil {
		os.Remove(part)
	} else if exists(dst) {
		return fmt.Errorf("%s appeared meanwhile; left as it is", e.rel)
	} else if err := os.Rename(part, dst); err != nil {
		return err
	}
	os.Chtimes(dst, e.when, e.when)
	m, key := x.man, e.ID
	if e.man != nil {
		m, key = e.man, e.doneKey
	}
	if err := m.put(doneEntry{ID: key, Path: e.rel, Size: size, Preview: e.preview}); err != nil {
		return fmt.Errorf("could not note it as done: %w", err)
	}
	return nil
}

// downloadAll runs exportOne over todo, parallel at a time, with the progress line; ok and bad run one at a time. It
// stops at a sign-in that failed (fatal) or when ctx ends (interrupted).
func (x *exporter) downloadAll(ctx context.Context, todo []*exportItem, parallel int, need int64, ok func(*exportItem),
	bad func(*exportItem, error)) (fatal error, interrupted bool) {
	stopProgress := make(chan struct{})
	var pwg sync.WaitGroup
	pwg.Add(1)
	var finished atomic.Int64
	go func() { defer pwg.Done(); x.progress(stopProgress, &finished, int64(len(todo)), need) }()
	jobs := make(chan *exportItem)
	var mu sync.Mutex
	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	for k := 0; k < parallel; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for e := range jobs {
				err := x.exportOne(ctx, e)
				finished.Add(1)
				if ctx.Err() != nil {
					return
				}
				mu.Lock()
				switch {
				case err == nil:
					ok(e)
				case errors.Is(err, errSignIn):
					if fatal == nil {
						fatal = err
					}
					cancel()
				default:
					bad(e, err)
					x.note("failed: %s: %v", e.rel, err)
				}
				mu.Unlock()
			}
		}()
	}
feed:
	for _, e := range todo {
		select {
		case jobs <- e:
		case <-ctx.Done():
			break feed
		}
	}
	close(jobs)
	wg.Wait()
	close(stopProgress)
	pwg.Wait()
	if x.tty {
		fmt.Fprint(x.log, "\r\033[K")
	}
	return fatal, ctx.Err() != nil && fatal == nil
}

// partialTag names the item key, id and size a partial file's parts were decrypted and checked under.
func partialTag(e *exportItem) string {
	h := sha256.New()
	h.Write([]byte("cipherfilm export partial\x00"))
	h.Write(e.key)
	fmt.Fprintf(h, "\x00%s\x00%d", e.ID, e.Size)
	return hex.EncodeToString(h.Sum(nil)[:16])
}

// readCount reads the number of parts a partial file holds for certain (0 when unknown, or when they were written
// under another key than the one tag names).
func readCount(p, tag string) int64 {
	f, err := os.OpenFile(p, os.O_RDONLY|noFollow, 0)
	if err != nil {
		return 0
	}
	defer f.Close()
	b, _ := io.ReadAll(io.LimitReader(f, 128))
	var n int64
	var t string
	if _, err := fmt.Sscan(string(b), &n, &t); err != nil || n < 0 || t != tag {
		return 0
	}
	return n
}

func writeCount(p string, n int64, tag string) {
	tmp := p + ".tmp"
	os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	fmt.Fprintf(f, "%d %s\n", n, tag)
	f.Sync()
	f.Close()
	os.Rename(tmp, p)
}

type albumRecord struct {
	ID      string   `json:"id"`
	NameEnc string   `json:"name_enc"`
	ItemIDs []string `json:"item_ids"`
}

// writeAlbums makes Albums/<name>/ with a link to every exported item of the album (a symbolic link, else a hard link
// where symbolic ones aren't allowed, as on Windows without developer mode). Existing links are kept; nothing is
// replaced or removed. It returns how many album folders there are.
func (x *exporter) writeAlbums(ctx context.Context, master []byte, done map[string]string, fail func(id, why string)) int {
	var a struct {
		Albums []albumRecord `json:"albums"`
	}
	if err := x.c.do(ctx, "GET", "/api/albums", nil, &a); err != nil {
		fail("albums", err.Error())
		return 0
	}
	if len(a.Albums) > maxAlbums {
		fail("albums", "the server lists more albums than an account can have")
		return 0
	}
	sort.Slice(a.Albums, func(i, j int) bool { return a.Albums[i].ID < a.Albums[j].ID })
	usedDirs := map[string]bool{}
	links, count := 0, 0
	for _, al := range a.Albums {
		if !idRe.MatchString(al.ID) {
			fail("album", "unexpected album id")
			continue
		}
		if usedDirs["id:"+al.ID] {
			continue
		}
		usedDirs["id:"+al.ID] = true
		blob, err := cfcrypto.B64.DecodeString(al.NameEnc)
		if err != nil || len(al.NameEnc) > maxAlbumNameEn {
			fail("album "+al.ID, "its name could not be verified")
			continue
		}
		name, err := cfcrypto.DecryptAlbumName(blob, master, al.ID)
		if err != nil {
			fail("album "+al.ID, "its name could not be verified")
			continue
		}
		dir := layout.FreeName(filepath.Join("Albums", layout.SafeName(name, al.ID)), al.ID, usedDirs, nil)
		if !within(x.out, filepath.Join(x.out, dir)) {
			fail("album "+al.ID, "unexpected folder name")
			continue
		}
		if err := mkdirUnder(x.out, dir); err != nil {
			fail("album "+al.ID, err.Error())
			continue
		}
		count++
		usedHere := map[string]bool{}
		for _, id := range al.ItemIDs {
			if links++; links > maxAlbumLinks {
				fail("albums", "the server lists more album entries than an account can have")
				return count
			}
			path, ok := done[id] // only items exported (and so verified), so an id never reaches a path unchecked
			if !ok || usedHere["id:"+id] {
				continue
			}
			usedHere["id:"+id] = true
			file := filepath.Join(x.out, path)
			target, err := filepath.Rel(filepath.Join(x.out, dir), file)
			if err != nil {
				continue
			}
			isOurs := func(p string) bool {
				if t, err := os.Readlink(p); err == nil {
					return t == target
				}
				a, err1 := os.Lstat(p)
				b, err2 := os.Stat(file)
				return err1 == nil && err2 == nil && os.SameFile(a, b)
			}
			rel := layout.FreeName(filepath.Join(dir, filepath.Base(path)), id, usedHere, func(r string) bool {
				p := filepath.Join(x.out, r)
				return exists(p) && !isOurs(p)
			})
			link := filepath.Join(x.out, rel)
			if !within(x.out, link) || exists(link) {
				continue // already there from an earlier run
			}
			if err := os.Symlink(target, link); err != nil {
				if err := os.Link(file, link); err != nil {
					fail("album "+clean(name), "this folder can hold neither symbolic nor hard links: "+err.Error())
					return count
				}
			}
		}
	}
	return count
}

// note prints a message on a line of its own, above the progress line.
func (x *exporter) note(format string, args ...any) {
	msg := clean(fmt.Sprintf(format, args...))
	if x.tty {
		msg = "\r\033[K" + msg
	}
	fmt.Fprintln(x.log, msg)
}

// progress prints one line a second on a terminal (every 30 s otherwise).
func (x *exporter) progress(stop <-chan struct{}, finished *atomic.Int64, total, bytes int64) {
	every := time.Second
	if !x.tty {
		every = 30 * time.Second
	}
	tick := time.NewTicker(every)
	defer tick.Stop()
	start, from := time.Now(), x.downloaded.Load()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			got := x.downloaded.Load()
			speed := float64(got-from) / time.Since(start).Seconds()
			line := fmt.Sprintf("%d/%d files  %s of %s  %s/s", finished.Load(), total, human(float64(got)), human(float64(bytes)), human(speed))
			if x.tty {
				fmt.Fprintf(x.log, "\r\033[K%s", line)
			} else {
				fmt.Fprintln(x.log, line)
			}
		}
	}
}
