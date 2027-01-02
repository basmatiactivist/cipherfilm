package main

import (
	"log"
	"os"
	"path/filepath"
	"time"
)

// janitor removes abandoned uploads and other leftovers past their time (expired trash, tombstones, old notices).
func (a *App) janitor() {
	a.sweepTemps(a.now())
	for {
		a.sweepStale()
		a.purgeExpiredTrash()
		a.pruneTombstones()
		a.pruneAlbumTombstones()
		a.sweepOrphans()
		a.pruneNotices()
		a.pruneLinks()
		a.pruneShareTombstones()
		a.pruneCommentTombs()
		time.Sleep(time.Hour)
	}
}

func (a *App) sweepStale() {
	cutoff := a.now().Add(-staleUpload).Unix()
	ids, err := queryCol[string](a.db, `SELECT id FROM items WHERE state='uploading' AND created_at < ?`, cutoff)
	if err != nil {
		return
	}
	for _, id := range ids {
		// the condition again, in the delete itself: the upload may have been finalized since the select
		res, err := a.db.Exec(`DELETE FROM items WHERE id=? AND state='uploading' AND created_at < ?`, id, cutoff)
		if rowsAffected(res, err) == 1 {
			a.removeBlobs(id)
		}
	}
	if len(ids) > 0 {
		log.Printf("removed %d abandoned uploads", len(ids))
	}
}

// sweepOrphans removes blob directories that no items row refers to (left behind by a write that raced with a
// delete, or by a crash). A grace period spares directories of uploads that are still being written.
// sweepTemps removes the half-written files (.tmp-*) that a crash left in item directories: any made before this
// process started belongs to no upload. Run once at startup.
func (a *App) sweepTemps(started time.Time) {
	tmps, _ := filepath.Glob(filepath.Join(a.dataDir, "blobs", "*", "*", ".tmp-*"))
	for _, p := range tmps {
		if fi, err := os.Lstat(p); err == nil && fi.ModTime().Before(started) {
			os.Remove(p)
		}
	}
}

func (a *App) sweepOrphans() {
	root := filepath.Join(a.dataDir, "blobs")
	shards, err := os.ReadDir(root)
	if err != nil {
		return
	}
	removed := 0
	for _, sh := range shards {
		dirs, err := os.ReadDir(filepath.Join(root, sh.Name()))
		if err != nil {
			continue
		}
		for _, d := range dirs {
			id := d.Name()
			if !d.IsDir() || !idRe.MatchString(id) {
				continue
			}
			info, err := d.Info()
			if err != nil || a.now().Sub(info.ModTime()) < orphanGrace {
				continue
			}
			if a.itemGone(id) {
				os.RemoveAll(filepath.Join(root, sh.Name(), id))
				removed++
			}
		}
	}
	if removed > 0 {
		log.Printf("removed %d orphaned blob directories", removed)
	}
}
