package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// The output tree is written so that nothing from the backup can steer a write elsewhere: --out may not lie inside the
// backup (whose writer chooses its directory entries), every folder below --out is created one by one and a link (or
// anything but a folder) already there is refused, and a file already there is never replaced.

var errLinkInPath = errors.New("the output folder holds a link or a file where a folder belongs; nothing is written through links")

// prepareOut makes --out, resolves it to the folder it really is, and refuses one inside the backup folder (root) or its
// blobs folder: the backup's directory entries are not trusted, so a link planted there could move the output.
func prepareOut(out, root, blobs string) (string, error) {
	if err := os.MkdirAll(out, 0o700); err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(out)
	if err != nil {
		return "", err
	}
	if real, err = filepath.Abs(real); err != nil {
		return "", err
	}
	for _, in := range []string{root, blobs} {
		r, err := filepath.EvalSymlinks(in)
		if err != nil {
			continue
		}
		if r, err = filepath.Abs(r); err != nil {
			continue
		}
		if real == r || within(r, real) {
			return "", fmt.Errorf("--out must not be inside the backup folder (%s): choose a folder outside it", clean(in))
		}
	}
	return real, nil
}

// mkdirUnder creates root/rel folder by folder and refuses to go through a symlink (or anything but a folder) that is
// already there, so a link planted inside --out can't send a write elsewhere.
func mkdirUnder(root, rel string) error {
	if rel == "" || rel == "." {
		return nil
	}
	if err := os.MkdirAll(root, 0o700); err != nil { // --out itself (resolved by prepareOut when the export starts)
		return err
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

// exists reports whether anything (a dangling link included) is at p. On a volume with 8.3 short names (Windows, FAT)
// a short name such as IMG_00~1.JPG finds the long-named file it stands for, too.
func exists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

// shortName matches a name of the 8.3 form Windows (NTFS with short names on, FAT) gives a long name: up to eight
// characters with "~" and a number at the end, and an extension of up to three. Such a name from the backup could
// stand for another restored file's short name and be written over it.
var shortName = regexp.MustCompile(`^[^.]{0,7}~[0-9]{1,7}(\.[^.]{0,3})?$`)

// notShortName gives a file or folder name that can't be taken for an 8.3 short name: one that looks like one gets
// the item id's start before its extension (as layout.FreeName does on a clash), which makes it a long name.
func notShortName(n, id string) string {
	ext := filepath.Ext(n)
	if !shortName.MatchString(n) || len(strings.TrimSuffix(n, ext)) > 8 {
		return n
	}
	return strings.TrimSuffix(n, ext) + "-" + id[:6] + ext
}

// place moves the finished temporary file to dst without replacing anything there: a hard link fails on an existing
// name (also on a short-name alias); file systems without links (FAT, exFAT) get a rename after a check.
func place(tmp, dst string) error {
	if err := os.Link(tmp, dst); err == nil {
		os.Remove(tmp)
		return nil
	}
	if exists(dst) {
		os.Remove(tmp)
		return errors.New("a file of that name appeared in the output folder meanwhile; left as it is")
	}
	return os.Rename(tmp, dst)
}
