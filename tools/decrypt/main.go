// cipherfilm-decrypt restores the original photos and videos from a Cipherfilm backup, without the app or its server.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/term"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

const usage = `cipherfilm-decrypt: get your photos back from a Cipherfilm backup, with no app and no server.

Usage:
  cipherfilm-decrypt [options] BACKUP_FOLDER

BACKUP_FOLDER is the data folder of an instance (app.db and blobs/, no backup step needed), a copy of the Docker volume,
or an extracted backup (backup/app.db and blobs/). If both a live database and an older snapshot are present, the newer one
is used. Nothing in the folder is modified, and nothing is sent anywhere: this program never uses the network.

Options:
  --list              show the accounts in the backup and exit (needs no password)
  --email ADDRESS     which account to restore (needed when the backup holds several)
  --out FOLDER        where to write the originals (default ./cipherfilm-restored)
  --recovery          unlock with the 24-word recovery key instead of the password
  --password-file F   read the password from a file (default: ask; or set CIPHERFILM_PASSWORD)
  --recovery-file F   read the recovery words from a file
  --verify            check that everything decrypts, but write no files
  --no-albums         do not create the Albums folder
  --skip-trash        leave out items that were in the trash
`

type options struct {
	list, recovery, verify, noAlbums, skipTrash bool
	email, out, pwFile, recFile                 string
}

func main() {
	var o options
	fs := flag.NewFlagSet("cipherfilm-decrypt", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.BoolVar(&o.list, "list", false, "")
	fs.BoolVar(&o.recovery, "recovery", false, "")
	fs.BoolVar(&o.verify, "verify", false, "")
	fs.BoolVar(&o.noAlbums, "no-albums", false, "")
	fs.BoolVar(&o.skipTrash, "skip-trash", false, "")
	fs.StringVar(&o.email, "email", "", "")
	fs.StringVar(&o.out, "out", "cipherfilm-restored", "")
	fs.StringVar(&o.pwFile, "password-file", "", "")
	fs.StringVar(&o.recFile, "recovery-file", "", "")
	if err := fs.Parse(os.Args[1:]); err != nil || fs.NArg() != 1 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err := run(o, fs.Arg(0)); err != nil {
		fmt.Fprintln(os.Stderr, "error:", clean(err.Error())) // errors can carry text from the backup
		os.Exit(1)
	}
}

func readSecret(prompt, file, env string) (string, error) {
	if file != "" {
		b, err := os.ReadFile(file)
		return strings.TrimRight(string(b), "\r\n"), err
	}
	if env != "" {
		if v := os.Getenv(env); v != "" {
			return v, nil
		}
	}
	fmt.Fprint(os.Stderr, prompt)
	if term.IsTerminal(int(os.Stdin.Fd())) {
		b, err := term.ReadPassword(int(os.Stdin.Fd()))
		fmt.Fprintln(os.Stderr)
		return string(b), err
	}
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	return strings.TrimRight(line, "\r\n"), err
}

func run(o options, root string) error {
	b, err := openBackup(root)
	if err != nil {
		return err
	}
	defer b.Close()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; b.Close(); os.Exit(130) }() // do not leave the temporary copy of the database behind
	accts, err := b.accounts()
	if err != nil {
		return err
	}
	if o.list {
		fmt.Printf("Backup: %s\nblobs:  %s\n\n", b.dbPath, b.blobs)
		for _, a := range accts {
			fmt.Printf("  %-40s %d items\n", clean(a.Email), a.Items)
		}
		return nil
	}
	var acct *account
	switch {
	case o.email != "":
		for i := range accts {
			if accts[i].Email == normEmail(o.email) {
				acct = &accts[i]
			}
		}
		if acct == nil {
			return fmt.Errorf("no account %q in this backup (try --list)", o.email)
		}
	case len(accts) == 1:
		acct = &accts[0]
	default:
		return errors.New("this backup holds several accounts: choose one with --email (see --list)")
	}

	// unlock the master key
	var master []byte
	if o.recovery {
		words, err := readSecret("Recovery key (24 words): ", o.recFile, "CIPHERFILM_RECOVERY")
		if err != nil {
			return err
		}
		rk, err := wordsToKey(words)
		if err != nil {
			return err
		}
		blob, err := unb64(acct.WrappedMasterRecovery)
		if err != nil {
			return errors.New("unreadable recovery data in the backup")
		}
		if master, err = open(blob, recoveryWrapKey(rk), "wrap/master/recovery", acct.Email); err != nil {
			return errors.New("that recovery key does not unlock this account")
		}
	} else {
		pw, err := readSecret("Password for "+clean(acct.Email)+": ", o.pwFile, "CIPHERFILM_PASSWORD")
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "Unlocking (this takes a second or two) ...")
		kek, err := passwordKEK(pw, acct.KDF)
		if err != nil {
			return err
		}
		blob, err := unb64(acct.WrappedMasterPW)
		if err != nil {
			return errors.New("unreadable key data in the backup")
		}
		if master, err = open(blob, kek, "wrap/master/pw", acct.Email); err != nil {
			return errors.New("wrong password for " + clean(acct.Email) + " (or an altered backup). Try --recovery with your recovery key")
		}
	}
	return export(b, acct, master, o)
}

// ---- export ----

type meta struct {
	Name      string `json:"name"`
	Mime      string `json:"mime"`
	Size      int64  `json:"size"`
	CaptureTS int64  `json:"capture_ts"`
	// the link between a motion photo or Live Photo and its video (docs/MOTION.md), read loosely: a field of the wrong
	// shape is no link, never a reason to refuse the item
	Motion   json.RawMessage `json:"motion,omitempty"`
	MotionOf json.RawMessage `json:"motion_of,omitempty"`
}

// motionLink is a photo's motion field: the video's item id and "file" or "pair".
func (m *meta) motionLink() (id, from string) {
	var v struct {
		ID   any `json:"id"`
		From any `json:"from"`
	}
	if len(m.Motion) == 0 || json.Unmarshal(m.Motion, &v) != nil {
		return "", ""
	}
	id, _ = v.ID.(string)
	from, _ = v.From.(string)
	if !idRe.MatchString(id) || (from != "file" && from != "pair") {
		return "", ""
	}
	return id, from
}

// motionOf is a video's motion_of field: its photo's item id, "" if none.
func (m *meta) motionOf() string {
	var of string
	if len(m.MotionOf) == 0 || json.Unmarshal(m.MotionOf, &of) != nil || !idRe.MatchString(of) {
		return ""
	}
	return of
}

// kindOf is web/src/media.ts kindOfMeta: the kind of an item by its (authenticated) metadata.
func kindOf(mime, name string) string {
	n := strings.ToLower(name)
	switch {
	case strings.HasPrefix(mime, "video/") || strings.HasSuffix(n, ".mp4") || strings.HasSuffix(n, ".mov") || strings.HasSuffix(n, ".m4v"):
		return "video"
	case strings.HasPrefix(mime, "image/") || strings.HasSuffix(n, ".heic") || strings.HasSuffix(n, ".heif"):
		return "image"
	}
	return "other"
}

// livePhotoPairs finds the Live Photos among the items (docs/MOTION.md): the photo's motion names the video with
// from "pair", the video's motion_of names the photo, both in the library or both in the trash, an image and a video.
// It returns video id → photo id. (A video taken out of a motion photo's own file is restored like any other item.)
func livePhotoPairs(items []itemRow, keys *keyRing) map[string]string {
	type peek struct {
		kind, motionID, motionFrom, motionOf string
		trashed                              bool
	}
	seen := map[string]peek{}
	for _, it := range items {
		if !idRe.MatchString(it.ID) {
			continue
		}
		m, _, _, err := openItem(it, keys)
		if err != nil {
			continue
		}
		p := peek{kind: kindOf(m.Mime, m.Name), motionOf: m.motionOf(), trashed: it.Trashed.Valid}
		p.motionID, p.motionFrom = m.motionLink()
		seen[it.ID] = p
	}
	out := map[string]string{}
	taken := map[string]bool{}
	for _, it := range items {
		p, ok := seen[it.ID]
		if !ok || p.kind != "image" || p.motionFrom != "pair" || p.motionID == it.ID || taken[p.motionID] {
			continue
		}
		if v, ok := seen[p.motionID]; ok && v.kind == "video" && v.motionOf == it.ID && v.trashed == p.trashed {
			out[p.motionID], taken[p.motionID] = it.ID, true
		}
	}
	return out
}

var unsafeName = regexp.MustCompile(`[\x00-\x1f\x7f\x{80}-\x{9f}/\\:*?"<>|]`)

// invisible is what web/src/names.ts removes outright: bidirectional marks, embeddings, overrides and isolates (they
// can make "IMG_\u202Egpj.exe" read as "IMG_exe.jpg") and zero-width characters.
var invisible = regexp.MustCompile(`[\x{061c}\x{200b}-\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}\x{feff}]`)

// winDevice: a device name on Windows, whatever the extension, also with spaces or dots before it ("NUL .jpg"), which
// Windows drops
var winDevice = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])[ .]*(\.|$)`)

// idRe is the id format the server issues for items and albums. Ids come from the (untrusted) database and end up in
// paths, so anything else is refused before it is used.
var idRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// within reports whether p lies below dir, so nothing from the backup can steer a write outside --out.
func within(dir, p string) bool {
	r, err := filepath.Rel(dir, p)
	return err == nil && r != "." && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator))
}

func safeName(n, fallback string) string {
	n = strings.TrimSpace(unsafeName.ReplaceAllString(invisible.ReplaceAllString(n, ""), "_"))
	n = strings.Trim(n, ". ")
	if n == "" {
		return fallback
	}
	if winDevice.MatchString(n) { // CON, NUL.jpg, COM1.txt...: device names on Windows, whatever the extension
		n = "_" + n
	}
	if len(n) > 200 { // keep the extension
		ext := filepath.Ext(n)
		if len(ext) > 16 {
			ext = ""
		}
		cut := 200 - len(ext)
		for i := 1; i < utf8.UTFMax && !utf8.RuneStart(n[cut]); i++ { // never split a character
			cut--
		}
		n = n[:cut] + ext
	}
	return n
}

// mediaExt are the photo and video types the apps take in: those `cipherfilm upload` reads (tools/upload media.go),
// and the other formats a phone camera writes into the media library the background backup sends.
var mediaExt = map[string]bool{
	".jpg": true, ".jpeg": true, ".png": true, ".webp": true, ".heic": true, ".heif": true, ".gif": true, ".dng": true,
	".avif": true, ".mp4": true, ".mov": true, ".m4v": true, ".3gp": true, ".webm": true,
}

// sealedName is the file name for an item whose key is sealed to the account's public key (sealed.go). Anyone who
// knows that public key, the server included, can make such an item, so its name is not known to be the person's own:
// it keeps its extension only if that is a photo or video type, otherwise ".bin" is added, so it is never written as
// a program, script or shortcut. n is a name from safeName.
func sealedName(n string) string {
	if mediaExt[strings.ToLower(filepath.Ext(n))] {
		return n
	}
	if len(n) > 196 { // stay within safeName's 200 bytes
		cut := 196
		for cut > 0 && !utf8.RuneStart(n[cut]) {
			cut--
		}
		n = n[:cut]
	}
	return n + ".bin"
}

// nameKey is a name as a case-insensitive file system (APFS on macOS, NTFS on Windows) compares it: full Unicode case
// folding over one normalization form, so IMG_1.JPG and img_1.jpg are one name, and so are "ſ" (long s) and "s", or
// "ς" and "Σ", which plain lowercasing keeps apart.
func nameKey(rel string) string {
	return norm.NFC.String(cases.Fold().String(norm.NFD.String(rel)))
}

// freeName gives rel, or rel with the item id's start before the extension, so that no two items of one run land on
// the same file there (nor on the other's ".partial" temp name), and marks the result as used. taken reports a name
// that is in use outside the map (a file already in --out): it is never replaced, the item gets another name.
func freeName(rel, id string, used map[string]bool, taken func(string) bool) string {
	for n := 0; used[nameKey(rel)] || used[nameKey(rel+".partial")] || (taken != nil && (taken(rel) || taken(rel+".partial"))); n++ {
		ext := filepath.Ext(rel)
		suffix := "-" + id[:6]
		if n > 0 { // the suffix is taken as well: count on
			suffix = "-" + id[:min(len(id), 6+2*n)]
		}
		rel = strings.TrimSuffix(rel, ext) + suffix + ext
		if n > 13 {
			rel = strings.TrimSuffix(rel, ext) + "-" + id + ext
			break
		}
	}
	used[nameKey(rel)] = true
	return rel
}

type exported struct {
	row  itemRow
	path string // relative to the output folder
}

// restoreItems restores the items, a Live Photo's MOV after its photo and next to it, under the photo's name with
// its own extension (as cipherfilm export writes it).
func restoreItems(b *backupDir, items []itemRow, keys *keyRing, o options) (map[string]exported, []string, int64) {
	var failures []string
	used := map[string]bool{}
	done := map[string]exported{}
	var bytesOut int64
	var kept []itemRow
	for _, it := range items {
		if !(o.skipTrash && it.Trashed.Valid) {
			kept = append(kept, it)
		}
	}
	pairs := livePhotoPairs(kept, keys)
	ordered := make([]itemRow, 0, len(kept))
	for _, it := range kept {
		if _, ok := pairs[it.ID]; !ok {
			ordered = append(ordered, it)
		}
	}
	for _, it := range kept {
		if _, ok := pairs[it.ID]; ok {
			ordered = append(ordered, it)
		}
	}
	for n, it := range ordered {
		nextTo := ""
		if photo, ok := done[pairs[it.ID]]; ok && pairs[it.ID] != "" {
			nextTo = strings.TrimSuffix(photo.path, filepath.Ext(photo.path))
		}
		path, size, err := restoreItemAs(b, it, keys, o, used, nextTo)
		if err != nil {
			failures = append(failures, fmt.Sprintf("%s: %v", it.ID, err))
			fmt.Fprintf(os.Stderr, "  [%d/%d] FAILED %s\n", n+1, len(ordered), clean(fmt.Sprintf("%s: %v", it.ID, err)))
			continue
		}
		done[it.ID] = exported{it, path}
		bytesOut += size
		if (n+1)%25 == 0 || n+1 == len(ordered) {
			fmt.Fprintf(os.Stderr, "  [%d/%d] %s\n", n+1, len(ordered), clean(path))
		}
	}
	return done, failures, bytesOut
}

func export(b *backupDir, a *account, master []byte, o options) error {
	keys := newKeyRing(master, a.WrappedPrivkey, a.Email)
	items, err := b.items(a.ID)
	if err != nil {
		return err
	}
	albums, err := b.albums(a.ID)
	if err != nil {
		return err
	}
	if !o.verify {
		if o.out, err = prepareOut(o.out, b.root, b.blobs); err != nil {
			return err
		}
	}
	fmt.Fprintf(os.Stderr, "Restoring %d items for %s%s\n", len(items), clean(a.Email), map[bool]string{true: " (verify only)", false: ""}[o.verify])
	done, failures, bytesOut := restoreItems(b, items, keys, o)
	if !o.verify && !o.noAlbums {
		sort.Slice(albums, func(i, j int) bool { return albums[i].ID < albums[j].ID })
		for _, al := range albums {
			if !idRe.MatchString(al.ID) {
				failures = append(failures, "album "+al.ID+": unexpected album id")
				continue
			}
			name, err := decryptAlbumName(mustB64(al.NameEnc), master, al.ID)
			if err != nil {
				failures = append(failures, "album "+al.ID+": name could not be verified")
				continue
			}
			rel := filepath.Join("Albums", notShortName(safeName(name, al.ID), al.ID))
			dir := filepath.Join(o.out, rel)
			if !within(o.out, dir) {
				failures = append(failures, "album "+al.ID+": unexpected folder name")
				continue
			}
			if err := mkdirUnder(o.out, rel); err != nil {
				failures = append(failures, "album "+al.ID+": "+err.Error())
				continue
			}
			for _, id := range al.ItemIDs {
				ex, ok := done[id]
				if !ok {
					continue
				}
				link := filepath.Join(dir, filepath.Base(ex.path))
				target, _ := filepath.Rel(dir, filepath.Join(o.out, ex.path))
				if fi, err := os.Lstat(link); err == nil {
					// a link of an earlier run is made again; anything else there (a file, a folder) is left alone
					if fi.Mode()&os.ModeSymlink == 0 {
						failures = append(failures, "album link "+link+": something else is there; left as it is")
						continue
					}
					os.Remove(link)
				}
				if err := os.Symlink(target, link); err != nil {
					failures = append(failures, "album link "+link+": "+err.Error())
				}
			}
		}
	}
	fmt.Fprintf(os.Stderr, "\nDone: %d items, %s%s.\n", len(done), humanBytes(bytesOut), map[bool]string{true: " verified", false: " written to " + o.out}[o.verify])
	if len(failures) > 0 {
		fmt.Fprintf(os.Stderr, "%d problem(s):\n", len(failures))
		for _, f := range failures {
			fmt.Fprintln(os.Stderr, "  -", clean(f))
		}
		return fmt.Errorf("%d item(s) could not be restored; everything else was", len(failures))
	}
	return nil
}

// segWant is the plaintext length of segment i of a file with the given size.
func segWant(size, i int64) int64 {
	w := size - i*segPlain
	if w > segPlain {
		w = segPlain
	}
	if size == 0 || w < 0 {
		return 0
	}
	return w
}

// readSegment reads exactly want bytes from a regular file. A backup is not trusted: a symlink, FIFO, device or
// oversized file in blobs/ must not hang the tool or exhaust memory.
func readSegment(path string, want int64) ([]byte, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() || fi.Size() != want {
		return nil, errors.New("unexpected file in the backup")
	}
	// opened without following a symlink or waiting on a FIFO, and checked again on the descriptor: the file must not
	// have been swapped between the check above and the open
	f, err := os.OpenFile(path, os.O_RDONLY|noFollow, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi2, err := f.Stat(); err != nil || !os.SameFile(fi, fi2) || !fi2.Mode().IsRegular() || fi2.Size() != want {
		return nil, errors.New("unexpected file in the backup")
	}
	buf := make([]byte, want)
	if _, err := io.ReadFull(f, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

// clean makes text from the (unauthenticated) database safe to print: control characters, including terminal escapes, become "?".
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return '?'
		}
		return r
	}, s)
}

func mustB64(s string) []byte { b, _ := unb64(s); return b }

func humanBytes(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%d KB", n>>10)
}

// openItem opens an item's key and metadata. The metadata's size must be the stored one: the segments are bound to it.
func openItem(it itemRow, keys *keyRing) (m meta, itemKey []byte, sealed bool, err error) {
	wrapped, err := unb64(it.WrappedKey)
	if err != nil || it.WrappedKey == "" {
		return m, nil, false, errors.New("missing key data")
	}
	itemKey, err = keys.itemKey(wrapped, it.ID)
	if err != nil {
		return m, nil, false, errors.New("item key could not be verified")
	}
	mb, err := unb64(it.MetaEnc)
	if err != nil {
		return m, nil, false, errors.New("missing metadata")
	}
	raw, err := decryptMeta(mb, itemKey, it.ID)
	if err != nil {
		return m, nil, false, errors.New("metadata could not be verified")
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, nil, false, errors.New("metadata unreadable")
	}
	if m.Size != it.Size {
		return m, nil, false, errors.New("size in metadata does not match the stored size")
	}
	return m, itemKey, isSealed(wrapped), nil
}

// restoreItem decrypts one item and writes it to Library/YYYY/YYYY-MM/name (or Trash/). It returns the relative path.
func restoreItem(b *backupDir, it itemRow, keys *keyRing, o options, used map[string]bool) (string, int64, error) {
	return restoreItemAs(b, it, keys, o, used, "")
}

// restoreItemAs is restoreItem; with nextTo (a path relative to --out without extension, a Live Photo's still) the
// item is written there instead, with its own extension.
func restoreItemAs(b *backupDir, it itemRow, keys *keyRing, o options, used map[string]bool, nextTo string) (string, int64, error) {
	if !idRe.MatchString(it.ID) {
		return "", 0, errors.New("unexpected item id")
	}
	m, itemKey, sealed, err := openItem(it, keys)
	if err != nil {
		return "", 0, err
	}
	when := time.UnixMilli(m.CaptureTS)
	if m.CaptureTS <= 0 {
		when = time.Unix(it.Created, 0)
	}
	base := "Library"
	if it.Trashed.Valid {
		base = "Trash"
	}
	name := safeName(m.Name, it.ID)
	if sealed { // sealed to a public key: possibly not made by the person's own devices
		name = sealedName(name)
	}
	name = notShortName(name, it.ID) // never an 8.3 short name that could stand for another restored file
	dir := filepath.Join(base, when.Format("2006"), when.Format("2006-01"))
	if nextTo != "" {
		ext := filepath.Ext(name)
		if len(ext) > 16 {
			ext = ""
		}
		dir = filepath.Dir(nextTo)
		name = notShortName(filepath.Base(nextTo)+ext, it.ID)
	}
	var taken func(string) bool
	if !o.verify {
		// folder by folder, never through a link; then a name nothing in --out has yet
		if err := mkdirUnder(o.out, dir); err != nil {
			return "", 0, err
		}
		taken = func(rel string) bool { return exists(filepath.Join(o.out, rel)) }
	}
	rel := freeName(filepath.Join(dir, name), it.ID, used, taken)
	dst := filepath.Join(o.out, rel)
	if !within(o.out, dst) {
		return "", 0, errors.New("unexpected output path")
	}
	var f *os.File
	var tmp string
	if !o.verify {
		tmp = dst + ".partial"
		if f, err = os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600); err != nil {
			return "", 0, err
		}
	}
	fail := func(e error) (string, int64, error) {
		if f != nil {
			f.Close()
			os.Remove(tmp)
		}
		return "", 0, e
	}
	count := segmentCount(it.Size)
	if count != it.Count {
		return fail(errors.New("segment count does not match the file size"))
	}
	for i := int64(0); i < count; i++ {
		blob, err := readSegment(b.segmentPath(it.ID, i), cipherLen(segWant(it.Size, i)))
		if err != nil {
			return fail(fmt.Errorf("encrypted data is missing from the backup (part %d)", i+1))
		}
		plain, err := decryptSegment(itemKey, it.ID, i, count, it.Size, blob)
		if err != nil {
			return fail(fmt.Errorf("part %d failed verification: the backup copy is damaged or altered", i+1))
		}
		if f != nil {
			if _, err := f.Write(plain); err != nil {
				return fail(err)
			}
		}
	}
	if f != nil {
		if err := f.Close(); err != nil {
			os.Remove(tmp)
			return "", 0, err
		}
		if err := place(tmp, dst); err != nil {
			return "", 0, err
		}
		os.Chtimes(dst, when, when)
	}
	return rel, it.Size, nil
}
