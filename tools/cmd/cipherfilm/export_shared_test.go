package main

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha3"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"cipherfilm-tools/internal/cfcrypto"

	"golang.org/x/crypto/chacha20poly1305"
)

// `cipherfilm export --shared` against a fake server holding shares made with real keys: owners sign identity
// statements and rosters (Ed25519 + ML-DSA-44, as the apps do), grants are sealed with X-Wing to the account's key.
// The server then misbehaves in the ways a hostile one could.

type testOwner struct {
	master        []byte
	id, email     string
	edSk          ed25519.PrivateKey
	mlSk          *mldsa.PrivateKey
	sigPK, pub    []byte
	kem, identity []byte
}

func newTestOwner(t *testing.T, id, email string) *testOwner {
	t.Helper()
	o := &testOwner{master: cfcrypto.RandBytes(32), id: id, email: email}
	o.edSk = ed25519.NewKeyFromSeed(cfcrypto.Derive(o.master, "SIGNED25", 1))
	var err error
	if o.mlSk, err = mldsa.NewPrivateKey(mldsa.MLDSA44(), cfcrypto.Derive(o.master, "SIGNMLDS", 1)); err != nil {
		t.Fatal(err)
	}
	if o.sigPK, err = ownSigPubkey(o.master); err != nil {
		t.Fatal(err)
	}
	o.pub = cfcrypto.RandBytes(32)
	xk, err := cfcrypto.NewXWingKey(cfcrypto.KEMSeed(o.master))
	if err != nil {
		t.Fatal(err)
	}
	o.kem = xk.PublicKey()
	p, err := identityPayload(o.id, o.email, o.sigPK, o.pub, o.kem)
	if err != nil {
		t.Fatal(err)
	}
	o.identity = o.sign(t, sigLabelID, p)
	return o
}

func (o *testOwner) sign(t *testing.T, label string, payload []byte) []byte {
	t.Helper()
	m := append(append([]byte(label), 0), payload...)
	ml, err := o.mlSk.Sign(nil, m, &mldsa.Options{Context: sigContext})
	if err != nil {
		t.Fatal(err)
	}
	return append(append([]byte{sigVersion}, ed25519.Sign(o.edSk, m)...), ml...)
}

// xwingSeal is the apps' sealV3: X-Wing encapsulation to kemPK, then XChaCha20-Poly1305 with ad.
func xwingSeal(t *testing.T, pt, kemPK []byte, ad string) []byte {
	t.Helper()
	ek, err := mlkem.NewEncapsulationKey768(kemPK[:1184])
	if err != nil {
		t.Fatal(err)
	}
	ssM, ctM := ek.Encapsulate()
	eph, _ := ecdh.X25519().GenerateKey(rand.Reader)
	pkX, err := ecdh.X25519().NewPublicKey(kemPK[1184:])
	if err != nil {
		t.Fatal(err)
	}
	ssX, _ := eph.ECDH(pkX)
	h := sha3.New256()
	for _, b := range [][]byte{ssM, ssX, eph.PublicKey().Bytes(), kemPK[1184:], {0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c}} {
		h.Write(b)
	}
	aead, _ := chacha20poly1305.NewX(cfcrypto.Derive(h.Sum(nil), "SEALEDV3", 1))
	nonce := cfcrypto.RandBytes(24)
	out := append(append(append([]byte{3}, ctM...), eph.PublicKey().Bytes()...), nonce...)
	return aead.Seal(out, nonce, pt, []byte(ad))
}

type fakeShareRow struct {
	id, keyWrap, meta string
	size, count       int64
	orig              bool
	segs              [][]byte
	data              []byte // the original
	preview           []byte // its preview, plain
	previewCT         []byte
	capture           time.Time
}

type fakeShare struct {
	id, kind, state string
	owner           *testOwner
	epoch           uint32
	seq             uint64
	ks              []byte
	name, nameEnc   string
	grant           []byte
	grantFor        string // the user id the grant is sealed for (default: the account)
	grantEpoch      uint32 // the epoch inside the grant (default: the share's)
	roster, sig     []byte
	rows            []*fakeShareRow
}

// sharedFixture adds shares to an export run's fake server.
type sharedFixture struct {
	t       *testing.T
	e       *exportRun
	selfFP  []byte
	selfKEM []byte
	shares  []*fakeShare
	gets    int // segment and preview downloads of shared photos
	listed  int // GET /api/shares
	// the account's contacts document (docs/SHARING.md section 2.6), as its apps keep it: an owner is pinned when a
	// share of theirs is added (as an app pins at accepting); noContacts: none (404), contactsBlob: this instead
	pins         map[string]contact
	removed      map[string]map[string]int64
	seqs         map[string]uint64
	contactsV    int64
	noContacts   bool
	contactsBlob string
}

func (f *sharedFixture) contactsDoc() string {
	if f.contactsBlob != "" {
		return f.contactsBlob
	}
	d := contactsDoc{V: f.contactsV, C: f.pins, R: f.seqs, D: f.removed}
	js, _ := json.Marshal(d)
	return cfcrypto.B64.EncodeToString(cfcrypto.Seal(cfcrypto.Pad(js, 1024), cfcrypto.Derive(f.e.fake.master, "CONTACTS", 0), "blob/contacts", f.e.fake.userID))
}

func newSharedFixture(t *testing.T) *sharedFixture {
	e := newExportRun(t)
	e.fake.userID = hex.EncodeToString(cfcrypto.RandBytes(16))
	pk, err := ownSigPubkey(e.fake.master)
	if err != nil {
		t.Fatal(err)
	}
	fp, _ := sigFingerprint(pk)
	xk, _ := cfcrypto.NewXWingKey(cfcrypto.KEMSeed(e.fake.master))
	f := &sharedFixture{t: t, e: e, selfFP: fp, selfKEM: xk.PublicKey(), pins: map[string]contact{}, contactsV: 1}
	e.fake.extra = f.serve
	return f
}

func (f *sharedFixture) share(o *testOwner, kind, state, name string) *fakeShare {
	s := &fakeShare{id: hex.EncodeToString(cfcrypto.RandBytes(16)), kind: kind, state: state, owner: o, epoch: 1, seq: 1, ks: cfcrypto.RandBytes(32), name: name}
	f.shares = append(f.shares, s)
	if _, ok := f.pins[o.id]; !ok {
		f.pins[o.id] = contact{E: o.email, K: cfcrypto.B64.EncodeToString(o.sigPK), At: 1}
		f.contactsV++
	}
	f.sign(s)
	return s
}

// sign makes the share's name blob, grant and roster again (after a change to them).
func (f *sharedFixture) sign(s *fakeShare) {
	t := f.t
	s.nameEnc = cfcrypto.B64.EncodeToString(cfcrypto.Seal(cfcrypto.Pad([]byte(s.name), 64), cfcrypto.Derive(s.ks, "SHARENAM", uint64(s.epoch)), "share/name", epochAD(s.id, s.epoch)))
	rcpt, ge := f.e.fake.userID, s.epoch
	if s.grantFor != "" {
		rcpt = s.grantFor
	}
	if s.grantEpoch != 0 {
		ge = s.grantEpoch
	}
	idb, _ := hex.DecodeString(s.id)
	pt := append(binary.BigEndian.AppendUint32(append([]byte{}, s.ks...), ge), idb...)
	s.grant = xwingSeal(t, pt, f.selfKEM, "sealed/share\x00"+s.id+"\x00"+rcpt+"\x00"+strconv.FormatUint(uint64(ge), 10))
	kind := map[string]byte{"album": kindAlbum, "selection": kindSel, "partner": kindPartner}[s.kind]
	nb, _ := cfcrypto.B64.DecodeString(s.nameEnc)
	p, _ := hex.DecodeString(s.id + s.owner.id)
	p = append(p, kind)
	p = binary.BigEndian.AppendUint64(p, s.seq)
	p = binary.BigEndian.AppendUint32(p, s.epoch)
	p = append(p, hash32(nb)...)
	p = binary.BigEndian.AppendUint16(p, 1)
	self, _ := hex.DecodeString(f.e.fake.userID)
	p = append(append(append(append(p, self...), f.selfFP...), hash32(s.grant)...), roleView)
	p = binary.BigEndian.AppendUint16(p, 0)
	s.roster, s.sig = p, s.owner.sign(t, sigLabelRost, p)
}

// photo adds a photo of the owner's to the share: its original given out (orig) or only its preview.
func (f *sharedFixture) photo(s *fakeShare, name string, data []byte, capture time.Time, orig bool) *fakeShareRow {
	return f.photoWith(s, "", name, data, capture, orig, nil)
}

// photoWith is photo with its id (random if ""), and more fields in its shared metadata (mime, motion, motion_of).
func (f *sharedFixture) photoWith(s *fakeShare, id, name string, data []byte, capture time.Time, orig bool, extra map[string]any) *fakeShareRow {
	t := f.t
	if id == "" {
		id = hex.EncodeToString(cfcrypto.RandBytes(16))
	}
	r := &fakeShareRow{id: id, size: int64(len(data)), count: cfcrypto.SegmentCount(int64(len(data))), orig: orig, data: data, capture: capture}
	ik := cfcrypto.RandBytes(32)
	r.keyWrap = cfcrypto.B64.EncodeToString(cfcrypto.Seal(ik, s.ks, "wrap/share/item", epochAD(s.id, s.epoch)+":"+r.id))
	fields := map[string]any{"name": name, "mime": "image/jpeg", "size": r.size, "capture_ts": capture.UnixMilli(), "sha256": "dropped"}
	for k, v := range extra {
		fields[k] = v
	}
	m, _ := json.Marshal(fields)
	r.meta = cfcrypto.B64.EncodeToString(cfcrypto.Seal(cfcrypto.Pad(m, 256), cfcrypto.Derive(ik, "SHAREMET", 0), "share/meta", s.id+":"+r.id))
	for i := int64(0); i < r.count; i++ {
		ct, err := cfcrypto.EncryptSegment(ik, r.id, i, r.count, r.size, data[i*cfcrypto.SegPlain:i*cfcrypto.SegPlain+cfcrypto.SegmentPlainLen(r.size, i)])
		if err != nil {
			t.Fatal(err)
		}
		r.segs = append(r.segs, ct)
	}
	r.preview = append([]byte{0xff, 0xd8, 0xff}, cfcrypto.RandBytes(300)...)
	r.previewCT = cfcrypto.EncryptPreview(r.preview, ik, r.id)
	s.rows = append(s.rows, r)
	return r
}

func (f *sharedFixture) serve(w http.ResponseWriter, r *http.Request) bool {
	reply := func(code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(v)
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if r.Method == "GET" && r.URL.Path == "/api/me/blobs/contacts" {
		if f.noContacts {
			reply(404, map[string]string{"error": "not found"})
		} else {
			reply(200, map[string]any{"data_enc": f.contactsDoc(), "version": f.contactsV})
		}
		return true
	}
	if r.Method != "GET" || len(parts) < 2 || parts[1] != "shares" {
		return false
	}
	if len(parts) == 2 {
		f.listed++
		out := []map[string]any{}
		for _, s := range f.shares {
			o := s.owner
			out = append(out, map[string]any{"id": s.id, "kind": s.kind, "state": s.state, "role": "view", "epoch": s.epoch, "seq": s.seq,
				"owner": map[string]string{"user_id": o.id, "email": o.email, "sig_pubkey": cfcrypto.B64.EncodeToString(o.sigPK),
					"identity_sig": cfcrypto.B64.EncodeToString(o.identity), "pubkey": cfcrypto.B64.EncodeToString(o.pub), "kem_pubkey": cfcrypto.B64.EncodeToString(o.kem)},
				"name_enc": s.nameEnc, "key": cfcrypto.B64.EncodeToString(s.grant), "roster": cfcrypto.B64.EncodeToString(s.roster), "roster_sig": cfcrypto.B64.EncodeToString(s.sig)})
		}
		reply(200, map[string]any{"shares": out})
		return true
	}
	var s *fakeShare
	for _, x := range f.shares {
		if x.id == parts[2] && x.state == "joined" {
			s = x
		}
	}
	if s == nil || len(parts) < 4 || parts[3] != "items" {
		reply(404, map[string]string{"error": "not found"})
		return true
	}
	if len(parts) == 4 { // pages of two
		start, _ := strconv.Atoi(r.URL.Query().Get("after"))
		end := min(start+2, len(s.rows))
		items := []map[string]any{}
		for _, x := range s.rows[start:end] {
			items = append(items, map[string]any{"id": x.id, "kind": "image", "size": x.size, "segment_count": x.count, "has_thumb": true,
				"has_preview": true, "created_at": 1000, "added_by": s.owner.id, "added_at": 2000, "key_wrap": x.keyWrap, "meta_enc": x.meta, "orig": x.orig})
		}
		next := ""
		if end < len(s.rows) {
			next = strconv.Itoa(end)
		}
		reply(200, map[string]any{"items": items, "next": next, "removed": []string{}})
		return true
	}
	for _, x := range s.rows {
		if x.id != parts[4] {
			continue
		}
		switch {
		case len(parts) == 6 && parts[5] == "preview":
			f.gets++
			w.Write(x.previewCT)
			return true
		case len(parts) == 7 && parts[5] == "segments" && x.orig:
			n, _ := strconv.Atoi(parts[6])
			if n >= 0 && n < len(x.segs) {
				f.gets++
				w.Write(x.segs[n])
				return true
			}
		}
	}
	reply(404, map[string]string{"error": "not found"})
	return true
}

func (f *sharedFixture) run() (int, string) {
	code, log, err := f.e.run(exportOptions{shared: true})
	if err != nil {
		f.t.Logf("error: %v", err)
	}
	return code, log
}

func sha(b []byte) [32]byte { return sha256.Sum256(b) }

func TestExportSharedAlbumAndPartnerShare(t *testing.T) {
	f := newSharedFixture(t)
	d1 := time.Date(2022, 3, 4, 10, 0, 0, 0, time.Local)
	mine := f.e.fake.add("mine.jpg", cfcrypto.RandBytes(100), d1, itemOpt{})
	anna := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), "anna@example.org")
	bert := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), "bert@example.org")

	album := f.share(anna, "album", "joined", "Holiday 2022")
	a := f.photo(album, "beach.jpg", cfcrypto.RandBytes(2*cfcrypto.SegPlain+77), d1, true)
	b := f.photo(album, "place.heic", cfcrypto.RandBytes(500), d1, false) // without its original: the preview
	c := f.photo(album, "beach.jpg", cfcrypto.RandBytes(10), d1, true)    // the same name again
	// the account's own photo, added to the album: it is in Library/ already
	ownRow := f.photo(album, "mine.jpg", mine.data, d1, true)
	ownRow.id = mine.id
	ik, _ := cfcrypto.UnwrapItemKey(mustB64(t, mine.wrapped), f.e.fake.master, mine.id)
	ownRow.keyWrap = cfcrypto.B64.EncodeToString(cfcrypto.Seal(ik, album.ks, "wrap/share/item", epochAD(album.id, 1)+":"+mine.id))
	m, _ := json.Marshal(map[string]any{"name": "mine.jpg", "size": len(mine.data)})
	ownRow.meta = cfcrypto.B64.EncodeToString(cfcrypto.Seal(cfcrypto.Pad(m, 256), cfcrypto.Derive(ik, "SHAREMET", 0), "share/meta", album.id+":"+mine.id))

	partner := f.share(bert, "partner", "joined", "")
	v := f.photo(partner, "clip.mp4", cfcrypto.RandBytes(4000), d1, false)

	invited := f.share(bert, "album", "invited", "Not yet")
	f.photo(invited, "x.jpg", cfcrypto.RandBytes(10), d1, true)
	sel := f.share(anna, "selection", "joined", "A selection")
	f.photo(sel, "y.jpg", cfcrypto.RandBytes(10), d1, true)

	// without --shared nothing changes: no request for shares, no Shared folder
	if code, _, err := f.e.run(exportOptions{}); code != 0 || err != nil {
		t.Fatalf("plain export: %d %v", code, err)
	}
	if f.listed != 0 || exists(filepath.Join(f.e.out, "Shared")) {
		t.Fatal("an export without --shared looked at shares")
	}

	code, log := f.run()
	if code != 0 {
		t.Fatalf("export --shared: %d", code)
	}
	got := f.e.files()
	lib := "Library/" + ym(d1) + "/mine.jpg"
	want := map[string][32]byte{
		lib:                             sha(mine.data),
		"Shared/Holiday 2022/beach.jpg": sha(a.data),
		"Shared/Holiday 2022/place.jpg": sha(b.preview),
		"Shared/Holiday 2022/beach-" + c.id[:6] + ".jpg": sha(c.data),
		"Shared/bert@example.org library/clip.jpg":       sha(v.preview),
	}
	if len(got) != len(want) {
		t.Fatalf("files: %v", got)
	}
	for p, h := range want {
		if got[p] != h {
			t.Errorf("%s: wrong or missing", p)
		}
	}
	fi, err := os.Stat(filepath.Join(f.e.out, "Shared", "Holiday 2022", "beach.jpg"))
	if err != nil || !fi.ModTime().Equal(d1) {
		t.Errorf("date of a shared photo: %v %v", fi.ModTime(), err)
	}
	if !strings.Contains(log, "2 shared albums and libraries exported, 0 refused; 4 photos in them (4 new)") || !strings.Contains(log, "1 of their photos are your own") {
		t.Errorf("summary: %s", log)
	}

	// pins and seq are kept in the export folder
	st, err := loadSharedState(filepath.Join(f.e.out, privDirName), f.e.out)
	if err != nil || st.Pins[anna.id].Key != cfcrypto.B64.EncodeToString(anna.sigPK) || st.Seq[album.id] != 1 || st.Dirs[partner.id] != filepath.Join("Shared", "bert@example.org library") {
		t.Fatalf("state: %+v %v", st, err)
	}

	// again: nothing new is downloaded, also after a new epoch (rows keyed by item id)
	gets := f.gets
	if code, log := f.run(); code != 0 || f.gets != gets || !strings.Contains(log, "(0 new)") {
		t.Fatalf("second run: %d, %d downloads", code, f.gets-gets)
	}
	album.epoch, album.seq = 2, 2
	ks := cfcrypto.RandBytes(32)
	for _, r := range album.rows {
		k, err := unwrapShareItemKey(mustB64(t, r.keyWrap), album.ks, album.id, 1, r.id)
		if err != nil {
			t.Fatal(err)
		}
		r.keyWrap = cfcrypto.B64.EncodeToString(cfcrypto.Seal(k, ks, "wrap/share/item", epochAD(album.id, 2)+":"+r.id))
	}
	album.ks = ks
	f.sign(album)
	d := f.photo(album, "new.png", cfcrypto.RandBytes(20), d1, true)
	if code, _ := f.run(); code != 0 || f.gets != gets+1 {
		t.Fatalf("after a new epoch: %d, %d downloads", code, f.gets-gets)
	}
	if f.e.files()["Shared/Holiday 2022/new.png"] != sha(d.data) {
		t.Fatal("the new photo is missing")
	}
}

// Motion photos in a share are written as the account's own export writes them (docs/MOTION.md): a Live Photo's MOV
// next to its photo under the photo's name, a video cut out of a motion photo left out where the photo's original
// (which holds it) is written, and next to the photo's preview when only that is given out.
func TestExportSharedMotionPhotos(t *testing.T) {
	f := newSharedFixture(t)
	d1 := time.Date(2023, 5, 6, 10, 0, 0, 0, time.Local)
	anna := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), "anna@example.org")
	album := f.share(anna, "album", "joined", "Trip")
	id := func() string { return hex.EncodeToString(cfcrypto.RandBytes(16)) }
	livePhoto, liveMov, mp, cut, prev, prevCut, stray := id(), id(), id(), id(), id(), id(), id()
	video := func(of string) map[string]any { return map[string]any{"mime": "video/quicktime", "motion_of": of} }
	// the MOV listed before its photo: still named after it
	mov := f.photoWith(album, liveMov, "IMG_0001.MOV", cfcrypto.RandBytes(900), d1, true, video(livePhoto))
	still := f.photoWith(album, livePhoto, "IMG_0001.JPG", cfcrypto.RandBytes(300), d1, true, map[string]any{"motion": map[string]any{"id": liveMov, "from": "pair"}})
	whole := f.photoWith(album, mp, "PXL_1.MP.jpg", cfcrypto.RandBytes(700), d1, true, map[string]any{"motion": map[string]any{"id": cut, "from": "file"}})
	f.photoWith(album, cut, "PXL_1.MP.mp4", cfcrypto.RandBytes(400), d1, true, map[string]any{"mime": "video/mp4", "motion_of": mp})
	pv := f.photoWith(album, prev, "PXL_2.MP.jpg", cfcrypto.RandBytes(700), d1, false, map[string]any{"motion": map[string]any{"id": prevCut, "from": "file"}})
	pc := f.photoWith(album, prevCut, "PXL_2.MP.mp4", cfcrypto.RandBytes(400), d1, true, map[string]any{"mime": "video/mp4", "motion_of": prev})
	// a video naming a photo that doesn't name it back: an ordinary video
	lone := f.photoWith(album, stray, "clip.mp4", cfcrypto.RandBytes(50), d1, true, map[string]any{"mime": "video/mp4", "motion_of": mp})

	code, log := f.run()
	if code != 0 {
		t.Fatalf("export --shared: %d\n%s", code, log)
	}
	want := map[string][32]byte{
		"Shared/Trip/IMG_0001.JPG": sha(still.data),
		"Shared/Trip/IMG_0001.MOV": sha(mov.data),
		"Shared/Trip/PXL_1.MP.jpg": sha(whole.data),
		"Shared/Trip/PXL_2.MP.jpg": sha(pv.preview),
		"Shared/Trip/PXL_2.MP.mp4": sha(pc.data),
		"Shared/Trip/clip.mp4":     sha(lone.data),
	}
	got := f.e.files()
	if len(got) != len(want) {
		t.Fatalf("files: %v", got)
	}
	for p, h := range want {
		if got[p] != h {
			t.Errorf("%s: wrong or missing", p)
		}
	}
	if !strings.Contains(log, "Left out 1 motion photo videos") {
		t.Errorf("summary: %s", log)
	}
	// again: nothing new, nothing moved
	gets := f.gets
	if code, log := f.run(); code != 0 || f.gets != gets || len(f.e.files()) != len(want) {
		t.Fatalf("second run: %d, %d downloads\n%s", code, f.gets-gets, log)
	}
}

// refusedRun runs the export and expects exit 1 with the reason in the log and nothing of the album written.
func refusedRun(t *testing.T, f *sharedFixture, why, folder string) {
	t.Helper()
	code, log := f.run()
	if code != 1 || !strings.Contains(log, why) || !strings.Contains(log, "1 refused") {
		t.Fatalf("want refusal %q, got %d:\n%s", why, code, log)
	}
	for p := range f.e.files() {
		if strings.HasPrefix(p, "Shared/"+folder+"/") {
			t.Fatalf("written from a refused share: %s", p)
		}
	}
}

func TestExportSharedRefusesWhatDoesNotCheckOut(t *testing.T) {
	d1 := time.Date(2022, 3, 4, 10, 0, 0, 0, time.Local)
	newOne := func(t *testing.T) (*sharedFixture, *testOwner, *fakeShare) {
		f := newSharedFixture(t)
		o := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), "anna@example.org")
		s := f.share(o, "album", "joined", "Trip")
		f.photo(s, "a.jpg", cfcrypto.RandBytes(100), d1, true)
		return f, o, s
	}

	t.Run("tampered roster", func(t *testing.T) {
		f, _, s := newOne(t)
		s.sig[10] ^= 1
		refusedRun(t, f, "doesn't check out: roster signature doesn't verify", "Trip")
	})
	t.Run("roster changed by the server", func(t *testing.T) {
		f, _, s := newOne(t)
		s.roster[len(s.roster)-3] ^= 1
		refusedRun(t, f, "roster signature doesn't verify", "Trip")
	})
	t.Run("identity statement", func(t *testing.T) {
		f, o, _ := newOne(t)
		o.email = "someone-else@example.org" // the server hands out another e-mail with the same key
		refusedRun(t, f, "identity statement doesn't verify", "Trip")
	})
	t.Run("owner key changed after pinning", func(t *testing.T) {
		f, o, s := newOne(t)
		if code, _ := f.run(); code != 0 {
			t.Fatal("first run")
		}
		os.RemoveAll(filepath.Join(f.e.out, "Shared"))
		evil := newTestOwner(t, o.id, o.email) // the same account, other keys: a server swapping them
		s.owner = evil
		f.sign(s)
		refusedRun(t, f, "the sharing key changed; verify encryption in the app", "Trip")
		// still refused on the next run: the pin stays
		refusedRun(t, f, "the sharing key changed", "Trip")
	})
	t.Run("pinned e-mail under another account", func(t *testing.T) {
		f, o, _ := newOne(t)
		if code, _ := f.run(); code != 0 {
			t.Fatal("first run")
		}
		other := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), o.email)
		f.share(other, "album", "joined", "Other")
		refusedRun(t, f, "first seen with another account", "Other")
	})
	t.Run("roster rollback", func(t *testing.T) {
		f, _, s := newOne(t)
		s.seq = 5
		f.sign(s)
		if code, _ := f.run(); code != 0 {
			t.Fatal("first run")
		}
		os.RemoveAll(filepath.Join(f.e.out, "Shared"))
		s.seq = 4
		f.sign(s)
		refusedRun(t, f, "roster rolled back (seq 4, seen 5)", "Trip")
	})
	t.Run("grant for another user", func(t *testing.T) {
		f, _, s := newOne(t)
		s.grantFor = hex.EncodeToString(cfcrypto.RandBytes(16))
		f.sign(s)
		refusedRun(t, f, "its key could not be opened", "Trip")
	})
	t.Run("grant of another epoch", func(t *testing.T) {
		f, _, s := newOne(t)
		s.grantEpoch = 2
		f.sign(s)
		refusedRun(t, f, "its key could not be opened", "Trip")
	})
	t.Run("roster of another epoch", func(t *testing.T) {
		f, _, s := newOne(t)
		f.sign(s)
		s.epoch = 2 // the server says epoch 2; the roster and grant are for 1
		refusedRun(t, f, "roster of another share or epoch", "Trip")
	})
	t.Run("not a member", func(t *testing.T) {
		f, _, s := newOne(t)
		f.selfFP = cfcrypto.RandBytes(32) // the roster names the account with another key
		f.sign(s)
		refusedRun(t, f, "own entry doesn't match", "Trip")
	})
	t.Run("partner roster claiming to be an album", func(t *testing.T) {
		f, o, _ := newOne(t)
		p := f.share(o, "partner", "joined", "")
		f.photo(p, "b.jpg", cfcrypto.RandBytes(10), d1, true)
		p.kind = "album" // what the list says; the signed roster says partner
		refusedRun(t, f, "another kind of share", "anna@example.org library")
	})
	t.Run("a new export folder: the account's pins count, not a fresh first use", func(t *testing.T) {
		f, o, s := newOne(t)
		evil := newTestOwner(t, o.id, o.email) // the server swaps the owner's keys before the folder's first run
		s.owner = evil
		f.sign(s)
		refusedRun(t, f, "the sharing key changed; verify encryption in the app", "Trip")
	})
	t.Run("an owner the account never pinned", func(t *testing.T) {
		f, o, _ := newOne(t)
		delete(f.pins, o.id)
		refusedRun(t, f, "not among the people your account pinned", "Trip")
	})
	t.Run("a removed key", func(t *testing.T) {
		f, o, _ := newOne(t)
		f.removed = map[string]map[string]int64{o.id: {f.pins[o.id].K: 5}}
		delete(f.pins, o.id)
		refusedRun(t, f, "the sharing key changed", "Trip")
	})
	t.Run("the account's contacts withheld", func(t *testing.T) {
		f, _, _ := newOne(t)
		f.noContacts = true
		refusedRun(t, f, "list of pinned keys (its contacts) is missing", "Trip")
		// once seen, withholding it stops the shared export altogether
		f.noContacts = false
		if code, _ := f.run(); code != 0 {
			t.Fatal("with contacts")
		}
		f.noContacts = true
		code, log := f.run()
		if code != 1 || !strings.Contains(log, "though this export folder saw it before") {
			t.Fatalf("%d %s", code, log)
		}
	})
	t.Run("the account's contacts rolled back or unreadable", func(t *testing.T) {
		f, _, _ := newOne(t)
		f.contactsV = 7
		if code, _ := f.run(); code != 0 {
			t.Fatal("first run")
		}
		f.contactsV = 3
		code, log := f.run()
		if code != 1 || !strings.Contains(log, "rolled back") {
			t.Fatalf("rollback: %d %s", code, log)
		}
		f.contactsV = 7
		f.contactsBlob = cfcrypto.B64.EncodeToString(cfcrypto.RandBytes(200))
		code, log = f.run()
		if code != 1 || !strings.Contains(log, "doesn't open") {
			t.Fatalf("unreadable: %d %s", code, log)
		}
	})
	t.Run("a roster older than the account's apps saw", func(t *testing.T) {
		f, _, s := newOne(t)
		f.seqs = map[string]uint64{s.id: 3}
		refusedRun(t, f, "roster rolled back (seq 1, seen 3)", "Trip")
	})
	t.Run("unreadable pins", func(t *testing.T) {
		f, _, _ := newOne(t)
		if code, _ := f.run(); code != 0 {
			t.Fatal("first run")
		}
		os.WriteFile(filepath.Join(f.e.out, privDirName, sharedStateName), []byte("{bad"), 0o600)
		code, log := f.run()
		if code != 1 || !strings.Contains(log, "unreadable") {
			t.Fatalf("%d %s", code, log)
		}
	})
}

func TestExportSharedSkipsBadRowsAndInvitations(t *testing.T) {
	f := newSharedFixture(t)
	d1 := time.Date(2022, 3, 4, 10, 0, 0, 0, time.Local)
	o := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), "anna@example.org")
	s := f.share(o, "album", "joined", "Trip")
	good := f.photo(s, "good.jpg", cfcrypto.RandBytes(100), d1, true)
	bad := f.photo(s, "bad.jpg", cfcrypto.RandBytes(100), d1, true)
	bad.keyWrap = cfcrypto.B64.EncodeToString(cfcrypto.Seal(cfcrypto.RandBytes(32), cfcrypto.RandBytes(32), "wrap/share/item", epochAD(s.id, 1)+":"+bad.id))
	badMeta := f.photo(s, "meta.jpg", cfcrypto.RandBytes(100), d1, true)
	badMeta.meta = good.meta // another item's metadata
	badSeg := f.photo(s, "seg.jpg", cfcrypto.RandBytes(100), d1, true)
	badSeg.segs[0][40] ^= 1
	badPrev := f.photo(s, "prev.jpg", cfcrypto.RandBytes(100), d1, false)
	badPrev.previewCT = good.segs[0]
	inv := f.share(o, "album", "invited", "Pending one")
	f.photo(inv, "i.jpg", cfcrypto.RandBytes(10), d1, true)

	code, log := f.run()
	if code != 1 {
		t.Fatalf("code %d", code)
	}
	got := f.e.files()
	if len(got) != 1 || got["Shared/Trip/good.jpg"] != sha(good.data) {
		t.Fatalf("files: %v", got)
	}
	for _, want := range []string{bad.id + ": its key could not be verified", badMeta.id + ": its metadata could not be verified",
		"seg.jpg: part 1 failed verification", "prev.jpg: its preview failed verification", "0 refused"} {
		if !strings.Contains(log, want) {
			t.Errorf("log lacks %q", want)
		}
	}
	if strings.Contains(log, inv.id) || exists(filepath.Join(f.e.out, "Shared", "Pending one")) {
		t.Error("an invitation was looked at")
	}
}

func TestExportSharedNamesStayInsideShared(t *testing.T) {
	f := newSharedFixture(t)
	d1 := time.Date(2022, 3, 4, 10, 0, 0, 0, time.Local)
	o := newTestOwner(t, hex.EncodeToString(cfcrypto.RandBytes(16)), "anna@example.org")
	for _, n := range []string{"../x", "/etc", `a/b\c`, "..", "Holiday", "holiday"} {
		s := f.share(o, "album", "joined", n)
		f.photo(s, "../../../evil.jpg", cfcrypto.RandBytes(10), d1, true)
		f.photo(s, "/etc/passwd", cfcrypto.RandBytes(10), d1, true)
		f.photo(s, "run.sh", cfcrypto.RandBytes(10), d1, true)
	}
	parent := filepath.Dir(f.e.out)
	if code, _ := f.run(); code != 0 {
		t.Fatalf("code %d", code)
	}
	var dirs []string
	for p := range f.e.files() {
		if !strings.HasPrefix(p, "Shared/") || strings.Count(p, "/") != 2 {
			t.Errorf("outside Shared/<album>/: %s", p)
		}
		dirs = append(dirs, strings.Split(p, "/")[1])
		if b := filepath.Base(p); strings.HasSuffix(b, ".sh") || strings.HasPrefix(b, ".") {
			t.Errorf("unexpected file name %s", p)
		}
	}
	sort.Strings(dirs)
	seen := map[string]int{}
	for _, d := range dirs {
		seen[d]++
	}
	if len(seen) != 6 {
		t.Errorf("folders: %v", seen)
	}
	for _, d := range []string{"_x", "_etc", "a_b_c"} {
		if seen[d] != 3 {
			t.Errorf("folder %s: %v", d, seen)
		}
	}
	entries, _ := os.ReadDir(parent)
	for _, e := range entries {
		if e.Name() != filepath.Base(f.e.out) {
			t.Errorf("written next to the export folder: %s", e.Name())
		}
	}
}
