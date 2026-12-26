package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// testdata/names.json holds the naming cases `cipherfilm export` (tools/upload) checks too: an export and an offline
// restore of the same library give the same names.
func TestNamesSharedWithTheExport(t *testing.T) {
	raw, err := os.ReadFile("testdata/names.json")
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
		if got := safeName(c.In, c.Fallback); got != c.Want {
			t.Errorf("safeName(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	if len(cases.Sealed) == 0 {
		t.Fatal("no sealed-name cases")
	}
	for _, c := range cases.Sealed {
		if got := sealedName(c.In); got != c.Want {
			t.Errorf("sealedName(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	for _, c := range cases.Free {
		used := map[string]bool{}
		var got []string
		for i, r := range c.Rels {
			got = append(got, filepath.ToSlash(freeName(filepath.FromSlash(r), c.IDs[i], used, nil)))
		}
		sort.Strings(got)
		want := append([]string{}, c.Want...)
		sort.Strings(want)
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Errorf("freeName %v = %v, want %v", c.Rels, got, want)
		}
	}
}
