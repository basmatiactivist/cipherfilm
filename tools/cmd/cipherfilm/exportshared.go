package main

// `cipherfilm export --shared` (docs/SHARING.md WP8): after the account's own library, the albums and libraries other
// people share with it, read-only, each into FOLDER/Shared/<name>/. A share is exported only when it checks out as the
// apps check it (section 2.7): the owner's identity statement verifies, the owner's signing key is the one pinned in
// this export folder (trust on first use, kept in .cipherfilm-export/shared.json), the owner's signed roster verifies
// with it and is not older than one seen before, it names this account with its own fingerprint and the grant the
// server handed over, and the grant opens with the account's X-Wing key for exactly this share and epoch. Every photo's
// key and shared metadata must then open under the share's key; its original (orig = 1) or its preview (orig = 0) must
// authenticate under its item key. Anything else is refused and reported, never written.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/mldsa"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"cipherfilm-tools/internal/cfcrypto"
	"cipherfilm-tools/internal/layout"
)

const (
	maxShares       = 10_000
	maxShareB64     = 4 * (maxRosterLen + 2) / 3 // the longest field of a share entry (the roster), as base64
	maxPreviewCT    = 4 << 20                    // the server keeps previews up to 3 MiB
	sharedStateName = "shared.json"
	sharedDoneName  = "shared-done.jsonl"
	maxEpoch        = 1<<31 - 1
)

var sharedKeyRe = regexp.MustCompile(`^[0-9a-f]{32}/[0-9a-f]{32}$`)

// errKeyChanged is what a share whose owner's key differs from the pinned one gets, in the apps' words.
const errKeyChanged = "the sharing key changed; verify encryption in the app"

type shareOwner struct {
	UserID      string `json:"user_id"`
	Email       string `json:"email"`
	SigPubkey   string `json:"sig_pubkey"`
	IdentitySig string `json:"identity_sig"`
	Pubkey      string `json:"pubkey"`
	KEMPubkey   string `json:"kem_pubkey"`
}

type shareEntry struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	State     string     `json:"state"`
	Owner     shareOwner `json:"owner"`
	Epoch     int64      `json:"epoch"`
	NameEnc   string     `json:"name_enc"`
	Key       string     `json:"key"`
	Roster    string     `json:"roster"`
	RosterSig string     `json:"roster_sig"`
}

type sharedRow struct {
	ID      string `json:"id"`
	Size    int64  `json:"size"`
	Count   int64  `json:"segment_count"`
	Created int64  `json:"created_at"`
	KeyWrap string `json:"key_wrap"`
	MetaEnc string `json:"meta_enc"`
	Orig    bool   `json:"orig"`
}

// ---- the pins (.cipherfilm-export/shared.json) ----

type sharedPin struct {
	Email string `json:"e"` // normalised
	Key   string `json:"k"` // sig_pubkey, base64url
	At    int64  `json:"at"`
}

type sharedState struct {
	Pins      map[string]sharedPin `json:"pins"`                 // owner user id → the key first seen
	Seq       map[string]uint64    `json:"seq"`                  // share id → highest roster seq accepted
	Dirs      map[string]string    `json:"dirs"`                 // share id → its folder, relative to --out
	ContactsV int64                `json:"contacts_v,omitempty"` // the highest version of the account's contacts seen
}

var errSharedState = errors.New("the export's notes on shared albums (" + privDirName + "/" + sharedStateName +
	") are unreadable; nothing shared is exported. Delete that file only if you are sure this folder is yours: the next run then trusts every owner's key afresh")

// loadSharedState reads the pins. A missing file is a first use; one that is there but doesn't read is refused (as
// the apps refuse a contacts list that doesn't open), so damage can't turn into a silent fresh start.
func loadSharedState(priv, out string) (*sharedState, error) {
	s := &sharedState{Pins: map[string]sharedPin{}, Seq: map[string]uint64{}, Dirs: map[string]string{}}
	f, err := os.OpenFile(filepath.Join(priv, sharedStateName), os.O_RDONLY|noFollow, 0)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, errSharedState
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return nil, errSharedState
	}
	b, err := io.ReadAll(io.LimitReader(f, 64<<20))
	if err != nil || json.Unmarshal(b, s) != nil {
		return nil, errSharedState
	}
	if s.Pins == nil {
		s.Pins = map[string]sharedPin{}
	}
	if s.Seq == nil {
		s.Seq = map[string]uint64{}
	}
	if s.Dirs == nil {
		s.Dirs = map[string]string{}
	}
	for id, p := range s.Pins {
		k, err := cfcrypto.B64.DecodeString(p.Key)
		if !idRe.MatchString(id) || err != nil || len(k) != sigPubkeyLen || p.Email == "" || cfcrypto.NormEmail(p.Email) != p.Email {
			return nil, errSharedState
		}
	}
	for id := range s.Seq {
		if !idRe.MatchString(id) {
			return nil, errSharedState
		}
	}
	for id, d := range s.Dirs {
		if !idRe.MatchString(id) || !sharedDirOK(out, d) {
			return nil, errSharedState
		}
	}
	return s, nil
}

// sharedDirOK: Shared/<one name>, a clean relative path inside out.
func sharedDirOK(out, d string) bool {
	return d != "" && !filepath.IsAbs(d) && filepath.Clean(d) == d && filepath.Dir(d) == "Shared" &&
		filepath.Base(d) != ".." && within(out, filepath.Join(out, d))
}

func (s *sharedState) save(priv string) error {
	b, err := json.Marshal(s)
	if err != nil {
		return err
	}
	path := filepath.Join(priv, sharedStateName)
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
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	f.Close()
	return os.Rename(tmp, path)
}

// checkOwnerPin pins an owner at first sight and refuses a key other than the pinned one, under the owner's user id
// or under their e-mail pinned for another user id. The owner's key is already known to sign their identity statement.
func (s *sharedState) checkOwnerPin(userID, email string, sigPubkey []byte, now time.Time) error {
	k := cfcrypto.B64.EncodeToString(sigPubkey)
	email = cfcrypto.NormEmail(email)
	for id, p := range s.Pins {
		if id != userID && p.Email == email {
			return errors.New(errKeyChanged + " (this e-mail address was first seen with another account)")
		}
	}
	if p, ok := s.Pins[userID]; ok {
		if p.Key != k {
			return errors.New(errKeyChanged)
		}
		if p.Email != email { // the same key signs the new address: the account changed its e-mail
			p.Email = email
			s.Pins[userID] = p
		}
		return nil
	}
	s.Pins[userID] = sharedPin{Email: email, Key: k, At: now.Unix()}
	return nil
}

// loadContacts opens the account's contacts document. One that doesn't open, or is older than one this export folder
// saw, stops the shared export (as the apps stop sharing). A missing one is nil: then no joined share is trusted
// (an account that accepted a share always has one, the apps write it first), so a server that withholds it gets no
// fresh first use here either.
func (x *exporter) loadContacts(ctx context.Context, master []byte, selfID string, st *sharedState) (*contactsDoc, error) {
	var blob struct {
		DataEnc string `json:"data_enc"`
	}
	err := x.c.do(ctx, "GET", "/api/me/blobs/contacts", nil, &blob)
	var he *httpError
	if errors.As(err, &he) && he.Status == http.StatusNotFound {
		if st.ContactsV > 0 {
			return nil, errors.New("the account's list of pinned keys (its contacts) is missing, though this export folder saw it before; nothing shared is exported")
		}
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	raw, err := cfcrypto.B64.DecodeString(blob.DataEnc)
	if err != nil || len(raw) > 64<<20 {
		return nil, errors.New("the account's list of pinned keys (its contacts) doesn't open; nothing shared is exported")
	}
	d, err := decryptContacts(raw, master, selfID, st.ContactsV)
	if err != nil {
		return nil, fmt.Errorf("the account's list of pinned keys (its contacts) doesn't open (%v); nothing shared is exported", err)
	}
	st.ContactsV = max(st.ContactsV, d.V)
	return d, nil
}

// checkContactPin: the owner is pinned in the account's contacts, with this key, and the key wasn't removed since.
func checkContactPin(contacts *contactsDoc, userID string, sigPubkey []byte) error {
	if contacts == nil {
		return errors.New("the account's list of pinned keys (its contacts) is missing; open your shared albums in the app once")
	}
	k := cfcrypto.B64.EncodeToString(sigPubkey)
	c, ok := contacts.C[userID]
	if !ok {
		if _, removed := contacts.D[userID][k]; removed {
			return errors.New(errKeyChanged)
		}
		return errors.New("not among the people your account pinned; open the shared album in the app first")
	}
	if c.K != k {
		return errors.New(errKeyChanged)
	}
	return nil
}

// ownSigPubkey computes the account's signing key from its master key (docs/SHARING.md section 2.2): a device never
// takes its own key from the server.
func ownSigPubkey(master []byte) ([]byte, error) {
	ed := ed25519.NewKeyFromSeed(cfcrypto.Derive(master, "SIGNED25", 1)).Public().(ed25519.PublicKey)
	ml, err := mldsa.NewPrivateKey(mldsa.MLDSA44(), cfcrypto.Derive(master, "SIGNMLDS", 1))
	if err != nil {
		return nil, err
	}
	out := append([]byte{sigVersion}, ed...)
	return append(out, ml.PublicKey().Bytes()...), nil
}

// ---- the export ----

type sharedResult struct {
	shares, refused    int
	photos, fresh, own int
	inside             int // motion photo videos left out: each is inside its photo's file
	failedItems        int
	fatal              error
	interrupted        bool
}

func (r *sharedResult) summary(w io.Writer, out string) {
	fmt.Fprintf(w, "Shared with you: %d shared albums and libraries exported, %d refused; %d photos in them (%d new).",
		r.shares, r.refused, r.photos, r.fresh)
	if r.own > 0 {
		fmt.Fprintf(w, " %d of their photos are your own and are in Library/.", r.own)
	}
	if r.inside > 0 {
		fmt.Fprintf(w, " Left out %d motion photo videos: each is inside its photo's file.", r.inside)
	}
	fmt.Fprintln(w)
	if r.shares > 0 {
		fmt.Fprintf(w, "Shared albums in %s.\n", filepath.Join(out, "Shared"))
	}
}

// openedShare is a share that checked out.
type openedShare struct {
	e     shareEntry
	key   []byte
	epoch uint32
	dir   string
	rows  []sharedRow
}

// exportShared exports the shares the account joined. own holds the ids of the account's own items (they are in
// Library/ already and are not written again). Failures go to fail; a refused share counts as a failure too.
func (x *exporter) exportShared(ctx context.Context, parallel int, master []byte, selfID string, own map[string]bool,
	listed *int64, fail func(id, why string)) *sharedResult {
	res := &sharedResult{}
	refuse := func(what, why string) { fail(what, why); res.refused++ }
	if !idRe.MatchString(selfID) {
		fail("shared albums", "the server reported an unexpected account id")
		return res
	}
	st, err := loadSharedState(x.priv, x.out)
	if err != nil {
		fail("shared albums", err.Error())
		return res
	}
	sman, err := openManifestFile(x.out, filepath.Join(x.priv, sharedDoneName), sharedKeyRe)
	if err != nil {
		fail("shared albums", "the export's notes: "+err.Error())
		return res
	}
	defer sman.close()
	selfPK, err := ownSigPubkey(master)
	if err != nil {
		fail("shared albums", err.Error())
		return res
	}
	selfFP, _ := sigFingerprint(selfPK)
	xk, err := cfcrypto.NewXWingKey(cfcrypto.KEMSeed(master))
	if err != nil {
		fail("shared albums", err.Error())
		return res
	}

	fmt.Fprintln(x.log, "Reading what is shared with you…")
	// the account's own pins (its contacts document, docs/SHARING.md section 2.6): the keys of the people it shares with,
	// as the apps pinned and verified them, and the newest roster seen per share
	contacts, err := x.loadContacts(ctx, master, selfID, st)
	if err != nil {
		if errors.Is(err, errSignIn) {
			res.fatal = err
		} else {
			fail("shared albums", err.Error())
		}
		return res
	}
	var list struct {
		Shares []shareEntry `json:"shares"`
	}
	if err := x.c.do(ctx, "GET", "/api/shares", nil, &list); err != nil {
		if errors.Is(err, errSignIn) {
			res.fatal = err
		} else {
			fail("shared albums", err.Error())
		}
		return res
	}
	if len(list.Shares) > maxShares {
		fail("shared albums", "the server lists more shares than an account can have")
		return res
	}
	sort.SliceStable(list.Shares, func(i, j int) bool { return list.Shares[i].ID < list.Shares[j].ID })

	// the folders: those of earlier runs stay; a new share's folder is not one of them nor anything already there
	usedDirs := map[string]bool{}
	for _, d := range st.Dirs {
		usedDirs[layout.NameKey(d)] = true
	}
	seenShare := map[string]bool{}
	var opened []*openedShare
	defer func() {
		for _, s := range opened {
			clear(s.key)
		}
	}()
	for _, e := range list.Shares {
		if e.State != "joined" || (e.Kind != "album" && e.Kind != "partner") {
			continue // an invitation not accepted, a share of the account's own, a selection (shared by link only)
		}
		if !idRe.MatchString(e.ID) {
			refuse("shared album", "unexpected share id")
			continue
		}
		if seenShare[e.ID] {
			continue
		}
		seenShare[e.ID] = true
		s, err := openShare(e, st, contacts, selfID, selfFP, xk, time.Now())
		// a new pin and the roster's seq are kept at once, so a later run compares with them
		if serr := st.save(x.priv); serr != nil {
			if s != nil {
				clear(s.key)
			}
			fail("shared albums", "could not keep the notes on shared albums: "+serr.Error())
			return res
		}
		if err != nil {
			refuse("shared album "+e.ID, err.Error())
			continue
		}
		name, err := s.folderName(e)
		if err != nil {
			clear(s.key)
			refuse("shared album "+e.ID, err.Error())
			continue
		}
		if d, ok := st.Dirs[e.ID]; ok {
			s.dir = d
		} else {
			s.dir = layout.FreeName(filepath.Join("Shared", name), e.ID, usedDirs, func(r string) bool { return exists(filepath.Join(x.out, r)) })
			st.Dirs[e.ID] = s.dir
			if err := st.save(x.priv); err != nil {
				clear(s.key)
				fail("shared albums", "could not keep the notes on shared albums: "+err.Error())
				return res
			}
		}
		if !sharedDirOK(x.out, s.dir) {
			clear(s.key)
			refuse("shared album "+clean(name), "unexpected folder name")
			continue
		}
		if err := mkdirUnder(x.out, s.dir); err != nil {
			clear(s.key)
			refuse("shared album "+clean(name), err.Error())
			continue
		}
		rows, err := x.listShareRows(ctx, e.ID, listed)
		if err != nil {
			clear(s.key)
			if errors.Is(err, errSignIn) {
				res.fatal = err
				return res
			}
			refuse("shared album "+clean(name), err.Error())
			continue
		}
		s.rows = rows
		opened = append(opened, s)
	}

	// the photos
	used := map[string]bool{}
	for _, d := range sman.entries {
		used[layout.NameKey(d.Path)] = true
	}
	var todo []*exportItem
	var need int64
	failItem := func(s *openedShare, id, why string) {
		fail(clean(filepath.Base(s.dir))+": "+id, why)
		res.failedItems++
	}
	for _, s := range opened {
		res.shares++
		seenRow := map[string]bool{}
		var items []*exportItem
		for _, r := range s.rows {
			if seenRow[r.ID] {
				continue
			}
			e, err := openSharedRow(s, r)
			if err != nil {
				id := r.ID
				if !idRe.MatchString(id) {
					id = "(an entry with an unexpected id)"
				}
				failItem(s, id, err.Error())
				continue
			}
			seenRow[r.ID] = true
			if own[r.ID] { // the account's own photo: in Library/ already
				clear(e.key)
				res.own++
				continue
			}
			items = append(items, e)
		}
		// motion photos as in the account's own export (docs/MOTION.md): a Live Photo's MOV goes next to its photo,
		// a video cut out of a motion photo is left out where the photo's original (which holds it) is written; next
		// to the photo's preview it is written like a MOV, as nothing else holds it
		inside := linkMotion(items)
		ordered := make([]*exportItem, 0, len(items))
		skipped := map[string]bool{}
		for _, e := range items {
			if inside[e.ID] {
				if p := photoOf(items, e.motionOf); p != nil && p.preview {
					e.pairOf = p
				} else {
					clear(e.key)
					skipped[e.ID] = true
					res.inside++
					continue
				}
			}
			if e.pairOf == nil {
				ordered = append(ordered, e)
			}
		}
		for _, e := range items {
			if e.pairOf != nil && !skipped[e.ID] {
				ordered = append(ordered, e)
			}
		}
		for _, e := range ordered {
			res.photos++
			e.man, e.doneKey = sman, s.e.ID+"/"+e.ID
			if d, ok := sman.get(e.doneKey); ok {
				// written before: kept if it is still there (an original also when only the preview is given out now),
				// written again at its place if it was deleted. A photo written as its preview before and given out
				// whole now gets its original as well, next to it.
				fi, err := os.Lstat(filepath.Join(x.out, d.Path))
				if err == nil && fi.Mode().IsRegular() && fi.Size() == d.Size && (d.Preview == e.preview || !d.Preview) {
					e.rel = d.Path // where a MOV after it is named from
					clear(e.key)
					continue
				}
				if err != nil && d.Preview == e.preview && filepath.Dir(d.Path) == s.dir {
					e.rel = d.Path
				}
			}
			if e.rel == "" {
				want := filepath.Join(s.dir, sharedFileName(e))
				if p := e.pairOf; p != nil && p.rel != "" {
					want = sharedPairName(p.rel, e)
				}
				e.rel = layout.FreeName(want, e.ID, used, func(r string) bool { return exists(filepath.Join(x.out, r)) })
			}
			if !within(x.out, filepath.Join(x.out, e.rel)) || filepath.Dir(e.rel) != s.dir {
				clear(e.key)
				failItem(s, e.ID, "unexpected output path")
				continue
			}
			todo = append(todo, e)
			if !e.preview {
				need += e.Size
			}
		}
		s.rows = nil
	}
	defer func() {
		for _, e := range todo {
			clear(e.key)
		}
	}()
	if len(todo) > 0 {
		fmt.Fprintf(x.log, "%d new photos shared with you to download (%s and previews).\n", len(todo), human(float64(need)))
	}
	res.fatal, res.interrupted = x.downloadAll(ctx, todo, parallel, need, func(*exportItem) { res.fresh++ },
		func(e *exportItem, err error) {
			fail(e.rel, err.Error())
			res.failedItems++
		})
	return res
}

// openShare checks a share as a member's device does (docs/SHARING.md section 2.7) and opens its key.
func openShare(e shareEntry, st *sharedState, contacts *contactsDoc, selfID string, selfFP []byte, xk *cfcrypto.XWingKey, now time.Time) (*openedShare, error) {
	if e.Epoch < 1 || e.Epoch > maxEpoch {
		return nil, errors.New("unexpected epoch")
	}
	epoch := uint32(e.Epoch)
	for _, f := range []string{e.Owner.SigPubkey, e.Owner.IdentitySig, e.Owner.Pubkey, e.Owner.KEMPubkey, e.NameEnc, e.Key, e.Roster, e.RosterSig} {
		if len(f) > maxShareB64 {
			return nil, errors.New("the server sent an oversized field")
		}
	}
	o := e.Owner
	if !idRe.MatchString(o.UserID) || o.UserID == selfID {
		return nil, errors.New("unexpected owner")
	}
	dec := func(s string) []byte {
		b, _ := cfcrypto.B64.DecodeString(s)
		return b
	}
	sigPK, idSig, pub, kem := dec(o.SigPubkey), dec(o.IdentitySig), dec(o.Pubkey), dec(o.KEMPubkey)
	// 1. the owner: the identity statement verifies under the key next to it, and that key is the pinned one
	p, err := identityPayload(o.UserID, o.Email, sigPK, pub, kem)
	if err != nil || !verifySig(sigPK, sigLabelID, p, idSig) {
		return nil, errors.New("the owner's identity statement doesn't verify")
	}
	// the account's pin: an app pinned the owner when it accepted the share (an owner the account never pinned is not
	// one it accepted a share from), and a key other than the pinned one, or one removed since, is a changed key
	if err := checkContactPin(contacts, o.UserID, sigPK); err != nil {
		return nil, fmt.Errorf("owner %s: %w", cfcrypto.NormEmail(o.Email), err)
	}
	if err := st.checkOwnerPin(o.UserID, o.Email, sigPK, now); err != nil {
		return nil, fmt.Errorf("owner %s: %w", cfcrypto.NormEmail(o.Email), err)
	}
	// 2. the roster, signed with the pinned key, not older than seen (here or by the account's apps), naming this
	// account with its key and grant
	roster, sig, grant, nameEnc := dec(e.Roster), dec(e.RosterSig), dec(e.Key), dec(e.NameEnc)
	floor := max(st.Seq[e.ID], contacts.R[e.ID])
	r, _, err := checkShareRoster(roster, sig, sigPK, e.ID, o.UserID, epoch, floor, selfID, selfFP, grant, nameEnc)
	if err != nil {
		return nil, fmt.Errorf("its signed list of members doesn't check out: %v", err)
	}
	want := map[string]byte{"album": kindAlbum, "partner": kindPartner}[e.Kind]
	if r.Kind != want {
		return nil, errors.New("its signed list of members is for another kind of share")
	}
	if r.Seq > st.Seq[e.ID] || floor > st.Seq[e.ID] {
		st.Seq[e.ID] = max(r.Seq, floor)
	}
	// 3. the grant: for this account, this share and this epoch
	k, err := openGrant(grant, xk, e.ID, selfID, epoch)
	if err != nil {
		return nil, errors.New("its key could not be opened (not for this account, share or epoch)")
	}
	return &openedShare{e: e, key: k, epoch: epoch}, nil
}

// folderName is the share's name as a folder name: its decrypted name for an album, "<owner> library" for a partner
// share (the owner's e-mail from the verified identity statement).
func (s *openedShare) folderName(e shareEntry) (string, error) {
	blob, _ := cfcrypto.B64.DecodeString(e.NameEnc)
	name, err := decryptShareName(blob, s.key, e.ID, s.epoch)
	if err != nil {
		return "", errors.New("its name could not be verified")
	}
	if e.Kind == "partner" {
		name = cfcrypto.NormEmail(e.Owner.Email) + " library"
	}
	return layout.SafeName(name, e.ID), nil
}

// listShareRows reads every page of the share's photos, with the bounds of listAll.
func (x *exporter) listShareRows(ctx context.Context, shareID string, kept *int64) ([]sharedRow, error) {
	var out []sharedRow
	seen := map[string]bool{}
	next := ""
	for page := 0; ; page++ {
		if page >= maxListPages {
			return nil, errors.New("the server's list of its photos does not end")
		}
		p := "/api/shares/" + shareID + "/items"
		if next != "" {
			p += "?after=" + url.QueryEscape(next)
		}
		var l struct {
			Items []sharedRow `json:"items"`
			Next  string      `json:"next"`
		}
		if err := x.c.do(ctx, "GET", p, nil, &l); err != nil {
			return nil, err
		}
		for _, r := range l.Items {
			if len(r.ID) > 32 {
				r.ID = "-"
			}
			if len(r.KeyWrap) > maxWrappedLen {
				r.KeyWrap = ""
			}
			if len(r.MetaEnc) > maxMetaEncLen {
				r.MetaEnc = ""
			}
			if *kept += int64(len(r.ID)+len(r.KeyWrap)+len(r.MetaEnc)) + recordOverhead; *kept > maxListBytes {
				return nil, errors.New("the server's list of its photos is larger than any library's")
			}
			out = append(out, r)
		}
		if len(out) > maxListItems {
			return nil, errors.New("the server lists more photos than any library holds")
		}
		if l.Next == "" {
			return out, nil
		}
		if seen[l.Next] || len(l.Items) == 0 || len(l.Next) > 128 {
			return nil, errors.New("the server's list of its photos does not end")
		}
		seen[l.Next] = true
		next = l.Next
	}
}

// openSharedRow opens a row's item key under the share's key and its shared metadata under the item key.
func openSharedRow(s *openedShare, r sharedRow) (*exportItem, error) {
	switch {
	case !idRe.MatchString(r.ID):
		return nil, errors.New("unexpected item id")
	case r.Orig && (r.Size < 0 || r.Size > maxFileBytes):
		return nil, errors.New("implausible size")
	case r.Orig && r.Count != cfcrypto.SegmentCount(r.Size):
		return nil, errors.New("the number of parts does not match the size")
	case r.KeyWrap == "":
		return nil, errors.New("missing key")
	case r.MetaEnc == "":
		return nil, errors.New("missing metadata")
	}
	wk, err := cfcrypto.B64.DecodeString(r.KeyWrap)
	if err != nil {
		return nil, errors.New("missing key")
	}
	ik, err := unwrapShareItemKey(wk, s.key, s.e.ID, s.epoch, r.ID)
	if err != nil {
		return nil, errors.New("its key could not be verified")
	}
	mb, err := cfcrypto.B64.DecodeString(r.MetaEnc)
	if err != nil {
		clear(ik)
		return nil, errors.New("missing metadata")
	}
	m, err := decryptSharedMeta(mb, ik, s.e.ID, r.ID)
	if err != nil {
		clear(ik)
		return nil, errors.New("its metadata could not be verified")
	}
	var name string
	var capture, size any
	json.Unmarshal(m["name"], &name)
	json.Unmarshal(m["capture_ts"], &capture)
	json.Unmarshal(m["size"], &size)
	if r.Orig {
		if f, ok := size.(float64); ok && f != float64(r.Size) {
			clear(ik)
			return nil, errors.New("the size in its metadata does not match the server's")
		}
	}
	e := &exportItem{remoteItem: remoteItem{ID: r.ID, Size: r.Size, Count: r.Count, Created: r.Created}, key: ik, name: name,
		share: s.e.ID, preview: !r.Orig}
	// what kind it is and its motion photo links, as the account's own export reads them (openRecord)
	var mime string
	json.Unmarshal(m["mime"], &mime)
	e.kind = layout.KindOf(mime, name)
	var mo struct {
		ID   string `json:"id"`
		From string `json:"from"`
	}
	if json.Unmarshal(m["motion"], &mo) == nil && idRe.MatchString(mo.ID) && (mo.From == "file" || mo.From == "pair") {
		e.motionID, e.motionFrom = mo.ID, mo.From
	}
	var of string
	if json.Unmarshal(m["motion_of"], &of) == nil && idRe.MatchString(of) {
		e.motionOf = of
	}
	var ok bool
	if e.when, ok = msTime(capture); !ok || e.when.UnixMilli() <= 0 {
		e.when = time.Unix(max(0, min(r.Created, 253402300799)), 0)
	}
	return e, nil
}

// photoOf is the item with this id among items, or nil.
func photoOf(items []*exportItem, id string) *exportItem {
	for _, e := range items {
		if e.ID == id {
			return e
		}
	}
	return nil
}

// sharedPairName is where a shared Live Photo's MOV goes: next to its photo, under the photo's base name with the
// MOV's own extension (as sharedFileName allows it).
func sharedPairName(photoRel string, v *exportItem) string {
	ext := filepath.Ext(sharedFileName(v))
	base := filepath.Base(photoRel)
	base = strings.TrimSuffix(base, filepath.Ext(base))
	return filepath.Join(filepath.Dir(photoRel), base+ext)
}

// sharedFileName is a shared photo's file name: someone else chose it, so, as for a sealed item, only a photo or video
// type keeps its extension (else ".bin" is added); a preview is "<name without extension>.jpg".
func sharedFileName(e *exportItem) string {
	n := layout.SafeName(e.name, e.ID)
	if !e.preview {
		return layout.SealedName(n)
	}
	base := strings.TrimSuffix(n, filepath.Ext(n))
	if strings.Trim(base, ". ") == "" {
		base = e.ID
	}
	return base + ".jpg"
}

// exportPreview downloads a shared photo's preview, opens it under its item key and writes it.
func (x *exporter) exportPreview(ctx context.Context, e *exportItem) error {
	b := &capped{max: maxPreviewCT}
	if err := x.c.do(ctx, "GET", e.src()+"/preview", nil, b); err != nil {
		return fmt.Errorf("preview: %w", err)
	}
	plain, err := cfcrypto.Open(b.b, cfcrypto.Derive(e.key, "ITEMPREV", 0), "preview", e.ID)
	if err != nil || len(plain) == 0 {
		return errors.New("its preview failed verification")
	}
	part := filepath.Join(x.priv, "partial", e.share+"-"+e.ID+".preview")
	os.Remove(part)
	f, err := os.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL|noFollow, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, bytes.NewReader(plain)); err != nil {
		f.Close()
		os.Remove(part)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(part)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(part)
		return err
	}
	x.downloaded.Add(int64(len(plain)))
	if err := x.place(e, part, int64(len(plain))); err != nil {
		os.Remove(part)
		return err
	}
	return nil
}
