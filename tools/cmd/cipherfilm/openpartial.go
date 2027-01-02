package main

import (
	"errors"
	"os"
)

var errPartialFile = errors.New("unexpected file in the export's partial folder")

// openPartial opens (or makes) a partial file for reading and writing, and refuses anything at its path that is not
// a regular file: a symbolic link or other reparse point, a folder, a device. It checks the path itself before and
// after the open, and that the open file is the one the path names, because not every system can refuse a link in
// the open itself (Windows follows one there).
func openPartial(path string) (*os.File, os.FileInfo, error) {
	if li, err := os.Lstat(path); err == nil && !li.Mode().IsRegular() {
		return nil, nil, errPartialFile
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, nil, err
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|noFollow, 0o600)
	if err != nil {
		return nil, nil, err
	}
	fi, err := f.Stat()
	li, lerr := os.Lstat(path)
	if err != nil || lerr != nil || !fi.Mode().IsRegular() || !li.Mode().IsRegular() || !os.SameFile(fi, li) {
		f.Close()
		return nil, nil, errPartialFile
	}
	return f, fi, nil
}
