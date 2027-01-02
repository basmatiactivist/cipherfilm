package layout

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"unicode/utf8"
)

// tools/decrypt/testdata/names.json holds the naming cases the web app's names.ts was written against: an export and
// an offline restore of the same library give the same names.
func TestNames(t *testing.T) {
	raw, err := os.ReadFile("../../decrypt/testdata/names.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Safe   []struct{ In, Fallback, Want string }
		Sealed []struct{ In, Want string }
		Free   []struct {
			Rels []string
			IDs  []string
			Want []string
		}
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases.Safe {
		if got := SafeName(c.In, c.Fallback); got != c.Want {
			t.Errorf("safeName(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	if len(cases.Sealed) == 0 {
		t.Fatal("no sealed-name cases")
	}
	for _, c := range cases.Sealed {
		if got := SealedName(c.In); got != c.Want {
			t.Errorf("sealedName(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	for _, c := range cases.Free {
		used := map[string]bool{}
		var got []string
		for i, r := range c.Rels {
			got = append(got, filepath.ToSlash(FreeName(filepath.FromSlash(r), c.IDs[i], used, nil)))
		}
		sort.Strings(got)
		want := append([]string{}, c.Want...)
		sort.Strings(want)
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Errorf("freeName %v = %v, want %v", c.Rels, got, want)
		}
	}
}

// A name from the metadata is untrusted: whatever it is, the result is one file name that every file system takes.
func FuzzSafeName(f *testing.F) {
	for _, s := range []string{"a/b\\c.jpg", "  .hidden  ", "", "..", "../../x", "a/b\\c:d", "\x00\x1b[2J", "x\x1b[31m.png",
		strings.Repeat("n", 300) + ".jpeg", strings.Repeat("ü", 150) + ".jpeg", "\u202egpj.exe", "a" + strings.Repeat("é", 150) + ".jpg"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, in string) {
		n := SafeName(in, "file")
		if n == "" || n == "." || n == ".." || strings.ContainsAny(n, "/\\:*?\"<>|\x00") || len(n) > 200 || n != filepath.Base(n) {
			t.Fatalf("SafeName(%q) = %q", in, n)
		}
		if utf8.ValidString(in) && !utf8.ValidString(n) {
			t.Fatalf("SafeName(%q) = %q: invalid UTF-8", in, n)
		}
	})
}
