// Package layout is how the two tools name the files they write, so an export (`cipherfilm export`) and an offline
// restore (cipherfilm-decrypt) of the same library look alike:
//
//	Library/<year>/<year-month>/<name>    (Trash/... for items in the trash)
//	Albums/<album name>/<name>            (links to the files above, or copies)
//
// Both tools check the shared cases in tools/decrypt/testdata/names.json.
package layout

import (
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

// SafeName turns a name from the (decrypted, but uploaded by any of the account's devices) metadata into one file name:
// no separators, no control characters, nothing Windows refuses, never "." or "..", at most 200 bytes.
func SafeName(n, fallback string) string {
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

// MediaExt are the photo and video types the apps take in: those `cipherfilm import` reads (its mimeByExt, which a
// test ties to this list), and the other formats a phone camera writes into the media library the background backup
// sends.
var MediaExt = map[string]bool{
	".jpg": true, ".jpeg": true, ".png": true, ".webp": true, ".heic": true, ".heif": true, ".gif": true, ".dng": true,
	".avif": true, ".mp4": true, ".mov": true, ".m4v": true, ".3gp": true, ".webm": true,
}

// SealedName is the file name for an item whose key is sealed to the account's public key (cfcrypto.IsSealed). Anyone who
// knows that public key, the server included, can make such an item, so its name is not known to be the person's own:
// it keeps its extension only if that is a photo or video type, otherwise ".bin" is added, so it is never written as
// a program, script or shortcut. n is a name from SafeName.
func SealedName(n string) string {
	if MediaExt[strings.ToLower(filepath.Ext(n))] {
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

// NameKey is a name as a case-insensitive file system (APFS on macOS, NTFS on Windows) compares it: full Unicode case
// folding over one normalization form, so IMG_1.JPG and img_1.jpg are one name, and so are "ſ" (long s) and "s", or
// "ς" and "Σ", which plain lowercasing keeps apart.
func NameKey(rel string) string {
	return norm.NFC.String(cases.Fold().String(norm.NFD.String(rel)))
}

// FreeName gives rel, or rel with the item id's start before the extension, so that no two items of one run land on
// the same file (nor on another's ".partial" name, the temp file cipherfilm-decrypt writes next to it), and marks the
// result as used. taken reports a name that is in use outside the map (a file already there): it is never replaced,
// the item gets another name.
func FreeName(rel, id string, used map[string]bool, taken func(string) bool) string {
	for n := 0; used[NameKey(rel)] || used[NameKey(rel+".partial")] || (taken != nil && taken(rel)); n++ {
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
	used[NameKey(rel)] = true
	return rel
}

// KindOf is web/src/media.ts kindOfMeta: the kind of an item by its (authenticated) metadata.
func KindOf(mime, name string) string {
	n := strings.ToLower(name)
	switch {
	case strings.HasPrefix(mime, "video/") || strings.HasSuffix(n, ".mp4") || strings.HasSuffix(n, ".mov") || strings.HasSuffix(n, ".m4v"):
		return "video"
	case strings.HasPrefix(mime, "image/") || strings.HasSuffix(n, ".heic") || strings.HasSuffix(n, ".heif"):
		return "image"
	}
	return "other"
}
