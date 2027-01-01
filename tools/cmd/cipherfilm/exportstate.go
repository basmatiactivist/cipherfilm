package main

// The export folder's own notes, in <out>/.cipherfilm-export (a folder only the owner can open):
//   account     which server and account the folder belongs to; another account's export is refused
//   done.jsonl  one line per exported item: its id, where its file went and its size, so a later run skips it
//   shared.json        with --shared: the owners' signing keys pinned at first sight, the highest roster seq
//                      seen per share, and each share's folder (exportshared.go)
//   shared-done.jsonl  with --shared: as done.jsonl, one line per exported photo of a share, keyed "<share>/<item>"
//   partial/    downloads that are not finished yet, one file per item id, continued by the next run
//   lock        keeps two runs on the same folder apart
// They hold no keys and nothing the folder itself doesn't show (names and sizes of the exported files).

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sync"
)

const privDirName = ".cipherfilm-export"

type doneEntry struct {
	ID   string `json:"id"`
	Path string `json:"p"` // relative to the export folder
	Size int64  `json:"s"`
	// Preview: only the item's preview was written (a shared photo given out without its original)
	Preview bool `json:"v,omitempty"`
}

type manifest struct {
	mu      sync.Mutex
	f       *os.File
	entries map[string]doneEntry
}

// openManifest reads done.jsonl (lines cut short by a crash, and entries that do not name a plain path inside the
// folder, are dropped) and compacts it.
func openManifest(out, priv string) (*manifest, error) {
	return openManifestFile(out, filepath.Join(priv, "done.jsonl"), idRe)
}

// openManifestFile is openManifest for any file of such lines whose ids match keyRe.
func openManifestFile(out, path string, keyRe *regexp.Regexp) (*manifest, error) {
	m := &manifest{entries: map[string]doneEntry{}}
	if f, err := os.OpenFile(path, os.O_RDONLY|noFollow, 0); err == nil {
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			var e doneEntry
			if json.Unmarshal(sc.Bytes(), &e) != nil || !keyRe.MatchString(e.ID) || e.Size < 0 ||
				e.Path == "" || filepath.IsAbs(e.Path) || filepath.Clean(e.Path) != e.Path || !within(out, filepath.Join(out, e.Path)) {
				continue
			}
			m.entries[e.ID] = e
		}
		f.Close()
	}
	tmp := path + ".tmp"
	os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	w := bufio.NewWriter(f)
	for _, e := range m.entries {
		b, _ := json.Marshal(e)
		w.Write(append(b, '\n'))
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return nil, err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return nil, err
	}
	f.Close()
	if err := os.Rename(tmp, path); err != nil {
		return nil, err
	}
	m.f, err = os.OpenFile(path, os.O_APPEND|os.O_WRONLY|noFollow, 0o600)
	return m, err
}

func (m *manifest) get(id string) (doneEntry, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.entries[id]
	return e, ok
}

func (m *manifest) put(e doneEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.entries[e.ID] = e
	b, _ := json.Marshal(e)
	if _, err := m.f.Write(append(b, '\n')); err != nil {
		return err
	}
	return m.f.Sync()
}

func (m *manifest) close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.f != nil {
		m.f.Close()
	}
}

type folderOwner struct {
	Server string `json:"server"`
	User   string `json:"user"`
}

var errOtherAccount = errors.New("this folder holds the export of another account or server; choose another --out")

// claimFolder binds the export folder to one server and account on the first run and refuses any other later.
func claimFolder(priv, server, userID string) error {
	path := filepath.Join(priv, "account")
	if f, err := os.OpenFile(path, os.O_RDONLY|noFollow, 0); err == nil {
		var o folderOwner
		err := json.NewDecoder(io.LimitReader(f, 4096)).Decode(&o)
		f.Close()
		if err != nil {
			return fmt.Errorf("%s is unreadable; delete it only if this folder is yours", path)
		}
		if o.Server != server || o.User != userID {
			return errOtherAccount
		}
		return nil
	}
	b, _ := json.Marshal(folderOwner{server, userID})
	tmp := path + ".tmp"
	os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(b, '\n')); err != nil {
		f.Close()
		return err
	}
	f.Close()
	return os.Rename(tmp, path)
}
