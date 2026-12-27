package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type uploader struct {
	c        *client
	master   []byte
	st       *state
	segments int // parts of one file in flight
	tmp      string
	allowDup bool
	log      io.Writer
	tty      bool // log is a terminal: messages first clear the progress line

	failMu sync.Mutex
	failed []string // "file: why" of every file that failed in this run

	dupMu sync.Mutex
	dups  map[string]bool // name NUL size NUL capture_ts of everything in the library (and claimed in this run)

	stats stats
}

type stats struct {
	total, done, skipped, dup, failed atomic.Int64
	motion                            atomic.Int64 // videos taken out of motion photos in this run
	bytesTotal, bytesDone             atomic.Int64 // plaintext bytes of the files still to upload in this run
}

func dupKey(name string, size, capture int64) string {
	return name + "\x00" + strconv.FormatInt(size, 10) + "\x00" + strconv.FormatInt(capture, 10)
}

type listPage struct {
	Items []struct {
		ID             string `json:"id"`
		WrappedItemKey string `json:"wrapped_item_key"`
		MetaEnc        string `json:"meta_enc"`
	} `json:"items"`
	Next      string `json:"next"`
	QuotaLeft int64  `json:"quota_left"`
	Unlimited bool   `json:"unlimited"`
}

// loadLibrary decrypts the metadata of every item already on the server, for the duplicate check.
func (u *uploader) loadLibrary(ctx context.Context) (n int, quotaLeft int64, unlimited bool, err error) {
	u.dups = map[string]bool{}
	keys := newKeyRing(u.master, u.c.wrappedPrivkey, u.c.email) // also opens items from the phone's background backup
	path := "/api/items"
	first := true
	for {
		var p listPage
		if err := u.c.do(ctx, "GET", path, nil, &p); err != nil {
			return n, 0, false, err
		}
		if first {
			quotaLeft, unlimited, first = p.QuotaLeft, p.Unlimited, false
		}
		for _, it := range p.Items {
			wk, err1 := b64.DecodeString(it.WrappedItemKey)
			me, err2 := b64.DecodeString(it.MetaEnc)
			if err1 != nil || err2 != nil {
				continue
			}
			ik, err := keys.itemKey(wk, it.ID)
			if err != nil {
				continue
			}
			raw, err := decryptMeta(me, ik, it.ID)
			if err != nil {
				continue
			}
			var m struct { // only what the duplicate check needs: a field it doesn't use, of whatever shape, never hides an item
				Name      string `json:"name"`
				Size      int64  `json:"size"`
				CaptureTS int64  `json:"capture_ts"`
			}
			if json.Unmarshal(raw, &m) == nil {
				u.dups[dupKey(m.Name, m.Size, m.CaptureTS)] = true
				n++
			}
		}
		if p.Next == "" {
			return n, quotaLeft, unlimited, nil
		}
		path = "/api/items?after=" + url.QueryEscape(p.Next)
	}
}

// claim reports whether the file is new, and if so reserves its key so a copy elsewhere in the folder is not
// uploaded twice in the same run.
func (u *uploader) claim(info *fileInfo) (key string, isNew bool) {
	u.dupMu.Lock()
	defer u.dupMu.Unlock()
	m := info.Meta
	for _, ts := range append([]int64{m.CaptureTS}, info.altCapture...) {
		if u.dups[dupKey(m.Name, m.Size, ts)] {
			return "", false
		}
	}
	key = dupKey(m.Name, m.Size, m.CaptureTS)
	u.dups[key] = true
	return key, true
}

func (u *uploader) unclaim(key string) {
	u.dupMu.Lock()
	delete(u.dups, key)
	u.dupMu.Unlock()
}

// idRe is the item id format of the server. An id is bound into the item key and used in paths later, so the uploader
// refuses to wrap a key for anything else.
var idRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

type uploadState struct {
	State    string  `json:"state"`
	Size     int64   `json:"size"`
	Count    int64   `json:"segment_count"`
	Received []int64 `json:"received"`
	HasThumb bool    `json:"has_thumb"`
	HasPrev  bool    `json:"has_preview"`
}

// pending is an upload whose item exists on the server (created now or in an earlier run) and is not finished yet.
type pending struct {
	f                    *localFile
	key                  string
	info                 *fileInfo
	counted              bool // one of the files of the folder (not the video taken out of a motion photo)
	count                int64
	id, wrapped          string
	itemKey              []byte
	received             map[int64]bool
	hasThumb, hasPreview bool
	claimed              string // the duplicate-check key reserved for it
}

// abandon gives up an upload begun but not finished in this run (it continues in the next one).
func (u *uploader) abandon(p *pending) {
	if p.claimed != "" {
		u.unclaim(p.claimed)
	}
	clear(p.itemKey)
}

func (u *uploader) skipped(f *localFile, counted bool) {
	if counted {
		u.stats.skipped.Add(1)
	}
	u.stats.bytesTotal.Add(-f.Size)
}

// settle handles the outcome of one file: nil, a failure that is noted and counted (the run goes on), or an error that
// ends the run, which is returned.
func (u *uploader) settle(ctx context.Context, f *localFile, err error) error {
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return ctx.Err()
	case errors.Is(err, errQuota) || errors.Is(err, errSignIn):
		return err
	}
	u.stats.failed.Add(1)
	u.failMu.Lock()
	u.failed = append(u.failed, fmt.Sprintf("%s: %v", f.Rel, err))
	u.failMu.Unlock()
	u.note("failed: %s: %v", f.Rel, err)
	return nil
}

// uploadOne uploads one file on its own; safe to repeat after an interruption.
func (u *uploader) uploadOne(ctx context.Context, f *localFile) error {
	return u.uploadUnit(ctx, unit{f: f})
}

// uploadUnit uploads a file, with the moving part of a motion photo (taken out of the photo's file) or the MOV of a
// Live Photo: both items are created first, the video is finished first (naming its photo), then the photo (naming the
// video). If the video fails, the photo is still finished, without the link. It returns only errors that end the run;
// other failures are noted and counted. Safe to repeat after an interruption: a part finished earlier is not sent again.
func (u *uploader) uploadUnit(ctx context.Context, un unit) error {
	f, mov := un.f, un.mov
	alone := func() error { // the MOV of a photo that is not uploaded now
		if mov == nil {
			return nil
		}
		_, _, err := u.uploadPart(ctx, mov, mov.key(), "", true, true)
		return u.settle(ctx, mov, err)
	}
	key := f.key()
	if e, ok := u.st.get(key); ok && e.Done {
		u.skipped(f, true)
		return alone() // its photo was finished earlier: linked then, or not at all
	}
	p, err := u.begin(ctx, f, key, readInfo(f), true, true)
	if err != nil {
		if fatal := u.settle(ctx, f, err); fatal != nil {
			return fatal
		}
		if mov != nil {
			return u.settle(ctx, mov, errors.New("not uploaded, as its photo failed; run again to retry both"))
		}
		return nil
	}
	if p == nil { // finished earlier, or already in the library
		return alone()
	}
	var link *motionRef
	var vid string
	var linked bool
	if mov != nil {
		vid, linked, err = u.uploadPart(ctx, mov, mov.key(), p.id, true, true)
		if ctx.Err() != nil {
			u.abandon(p)
			return ctx.Err()
		}
		if errors.Is(err, errQuota) || errors.Is(err, errSignIn) {
			u.abandon(p)
			return err
		}
		if err != nil {
			u.settle(ctx, mov, err)
			u.note("note: %s is uploaded without its Live Photo video", f.Rel)
		}
		if linked {
			link = &motionRef{ID: vid, From: "pair"}
		}
	} else if f.Kind == "image" && isLivePhotoStill(f) {
		vid, linked, err = u.uploadEmbedded(ctx, f, p.id)
		if ctx.Err() != nil {
			u.abandon(p)
			return ctx.Err()
		}
		if errors.Is(err, errQuota) || errors.Is(err, errSignIn) {
			u.abandon(p)
			return err
		}
		if err != nil {
			u.note("note: the motion photo video of %s could not be uploaded (%v); the photo is uploaded without it", f.Rel, err)
		}
		if linked {
			link = &motionRef{ID: vid, From: "file"}
		}
	}
	return u.settle(ctx, f, u.finish(ctx, p, "", link))
}

// uploadEmbedded takes the video out of a motion photo's file, if it holds one, and uploads it as its own item that
// names the photo. It returns the video's item id and whether it is linked to the photo.
func (u *uploader) uploadEmbedded(ctx context.Context, f *localFile, photoID string) (string, bool, error) {
	key := f.key() + "\x00motion"
	if e, ok := u.st.get(key); ok && e.Done {
		return e.ID, idRe.MatchString(e.ID) && e.Of == photoID, nil
	}
	h, err := os.Open(f.Path)
	if err != nil {
		return "", false, nil
	}
	start, end, ok := safeEmbedded(h, f.Size)
	if !ok {
		h.Close()
		return "", false, nil
	}
	dir, err := os.MkdirTemp(u.tmp, "m-")
	if err != nil {
		h.Close()
		return "", false, err
	}
	defer os.RemoveAll(dir)
	name := strings.TrimSuffix(f.Name, filepath.Ext(f.Name)) + ".mp4"
	path := filepath.Join(dir, "motion.mp4")
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err == nil {
		_, err = io.Copy(out, io.NewSectionReader(h, start, end-start))
		if cerr := out.Close(); err == nil {
			err = cerr
		}
	}
	h.Close()
	if err != nil {
		return "", false, err
	}
	os.Chtimes(path, f.MTime, f.MTime)
	vf := &localFile{Path: path, Rel: f.Rel + " (motion photo video)", Name: name, Size: end - start, MTime: f.MTime, Mime: "video/mp4", Kind: "video"}
	u.stats.bytesTotal.Add(vf.Size)
	id, linked, err := u.uploadPart(ctx, vf, key, photoID, false, false)
	if err == nil && linked {
		u.stats.motion.Add(1)
	}
	return id, linked, err
}

// safeEmbedded is findEmbeddedVideo for an untrusted file: a parser bug ends as "no motion photo".
func safeEmbedded(r io.ReaderAt, size int64) (start, end int64, ok bool) {
	defer func() {
		if recover() != nil {
			start, end, ok = 0, 0, false
		}
	}()
	return findEmbeddedVideo(r, size)
}

// uploadPart uploads a file on its own (of == "") or as the moving part of the photo whose item id is of. It returns
// the item's id and whether its metadata names that photo.
func (u *uploader) uploadPart(ctx context.Context, f *localFile, key, of string, counted, checkDup bool) (string, bool, error) {
	if e, ok := u.st.get(key); ok && e.Done {
		u.skipped(f, counted)
		return e.ID, of != "" && idRe.MatchString(e.ID) && e.Of == of, nil
	}
	p, err := u.begin(ctx, f, key, readInfo(f), counted, checkDup)
	if err != nil || p == nil {
		if p == nil && err == nil {
			if e, ok := u.st.get(key); ok && e.Done { // finished in an earlier run that stopped before noting it
				return e.ID, of != "" && idRe.MatchString(e.ID) && e.Of == of, nil
			}
		}
		return "", false, err
	}
	id := p.id
	if err := u.finish(ctx, p, of, nil); err != nil {
		return "", false, err
	}
	return id, of != "", nil
}

// begin checks whether a file is to be uploaded (not finished earlier, not already in the library) and makes sure its
// item exists: the one of an earlier, stopped run if the server still has it, else a new one. It returns nil when
// there is nothing to upload.
func (u *uploader) begin(ctx context.Context, f *localFile, key string, info *fileInfo, counted, checkDup bool) (*pending, error) {
	resume, hasResume := u.st.get(key)
	p := &pending{f: f, key: key, info: info, counted: counted, count: segmentCount(f.Size), received: map[int64]bool{}}
	if checkDup && !u.allowDup && !hasResume {
		claimed, isNew := u.claim(info)
		if !isNew {
			if counted {
				u.stats.dup.Add(1)
			}
			u.stats.bytesTotal.Add(-f.Size)
			return nil, nil
		}
		p.claimed = claimed
	}
	fail := func(err error) (*pending, error) {
		u.abandon(p) // let a copy elsewhere in the folder try instead
		return nil, err
	}
	if hasResume && idRe.MatchString(resume.ID) {
		var us uploadState
		err := u.c.do(ctx, "GET", "/api/items/"+resume.ID+"/upload", nil, &us)
		var he *httpError
		switch {
		case err == nil && us.State == "ready":
			// finalized, but the run stopped before it noted that
			u.st.put(stateEntry{Key: key, ID: resume.ID, Done: true, Of: resume.Of})
			u.skipped(f, counted)
			return nil, nil
		case err == nil && us.State == "uploading" && us.Size == f.Size && us.Count == p.count:
			wk, err := b64.DecodeString(resume.Wrapped)
			var ik []byte
			if err == nil {
				ik, err = unwrapItemKey(wk, u.master, resume.ID)
			}
			if err == nil {
				p.id, p.wrapped, p.itemKey = resume.ID, resume.Wrapped, ik
				for _, n := range us.Received {
					p.received[n] = true
				}
				p.hasThumb, p.hasPreview = us.HasThumb, us.HasPrev
			}
		case errors.As(err, &he) && he.Status == 404:
			// the server dropped it (unfinished uploads are removed after two days): start over
		case err != nil:
			return fail(err)
		}
	}
	if p.id == "" {
		var created struct {
			ID string `json:"id"`
		}
		if err := u.c.do(ctx, "POST", "/api/items", map[string]any{"kind": f.Kind, "size": f.Size, "segment_count": p.count}, &created); err != nil {
			var he *httpError
			if errors.As(err, &he) && he.Status == 429 {
				return fail(errors.New("the server has too many unfinished uploads for this account; finish or cancel them in the web app (or wait two days), then run this again"))
			}
			return fail(err)
		}
		if !idRe.MatchString(created.ID) {
			return fail(errors.New("the server returned an unexpected item id"))
		}
		p.id = created.ID
		p.itemKey = randBytes(32)
		p.wrapped = b64.EncodeToString(wrapItemKey(p.itemKey, u.master, p.id))
		if err := u.st.put(stateEntry{Key: key, ID: p.id, Wrapped: p.wrapped}); err != nil {
			return fail(fmt.Errorf("could not write the resume file: %w", err))
		}
	}
	return p, nil
}

// finish sends the thumbnails and the parts the server doesn't have yet and finalizes the item, with motion_of (of) or
// motion (link) in its metadata when given.
func (u *uploader) finish(ctx context.Context, p *pending, of string, link *motionRef) (err error) {
	f, info, id, itemKey := p.f, p.info, p.id, p.itemKey
	defer clear(itemKey)
	defer func() {
		if err != nil && p.claimed != "" {
			u.unclaim(p.claimed) // let a copy elsewhere in the folder try instead
		}
	}()

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var thumbErr error
	var thumbWG sync.WaitGroup
	if !p.hasThumb || !p.hasPreview {
		thumbWG.Add(1)
		go func() {
			defer thumbWG.Done()
			t, err := makeThumbs(ctx, f, info, u.tmp)
			if err != nil {
				if ctx.Err() == nil {
					u.note("no thumbnail for %s: %v", f.Rel, err)
				}
				return
			}
			if !p.hasThumb {
				if err := u.c.do(ctx, "PUT", "/api/items/"+id+"/thumb", encryptThumb(t.thumb, itemKey, id), nil); err != nil {
					thumbErr = err
					return
				}
			}
			if !p.hasPreview {
				thumbErr = u.c.do(ctx, "PUT", "/api/items/"+id+"/preview", encryptPreview(t.preview, itemKey, id), nil)
			}
		}()
	} else if info.Meta.Width == 0 && f.Kind == "image" {
		if w, h := sipsSize(ctx, f.Path); w > 0 {
			if info.orientation >= 5 && info.orientation <= 8 {
				w, h = h, w
			}
			info.Meta.Width, info.Meta.Height = w, h
		}
	}

	var sentHere atomic.Int64 // this file's share of bytesDone, taken back out if it fails
	defer func() {
		if err != nil {
			u.stats.bytesDone.Add(-sentHere.Load())
			u.stats.bytesTotal.Add(-f.Size)
		}
	}()
	// the original's SHA-256 for the metadata (docs/CRYPTO.md), read alongside the parts: those go out several at a
	// time and out of order, and a resumed upload skips the ones the server has
	hashed := make(chan string, 1)
	go func() { hashed <- fileSHA256(ctx, f.Path, f.Size) }()
	if err := u.sendSegments(ctx, f, id, itemKey, p.count, p.received, &sentHere); err != nil {
		cancel()
		thumbWG.Wait()
		return err
	}
	info.Meta.SHA256 = <-hashed
	thumbWG.Wait()
	if thumbErr != nil {
		if errors.Is(thumbErr, errQuota) {
			return thumbErr
		}
		u.note("thumbnail upload failed for %s: %v", f.Rel, thumbErr)
	}
	info.Meta.MotionOf, info.Meta.Motion = of, link
	metaJSON, err := json.Marshal(info.Meta)
	if err != nil {
		return err
	}
	if of != "" {
		// noted before the finalize, so a run that stops right after it still knows which photo the video names
		if err := u.st.put(stateEntry{Key: p.key, ID: id, Wrapped: p.wrapped, Of: of}); err != nil {
			return fmt.Errorf("could not write the resume file: %w", err)
		}
	}
	if err := u.c.do(ctx, "POST", "/api/items/"+id+"/finalize", map[string]string{
		"wrapped_item_key": p.wrapped, "meta_enc": b64.EncodeToString(encryptMeta(metaJSON, itemKey, id)),
	}, nil); err != nil {
		var he *httpError
		if !(errors.As(err, &he) && he.Status == 409 && strings.Contains(he.Msg, "already")) {
			return err
		}
	}
	u.st.put(stateEntry{Key: p.key, ID: id, Done: true, Of: of})
	if p.counted {
		u.stats.done.Add(1)
	}
	return nil
}

// sendSegments reads, encrypts and uploads the parts the server does not have yet, several at a time.
func (u *uploader) sendSegments(ctx context.Context, f *localFile, id string, itemKey []byte, count int64, received map[int64]bool, sentHere *atomic.Int64) error {
	h, err := os.Open(f.Path)
	if err != nil {
		return err
	}
	defer h.Close()
	if fi, err := h.Stat(); err != nil || fi.Size() != f.Size {
		return errors.New("the file changed while it was being uploaded")
	}
	for n := range received {
		if n >= 0 && n < count {
			u.stats.bytesDone.Add(segLen(f.Size, n))
			sentHere.Add(segLen(f.Size, n))
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	next := make(chan int64)
	go func() {
		defer close(next)
		for n := int64(0); n < count; n++ {
			if received[n] {
				continue
			}
			select {
			case next <- n:
			case <-ctx.Done():
				return
			}
		}
	}()
	var once sync.Once
	var first error
	var wg sync.WaitGroup
	for w := 0; w < u.segments; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range next {
				if err := u.sendSegment(ctx, h, f, id, itemKey, n, count, sentHere); err != nil {
					once.Do(func() { first = err; cancel() })
					return
				}
			}
		}()
	}
	wg.Wait()
	return first
}

// fileSHA256 is the file's SHA-256 in lowercase hex, or "" if it can't be read whole or isn't size bytes long.
func fileSHA256(ctx context.Context, path string, size int64) string {
	h, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer h.Close()
	sum := sha256.New()
	buf := make([]byte, 1<<20)
	var n int64
	for {
		if ctx.Err() != nil {
			return ""
		}
		k, err := h.Read(buf)
		sum.Write(buf[:k])
		n += int64(k)
		if err == io.EOF {
			break
		}
		if err != nil {
			return ""
		}
	}
	if n != size {
		return ""
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func segLen(total, n int64) int64 {
	if total == 0 {
		return 0
	}
	return segmentPlainLen(total, n)
}

func (u *uploader) sendSegment(ctx context.Context, h *os.File, f *localFile, id string, itemKey []byte, n, count int64, sentHere *atomic.Int64) error {
	l := segLen(f.Size, n)
	plain := make([]byte, l)
	if _, err := h.ReadAt(plain, n*segPlain); err != nil && !(errors.Is(err, io.EOF) && l == 0) {
		return fmt.Errorf("reading the file: %w", err)
	}
	ct, err := encryptSegment(itemKey, id, n, count, f.Size, plain)
	clear(plain)
	if err != nil {
		return err
	}
	if err := u.c.do(ctx, "PUT", fmt.Sprintf("/api/items/%s/segments/%d", id, n), ct, nil); err != nil {
		return err
	}
	u.stats.bytesDone.Add(l)
	sentHere.Add(l)
	return nil
}

// ---- progress ----

// note prints a message on a line of its own, above the progress line.
func (u *uploader) note(format string, args ...any) {
	msg := clean(fmt.Sprintf(format, args...))
	if u.tty {
		msg = "\r\033[K" + msg
	}
	fmt.Fprintln(u.log, msg)
}

func human(b float64) string {
	for _, u := range []string{"B", "KB", "MB", "GB"} {
		if b < 1000 || u == "GB" {
			if u == "B" {
				return fmt.Sprintf("%.0f %s", b, u)
			}
			return fmt.Sprintf("%.1f %s", b, u)
		}
		b /= 1000
	}
	return ""
}

func eta(d time.Duration) string {
	d = d.Round(time.Second)
	h, m, s := int(d.Hours()), int(d.Minutes())%60, int(d.Seconds())%60
	if h > 0 {
		return fmt.Sprintf("%dh%02dm", h, m)
	}
	return fmt.Sprintf("%dm%02ds", m, s)
}

// progress prints one line every second on a terminal (every 30 s otherwise) until stop is closed. The speed is
// the average over the last 20 seconds of bytes actually sent.
func (u *uploader) progress(stop <-chan struct{}, tty bool) {
	type sample struct {
		t time.Time
		b int64
	}
	var win []sample
	every := time.Second
	if !tty {
		every = 30 * time.Second
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	lastPrint := time.Time{}
	for {
		select {
		case <-stop:
			return
		case now := <-tick.C:
			win = append(win, sample{now, u.c.sent.Load()})
			for len(win) > 21 {
				win = win[1:]
			}
			if now.Sub(lastPrint) < every {
				continue
			}
			lastPrint = now
			speed := 0.0
			if len(win) > 1 {
				a, b := win[0], win[len(win)-1]
				speed = float64(b.b-a.b) / b.t.Sub(a.t).Seconds()
			}
			s := &u.stats
			finished := s.done.Load() + s.skipped.Load() + s.dup.Load() + s.failed.Load()
			left := s.bytesTotal.Load() - s.bytesDone.Load()
			et := "--"
			if speed > 1000 && left > 0 {
				et = eta(time.Duration(float64(left) / speed * float64(time.Second)))
			}
			line := fmt.Sprintf("%d/%d files  %s of %s  %s/s  %s left", finished, s.total.Load(),
				human(float64(s.bytesDone.Load())), human(float64(s.bytesTotal.Load())), human(speed), et)
			if tty {
				fmt.Fprintf(u.log, "\r\033[K%s", line)
			} else {
				fmt.Fprintln(u.log, line)
			}
		}
	}
}
