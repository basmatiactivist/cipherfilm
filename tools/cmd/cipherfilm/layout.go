package main

// Writing inside the export folder safely. The names themselves are internal/layout's, shared with cipherfilm-decrypt.

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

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
