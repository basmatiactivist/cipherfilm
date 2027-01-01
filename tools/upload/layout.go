package main

// Where `cipherfilm export` puts things: the same layout and names as tools/decrypt (main.go: safeName, nameKey,
// freeName, within), so an export and an offline restore of the same library look alike. Both tools check the shared
// cases in tools/decrypt/testdata/names.json.
//
//   Library/<year>/<year-month>/<name>    (Trash/... for items in the trash, with --include-trash)
//   Albums/<album name>/<name>            links to the files above

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

var unsafeName = regexp.MustCompile(`[\x00-\x1f\x7f\x{80}-\x{9f}/\\:*?"<>|]`)

// invisible is what web/src/names.ts removes outright: bidirectional marks, embeddings, overrides and isolates (they
// can make "IMG_\u202Egpj.exe" read as "IMG_exe.jpg") and zero-width characters.
var invisible = regexp.MustCompile(`[\x{061c}\x{200b}-\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}\x{feff}]`)

// winDevice: a device name on Windows, whatever the extension, also with spaces or dots before it ("NUL .jpg"), which
// Windows drops
var winDevice = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])[ .]*(\.|$)`)

// safeName turns a name from the (decrypted, but uploaded by any of the account's devices) metadata into one file name:
// no separators, no control characters, nothing Windows refuses, never "." or "..", at most 200 bytes.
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

// mediaExt are the photo and video types the apps take in: those `cipherfilm upload` reads (mimeByExt), and the other
// formats a phone camera writes into the media library the background backup sends. The list in tools/decrypt is
// the same.
var mediaExt = func() map[string]bool {
	m := map[string]bool{".avif": true, ".3gp": true, ".webm": true}
	for ext := range mimeByExt {
		m[ext] = true
	}
	return m
}()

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

// nameKey is a name as a case-insensitive file system (APFS on macOS, NTFS on Windows) compares it.
func nameKey(rel string) string {
	return norm.NFC.String(cases.Fold().String(norm.NFD.String(rel)))
}

// freeName gives rel, or rel with the item id's start before the extension, so that no two items of one run land on
// the same file (nor on another's ".partial" name, the temp file cipherfilm-decrypt writes next to it), and marks the
// result as used. taken reports a name that is in use outside the map (a file already there): it is never replaced,
// the item gets another name.
func freeName(rel, id string, used map[string]bool, taken func(string) bool) string {
	for n := 0; used[nameKey(rel)] || used[nameKey(rel+".partial")] || (taken != nil && taken(rel)); n++ {
		ext := filepath.Ext(rel)
		suffix := "-" + id[:6]
		if n > 0 { // the suffix is taken as well (a file of the person's own): count on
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

// within reports whether p lies below dir, so nothing from the server can steer a write outside --out.
func within(dir, p string) bool {
	r, err := filepath.Rel(dir, p)
	return err == nil && r != "." && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) && !filepath.IsAbs(r)
}

var errLinkInPath = errors.New("the export folder holds a link or a file where a folder belongs; nothing is written through links")

// mkdirUnder creates root/rel folder by folder and refuses to go through a symlink (or anything but a folder) that is
// already there, so a link planted inside --out can't send a write elsewhere.
func mkdirUnder(root, rel string) error {
	if rel == "" || rel == "." {
		return nil
	}
	p := root
	for _, part := range strings.Split(filepath.Clean(rel), string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." {
			return errLinkInPath
		}
		p = filepath.Join(p, part)
		fi, err := os.Lstat(p)
		if errors.Is(err, os.ErrNotExist) {
			if err := os.Mkdir(p, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return err
			}
			if fi, err = os.Lstat(p); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
			return errLinkInPath
		}
	}
	return nil
}

// exists reports whether anything (a dangling link included) is at p.
func exists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}
