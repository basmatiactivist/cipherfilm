package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Shared albums (docs/SHARING.md §3, §6): an album shared with other accounts of this server, and selections shared by
// link (links.go). The server stores what the clients made (the share key wrapped for the owner, sealed for each
// member, every item key wrapped under the share key, a second copy of the name and of each item's metadata) and the
// owner's signed roster; it never sees a key. It decides who may fetch what: the owner and joined members see the
// share's photos, an invited person only the invitation, a removed one nothing, at once.
//
// The share's id is the album's id: one share per album, and the owner's album row stays the owner's private view of
// it, so a 2.15.0 app sees its album as before (§9).

const (
	maxSharesOwned    = 200    // per account, albums, selections and the partner share together
	maxShareMembers   = 50     // per share
	maxPartnerMembers = 5      // per partner share (the whole library, view only, §19)
	maxMemberships    = 200    // joined, per account
	maxPendingInvites = 100    // open invitations to one account, from everyone
	maxPendingPair    = 20     // open invitations from one owner to one account
	invitesPerHour    = 100    // invitations one account sends per hour
	maxShareItems     = 50000  // per share
	maxShareRowsOwned = 200000 // per account, as the owner of the photos
	maxShareLinks     = 20     // per share
	maxShareRemovals  = 2000   // per ?since answer; more answer "reset"
	shareAddBatch     = 500
	rotateBatch       = 2000
)

// rotateListPage: rows per page of the owner's rotation list (a variable for the tests)
var rotateListPage = 2000

const sharingSchema = `
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('album','selection','partner')),
  epoch INTEGER NOT NULL,
  next_epoch INTEGER,
  needs_rotation INTEGER NOT NULL DEFAULT 0,
  rotation_id TEXT,
  name_enc TEXT NOT NULL,
  owner_wrap TEXT NOT NULL,
  roster TEXT NOT NULL,
  roster_sig TEXT NOT NULL,
  seq INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  tomb_floor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner_id);
CREATE TABLE IF NOT EXISTS share_members (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('invited','joined')),
  grant_enc TEXT NOT NULL,
  invited_at INTEGER NOT NULL,
  joined_at INTEGER NOT NULL DEFAULT 0,
  role INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (share_id, user_id)
);
CREATE INDEX IF NOT EXISTS share_members_user ON share_members(user_id);
CREATE TABLE IF NOT EXISTS share_items (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  key_wrap TEXT NOT NULL,
  next_wrap TEXT,
  meta_enc TEXT NOT NULL,
  orig INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, item_id)
);
CREATE INDEX IF NOT EXISTS share_items_item ON share_items(item_id);
CREATE INDEX IF NOT EXISTS share_items_rev ON share_items(share_id, rev);
CREATE INDEX IF NOT EXISTS share_items_list ON share_items(share_id, added_at, item_id);
CREATE TABLE IF NOT EXISTS share_tombstones (
  share_id TEXT NOT NULL, rev INTEGER NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (share_id, rev, item_id)
);
CREATE INDEX IF NOT EXISTS share_tombstones_at ON share_tombstones(at);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  lookup_hash TEXT NOT NULL UNIQUE,
  access_hash TEXT NOT NULL,
  kdf TEXT NOT NULL DEFAULT '',
  wrapped_key TEXT NOT NULL,
  owner_copy TEXT NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  opens INTEGER NOT NULL DEFAULT 0,
  wrong_recent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS share_links_share ON share_links(share_id);
`

// bumpShareRows gives the share rows the condition selects (in share_items, may use NEW/OLD) their shares' next number.
const bumpShareOf = `UPDATE shares SET rev=rev+1 WHERE id=%[1]s;
  UPDATE share_items SET rev=(SELECT rev FROM shares WHERE id=%[1]s) WHERE share_id=%[1]s AND item_id=%[2]s;`

// Made anew at every start, like albumsince.go's. Every change to what a share's list shows takes the share's next
// number (shares.rev, stored in the row's rev); a row taken out leaves a tombstone. A cascade from a deleted share finds
// no share row and writes nothing; shares_tomb_del and share_tomb_user take along what is left.
var sharingTriggers = []string{
	`DROP TRIGGER IF EXISTS share_items_rev_ins`,
	`DROP TRIGGER IF EXISTS share_items_rev_upd`,
	`DROP TRIGGER IF EXISTS share_items_rev_del`,
	`DROP TRIGGER IF EXISTS items_share_rev`,
	`DROP TRIGGER IF EXISTS items_share_del`,
	`DROP TRIGGER IF EXISTS share_items_bytes_ins`,
	`DROP TRIGGER IF EXISTS share_items_bytes_upd`,
	`DROP TRIGGER IF EXISTS share_items_bytes_del`,
	`DROP TRIGGER IF EXISTS album_items_share_del`,
	`DROP TRIGGER IF EXISTS share_members_rot`,
	`DROP TRIGGER IF EXISTS share_links_rot`,
	`DROP TRIGGER IF EXISTS shares_tomb_del`,
	`DROP TRIGGER IF EXISTS share_tomb_user`,
	`CREATE TRIGGER share_items_rev_ins AFTER INSERT ON share_items BEGIN ` + fmt.Sprintf(bumpShareOf, "NEW.share_id", "NEW.item_id") + ` END`,
	`CREATE TRIGGER share_items_rev_upd AFTER UPDATE OF key_wrap,meta_enc,orig ON share_items
WHEN OLD.key_wrap IS NOT NEW.key_wrap OR OLD.meta_enc IS NOT NEW.meta_enc OR OLD.orig IS NOT NEW.orig
BEGIN ` + fmt.Sprintf(bumpShareOf, "NEW.share_id", "NEW.item_id") + ` END`,
	`CREATE TRIGGER share_items_rev_del AFTER DELETE ON share_items
BEGIN
  UPDATE shares SET rev=rev+1 WHERE id=OLD.share_id;
  INSERT OR IGNORE INTO share_tombstones(share_id,rev,item_id,at) SELECT id, rev, OLD.item_id, CAST(strftime('%s','now') AS INTEGER) FROM shares WHERE id=OLD.share_id;
END`,
	// a shared photo trashed, restored or given a new thumbnail or preview: members see it (or no longer)
	`CREATE TRIGGER items_share_rev AFTER UPDATE OF state,trashed_at,aux_ver,has_thumb,has_preview ON items
WHEN (OLD.state IS NOT NEW.state OR OLD.trashed_at IS NOT NEW.trashed_at OR OLD.aux_ver IS NOT NEW.aux_ver
  OR OLD.has_thumb IS NOT NEW.has_thumb OR OLD.has_preview IS NOT NEW.has_preview) AND EXISTS (SELECT 1 FROM share_items WHERE item_id=NEW.id)
BEGIN
  UPDATE shares SET rev=rev+1 WHERE id IN (SELECT share_id FROM share_items WHERE item_id=NEW.id);
  UPDATE share_items SET rev=(SELECT rev FROM shares WHERE id=share_items.share_id) WHERE item_id=NEW.id;
END`,
	// what an item's share rows take, kept on the item (items.share_bytes) and so counted with it toward its owner's
	// storage (usage.go); a purged item's rows go by the foreign key's cascade, and its share_bytes with the item
	`CREATE TRIGGER share_items_bytes_ins AFTER INSERT ON share_items
BEGIN UPDATE items SET share_bytes=share_bytes+` + shareRowBytes("NEW") + ` WHERE id=NEW.item_id; END`,
	`CREATE TRIGGER share_items_bytes_upd AFTER UPDATE OF key_wrap,meta_enc,next_wrap,item_id ON share_items
BEGIN
  UPDATE items SET share_bytes=share_bytes-` + shareRowBytes("OLD") + ` WHERE id=OLD.item_id;
  UPDATE items SET share_bytes=share_bytes+` + shareRowBytes("NEW") + ` WHERE id=NEW.item_id;
END`,
	`CREATE TRIGGER share_items_bytes_del AFTER DELETE ON share_items
BEGIN UPDATE items SET share_bytes=share_bytes-` + shareRowBytes("OLD") + ` WHERE id=OLD.item_id; END`,
	// an owner's 2.15.0 app taking a photo out of the shared album takes it out of the share too (§9)
	`CREATE TRIGGER album_items_share_del AFTER DELETE ON album_items
WHEN EXISTS (SELECT 1 FROM shares s JOIN items i ON i.id=OLD.item_id WHERE s.id=OLD.album_id AND s.kind='album' AND i.user_id=s.owner_id)
BEGIN DELETE FROM share_items WHERE share_id=OLD.album_id AND item_id=OLD.item_id; END`,
	// someone lost access (left, removed, account deleted, album link revoked or expired): a new epoch is due (§3.8)
	`CREATE TRIGGER share_members_rot AFTER DELETE ON share_members BEGIN UPDATE shares SET needs_rotation=1 WHERE id=OLD.share_id; END`,
	`CREATE TRIGGER share_links_rot AFTER DELETE ON share_links BEGIN UPDATE shares SET needs_rotation=1 WHERE id=OLD.share_id AND kind='album'; END`,
	`CREATE TRIGGER shares_tomb_del AFTER DELETE ON shares BEGIN DELETE FROM share_tombstones WHERE share_id=OLD.id; END`,
	`CREATE TRIGGER share_tomb_user AFTER DELETE ON users BEGIN DELETE FROM share_tombstones WHERE share_id NOT IN (SELECT id FROM shares); END`,
}

// migrateSharing adds the sharing tables and columns (§6.1); every step can run again. Run from openDB, after migrate().
func migrateSharing(db *sql.DB) error {
	ucols, err := tableCols(db, "users")
	if err != nil {
		return err
	}
	for _, col := range []string{"sig_pubkey", "identity_sig"} {
		if !ucols[col] {
			if _, err := db.Exec(`ALTER TABLE users ADD COLUMN ` + col + ` TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
		}
	}
	// users.sharing_off: the administrator turned sharing off for this account (§16 decision 4)
	if !ucols["sharing_off"] {
		if _, err := db.Exec(`ALTER TABLE users ADD COLUMN sharing_off INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	icols, err := tableCols(db, "items")
	if err != nil {
		return err
	}
	if !icols["share_bytes"] { // what the item's rows in shares take (share_items_bytes_*), counted toward its owner
		if _, err := db.Exec(`ALTER TABLE items ADD COLUMN share_bytes INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	ncols, err := tableCols(db, "notices")
	if err != nil {
		return err
	}
	if !ncols["actor"] { // the other person's e-mail, for share notices
		if _, err := db.Exec(`ALTER TABLE notices ADD COLUMN actor TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	if _, err := db.Exec(sharingSchema); err != nil {
		return err
	}
	// shares.rotation_id: the one new epoch under way, from its start; another start replaces it (§3.8)
	scols, err := tableCols(db, "shares")
	if err != nil {
		return err
	}
	if !scols["rotation_id"] {
		if _, err := db.Exec(`ALTER TABLE shares ADD COLUMN rotation_id TEXT`); err != nil {
			return err
		}
	}
	if err := migratePartnerKind(db); err != nil { // shares.kind takes 'partner' (§19)
		return err
	}
	if err := migrateSafety(db); err != nil { // blocks, reports, the unused sharing rules columns (safety.go)
		return err
	}
	if err := migrateComments(db); err != nil { // comments and hearts in shared albums (comments.go)
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range sharingTriggers {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// migratePartnerKind lets shares.kind take 'partner' in a database made before partner sharing (§19). SQLite can't
// change a CHECK in place, so the table is made anew and its rows copied. The other sharing tables refer to it by
// name with ON DELETE CASCADE: dropping the old table with foreign keys on would delete every member, row and link,
// so this runs on a connection of its own with foreign keys off (a pragma that can't change inside a transaction),
// and checks the keys before it commits. The sharing and comment triggers are dropped first (they name the table; they are
// made anew right after).
func migratePartnerKind(db *sql.DB) error {
	var def string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='shares'`).Scan(&def); err != nil {
		return err
	}
	if strings.Contains(def, "'partner'") {
		return nil
	}
	old, err := tableCols(db, "shares")
	if err != nil {
		return err
	}
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys=OFF`); err != nil {
		return err
	}
	defer conn.ExecContext(ctx, `PRAGMA foreign_keys=ON`)
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// the comments' triggers name the table too (comments.go); migrateComments makes them anew right after
	for _, q := range append(append([]string{}, sharingTriggers...), commentTriggers...) {
		if strings.HasPrefix(q, "DROP ") {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}
	// the table as sharingSchema makes it (rotation_id included), under another name
	start := strings.Index(sharingSchema, "CREATE TABLE IF NOT EXISTS shares (")
	end := strings.Index(sharingSchema[start:], ");")
	create := strings.Replace(sharingSchema[start:start+end+2], "CREATE TABLE IF NOT EXISTS shares (", "CREATE TABLE shares_new (", 1)
	cols := `id,owner_id,kind,epoch,next_epoch,needs_rotation,rotation_id,name_enc,owner_wrap,roster,roster_sig,seq,rev,tomb_floor,created_at`
	steps := []string{`DROP TABLE IF EXISTS shares_new`, create}
	// a database that has the comments' columns already (migrateComments adds them) keeps their numbers
	for _, col := range []string{"crev", "ctomb_floor"} {
		if old[col] {
			steps = append(steps, `ALTER TABLE shares_new ADD COLUMN `+col+` INTEGER NOT NULL DEFAULT 0`)
			cols += "," + col
		}
	}
	for _, q := range append(steps,
		`INSERT INTO shares_new(` + cols + `) SELECT ` + cols + ` FROM shares`,
		`DROP TABLE shares`,
		`ALTER TABLE shares_new RENAME TO shares`,
		`CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner_id)`,
	) {
		if _, err := tx.Exec(q); err != nil {
			return fmt.Errorf("partner kind: %w", err)
		}
	}
	rows, err := tx.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	bad := rows.Next()
	rows.Close()
	if bad {
		return errors.New("partner kind: foreign keys don't hold after the copy")
	}
	return tx.Commit()
}

func (a *App) shareRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/shares", a.auth(false, a.listShares))
	m.HandleFunc("POST /api/shares", a.auth(false, a.createShare))
	m.HandleFunc("PATCH /api/shares/{id}", a.auth(false, a.patchShare))
	m.HandleFunc("DELETE /api/shares/{id}", a.auth(false, a.stopSharing))
	m.HandleFunc("POST /api/shares/{id}/members", a.auth(false, a.inviteMember))
	m.HandleFunc("POST /api/shares/{id}/accept", a.auth(false, a.acceptShare))
	m.HandleFunc("DELETE /api/shares/{id}/members/{uid}", a.auth(false, a.removeMember))
	m.HandleFunc("GET /api/shares/{id}/items", a.auth(false, a.listing(a.listShareItems)))
	m.HandleFunc("PUT /api/shares/{id}/items", a.auth(false, a.addShareItems))
	m.HandleFunc("PUT /api/shares/{id}/items/{item}/meta", a.auth(false, a.putShareMeta))
	m.HandleFunc("DELETE /api/shares/{id}/items/{item}", a.auth(false, a.removeShareItem))
	m.HandleFunc("GET /api/shares/{id}/items/{item}/thumb", a.auth(false, a.shareBlob("thumb")))
	m.HandleFunc("GET /api/shares/{id}/items/{item}/preview", a.auth(false, a.shareBlob("preview")))
	m.HandleFunc("GET /api/shares/{id}/items/{item}/segments/{n}", a.auth(false, a.shareBlob("seg")))
	m.HandleFunc("POST /api/shares/{id}/thumbs", a.auth(false, a.shareThumbs))
	m.HandleFunc("POST /api/shares/{id}/rotate", a.auth(false, a.rotateStart))
	m.HandleFunc("GET /api/shares/{id}/rotate/items", a.auth(false, a.listing(a.rotateRows)))
	m.HandleFunc("PUT /api/shares/{id}/rotate/items", a.auth(false, a.rotateItems))
	m.HandleFunc("POST /api/shares/{id}/rotate/commit", a.auth(false, a.rotateCommit))
	m.HandleFunc("POST /api/shares/{id}/links", a.auth(false, a.createLink))
	m.HandleFunc("DELETE /api/shares/{id}/links/{lid}", a.auth(false, a.revokeLink))
	a.safetyRoutes(m)
	a.commentRoutes(m)
}

// readJSONMax is readJSON with a larger body cap, for the share requests that carry many rows or a roster.
func readJSONMax(w http.ResponseWriter, r *http.Request, v any, max int64) bool {
	bodyDeadline(w, 2*jsonReadTime)
	r.Body = http.MaxBytesReader(w, r.Body, max)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		fail(w, http.StatusBadRequest, "invalid request")
		return false
	}
	return true
}

type shareRow struct {
	ID, Owner, Kind              string
	Epoch                        int64
	NextEpoch                    sql.NullInt64
	NeedsRot                     bool
	RotationID                   sql.NullString
	NameEnc, OwnerWrap           string
	Roster, RosterSig            string
	Seq, Rev, TombFloor, Created int64
}

const shareCols = `id,owner_id,kind,epoch,next_epoch,needs_rotation,rotation_id,name_enc,owner_wrap,roster,roster_sig,seq,rev,tomb_floor,created_at`

func scanShare(row interface{ Scan(...any) error }) (*shareRow, error) {
	var s shareRow
	err := row.Scan(&s.ID, &s.Owner, &s.Kind, &s.Epoch, &s.NextEpoch, &s.NeedsRot, &s.RotationID, &s.NameEnc, &s.OwnerWrap, &s.Roster, &s.RosterSig, &s.Seq, &s.Rev, &s.TombFloor, &s.Created)
	if err != nil {
		return nil, err
	}
	return &s, nil
}

func loadShare(q queryRower, id string) (*shareRow, error) {
	return scanShare(q.QueryRow(`SELECT `+shareCols+` FROM shares WHERE id=?`, id))
}

// caller's standing in a share
const (
	asOwner   = "owner"
	asInvited = "invited"
	asJoined  = "joined"
)

// shareAccess loads the share of the path for the caller: its owner or a member (invited or joined). Anything else,
// also a share that doesn't exist, is a plain 404.
func (a *App) shareAccess(w http.ResponseWriter, r *http.Request, u *user) (*shareRow, string, int, bool) {
	return a.shareAccessIn(w, a.db, r.PathValue("id"), u)
}

func (a *App) shareAccessIn(w http.ResponseWriter, q queryRower, id string, u *user) (*shareRow, string, int, bool) {
	if !idRe.MatchString(id) {
		fail(w, 404, "not found")
		return nil, "", 0, false
	}
	sh, err := loadShare(q, id)
	if err != nil {
		fail(w, 404, "not found")
		return nil, "", 0, false
	}
	if sh.Owner == u.ID {
		return sh, asOwner, roleAdd, true
	}
	var state string
	var role int
	if q.QueryRow(`SELECT state, role FROM share_members WHERE share_id=? AND user_id=?`, id, u.ID).Scan(&state, &role) != nil {
		fail(w, 404, "not found")
		return nil, "", 0, false
	}
	return sh, state, role, true
}

// seesItems: the owner and joined members see the share's photos; an invited person only the invitation.
func seesItems(state string) bool { return state == asOwner || state == asJoined }

// shareOpen: the share may grow (new members, links, photos): sharing is on for the server and for its owner.
func (a *App) shareOpen(sh *shareRow) bool { return a.sharingFor(sh.Owner) }

func kindByte(kind string) byte {
	switch kind {
	case "selection":
		return rosterSelection
	case "partner":
		return rosterPartner
	}
	return rosterAlbum
}

// ---- the roster checks of §6.2 ----

type memberAfter struct {
	userID string
	grant  string // base64, as stored
	sigPub []byte // the member's current sig_pubkey; only for a member added by this change
}

type linkAfter struct {
	id, wrapped string
	expires     int64
	hasPassword bool
}

type rosterWant struct {
	shareID, ownerID, kind string
	epoch, seq             int64
	nameEnc                string
	members                []memberAfter // after the change, any order
	links                  []linkAfter   // after the change, any order
	prev                   *roster       // the stored roster (nil when the share is new)
}

var errRosterSeq = errors.New("roster seq")

// maxRosterSeq: the highest roster seq taken, 2^53-1, the largest whole number the apps count exactly
const maxRosterSeq = 1<<53 - 1

// checkRoster parses the roster a change brings and checks that it says what the change does, and that the owner
// signed it: share id, owner, kind, epoch, seq above the stored one (want.seq is the lowest taken), the name, exactly the members after the
// change (a member added now with their current key's fingerprint, the others with the one they had, every grant's
// hash), exactly the links after the change. Returns the parsed roster, whose roles the caller stores.
func (a *App) checkRoster(q queryRower, want rosterWant, rosterB64, sigB64 string) (*roster, error) {
	p, err1 := b64.DecodeString(rosterB64)
	sig, err2 := b64.DecodeString(sigB64)
	if err1 != nil || err2 != nil || len(sig) != hybridSigLen {
		return nil, errRoster
	}
	r, err := parseRoster(p)
	if err != nil {
		return nil, err
	}
	// at least one above the stored one, more allowed: the owner's devices sign one above the highest they saw, which
	// after a restore can be above the stored one (§2.7); never beyond what every app counts exactly
	if int64(r.Seq) < want.seq || r.Seq > maxRosterSeq {
		return nil, errRosterSeq
	}
	name, err := b64.DecodeString(want.nameEnc)
	if err != nil || r.ShareID != want.shareID || r.OwnerID != want.ownerID || r.Kind != kindByte(want.kind) ||
		int64(r.Epoch) != want.epoch || r.NameHash != hashB(name) {
		return nil, errRoster
	}
	ms := append([]memberAfter(nil), want.members...)
	sort.Slice(ms, func(i, j int) bool { return ms[i].userID < ms[j].userID })
	if len(ms) != len(r.Members) {
		return nil, errRoster
	}
	prevFP := map[string][32]byte{}
	if want.prev != nil {
		for _, m := range want.prev.Members {
			prevFP[m.UserID] = m.FP
		}
	}
	for i, m := range ms {
		e := r.Members[i]
		g, err := b64.DecodeString(m.grant)
		if err != nil || e.UserID != m.userID || e.GrantHash != hashB(g) {
			return nil, errRoster
		}
		if m.sigPub != nil {
			if e.FP != fingerprint(m.sigPub) {
				return nil, errRoster
			}
		} else if fp, ok := prevFP[m.userID]; !ok || fp != e.FP {
			return nil, errRoster
		}
	}
	// a partner share is view only and has no links (§19): every member's role in it is "can view"
	if want.kind == "partner" {
		for _, e := range r.Members {
			if e.Role != roleView {
				return nil, errRoster
			}
		}
		if len(r.Links) != 0 {
			return nil, errRoster
		}
	}
	ls := append([]linkAfter(nil), want.links...)
	sort.Slice(ls, func(i, j int) bool { return ls[i].id < ls[j].id })
	if len(ls) != len(r.Links) {
		return nil, errRoster
	}
	for i, l := range ls {
		e := r.Links[i]
		k, err := b64.DecodeString(l.wrapped)
		hp := byte(0)
		if l.hasPassword {
			hp = 1
		}
		if err != nil || e.LinkID != l.id || e.KeyHash != hashB(k) || e.ExpiresAt != uint64(l.expires) || e.HasPassword != hp {
			return nil, errRoster
		}
	}
	var ownerKey string
	if q.QueryRow(`SELECT sig_pubkey FROM users WHERE id=?`, want.ownerID).Scan(&ownerKey) != nil {
		return nil, errRoster
	}
	sp, err := b64.DecodeString(ownerKey)
	if err != nil || !verifyHybrid(sp, labelRoster, p, sig) {
		return nil, errRoster
	}
	return r, nil
}

// failRoster answers a roster that checkRoster refused.
func failRoster(w http.ResponseWriter, err error) {
	if errors.Is(err, errRosterSeq) {
		writeJSON(w, 409, map[string]string{"error": "the share changed meanwhile; load it again", "code": "roster_seq"})
		return
	}
	writeJSON(w, 400, map[string]string{"error": "the roster doesn't match the change", "code": "bad_roster"})
}

// currentMembers and currentLinks read the share's members and links (inside the change's transaction).
func currentMembers(q queryer, shareID string) ([]memberAfter, error) {
	rows, err := q.Query(`SELECT user_id, grant_enc FROM share_members WHERE share_id=?`, shareID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []memberAfter
	for rows.Next() {
		var m memberAfter
		if err := rows.Scan(&m.userID, &m.grant); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func currentLinks(q queryer, shareID string) ([]linkAfter, error) {
	rows, err := q.Query(`SELECT id, wrapped_key, expires_at, kdf<>'' FROM share_links WHERE share_id=?`, shareID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []linkAfter
	for rows.Next() {
		var l linkAfter
		if err := rows.Scan(&l.id, &l.wrapped, &l.expires, &l.hasPassword); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func storedRoster(sh *shareRow) *roster {
	p, err := b64.DecodeString(sh.Roster)
	if err != nil {
		return nil
	}
	r, _ := parseRoster(p)
	return r
}

type txer interface {
	Exec(query string, args ...any) (sql.Result, error)
}

// saveRoster stores a checked roster (only over the seq it was checked against) and the members' roles from it.
func saveRoster(tx txer, sh *shareRow, r *roster, rosterB64, sigB64 string) error {
	res, err := tx.Exec(`UPDATE shares SET roster=?, roster_sig=?, seq=? WHERE id=? AND seq=?`, rosterB64, sigB64, int64(r.Seq), sh.ID, sh.Seq)
	if rowsAffected(res, err) != 1 {
		return errRosterSeq
	}
	for _, m := range r.Members {
		if _, err := tx.Exec(`UPDATE share_members SET role=? WHERE share_id=? AND user_id=?`, int(m.Role), sh.ID, m.UserID); err != nil {
			return err
		}
	}
	return nil
}

// ---- the share list ----

type shareOwnerOut struct {
	UserID      string `json:"user_id"`
	Email       string `json:"email"`
	SigPubkey   string `json:"sig_pubkey"`
	IdentitySig string `json:"identity_sig"`
	// the two keys the identity statement signs besides sig_pubkey: without them it can't be checked (§2.3)
	Pubkey    string `json:"pubkey"`
	KEMPubkey string `json:"kem_pubkey"`
}

type shareMemberOut struct {
	UserID      string `json:"user_id"`
	Email       string `json:"email"`
	State       string `json:"state"`
	Role        string `json:"role"` // "view" or "add"
	SigPubkey   string `json:"sig_pubkey"`
	IdentitySig string `json:"identity_sig"`
	Pubkey      string `json:"pubkey"`
	KEMPubkey   string `json:"kem_pubkey"`
}

type shareLinkOut struct {
	ID          string `json:"id"`
	ExpiresAt   int64  `json:"expires_at"`
	HasPassword bool   `json:"has_password"`
	CreatedAt   int64  `json:"created_at"`
	LastUsedAt  int64  `json:"last_used_at"`
	Opens       int64  `json:"opens"`
	WrongRecent int64  `json:"wrong_recent"`
	OwnerCopy   string `json:"owner_copy"`
}

func roleName(role int) string {
	if role == roleView {
		return "view"
	}
	return "add"
}

// listShares answers every share the caller owns or is a member of (invited or joined), §6.2.
func (a *App) listShares(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	// the owner's device learns from needs_rotation that a new key is due, also for a link that expired since the
	// janitor last ran
	var expired []string
	if er, err := a.db.Query(`SELECT DISTINCT l.share_id FROM share_links l JOIN shares s ON s.id=l.share_id
		WHERE s.owner_id=? AND s.kind='album' AND l.expires_at<>0 AND l.expires_at<=?`, u.ID, a.now().Unix()); err == nil {
		for er.Next() {
			var id string
			if er.Scan(&id) == nil {
				expired = append(expired, id)
			}
		}
		er.Close()
	}
	for _, id := range expired {
		a.expireAlbumLinks(id)
	}
	// an invitation from someone the caller blocked is kept but not shown (safety.go)
	rows, err := a.db.Query(`SELECT `+shareCols+` FROM shares WHERE owner_id=? OR id IN (SELECT m.share_id FROM share_members m JOIN shares s ON s.id=m.share_id
		WHERE m.user_id=? AND `+notBlockedOwner+`) ORDER BY created_at, id`, u.ID, u.ID)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	var list []*shareRow
	for rows.Next() {
		if sh, err := scanShare(rows); err == nil {
			list = append(list, sh)
		}
	}
	rows.Close()
	if rows.Err() != nil {
		fail(w, 500, "server error")
		return
	}
	mine := a.sharingFor(u.ID)
	out := []map[string]any{}
	for _, sh := range list {
		x, err := a.shareOut(sh, u, mine)
		if err != nil {
			fail(w, 500, "server error")
			return
		}
		if x != nil {
			out = append(out, x)
		}
	}
	writeJSON(w, 200, map[string]any{"shares": out})
}

func (a *App) shareOut(sh *shareRow, u *user, mine bool) (map[string]any, error) {
	var owner shareOwnerOut
	if err := a.db.QueryRow(`SELECT id,email,sig_pubkey,identity_sig,pubkey,kem_pubkey FROM users WHERE id=?`, sh.Owner).Scan(&owner.UserID, &owner.Email, &owner.SigPubkey, &owner.IdentitySig, &owner.Pubkey, &owner.KEMPubkey); err != nil {
		return nil, err
	}
	state, key, role := asOwner, sh.OwnerWrap, roleAdd
	if sh.Owner != u.ID {
		if err := a.db.QueryRow(`SELECT state, grant_enc, role FROM share_members WHERE share_id=? AND user_id=?`, sh.ID, u.ID).Scan(&state, &key, &role); err != nil {
			return nil, nil // left meanwhile
		}
	}
	members := []shareMemberOut{}
	mrows, err := a.db.Query(`SELECT m.user_id, u.email, m.state, m.role, u.sig_pubkey, u.identity_sig, u.pubkey, u.kem_pubkey FROM share_members m JOIN users u ON u.id=m.user_id
		WHERE m.share_id=? ORDER BY m.user_id`, sh.ID)
	if err != nil {
		return nil, err
	}
	for mrows.Next() {
		var m shareMemberOut
		var role int
		if mrows.Scan(&m.UserID, &m.Email, &m.State, &role, &m.SigPubkey, &m.IdentitySig, &m.Pubkey, &m.KEMPubkey) == nil {
			m.Role = roleName(role)
			members = append(members, m)
		}
	}
	mrows.Close()
	var count int64
	a.db.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.state='ready' AND i.trashed_at IS NULL`, sh.ID).Scan(&count)
	open := a.shareOpen(sh)
	var next any
	if sh.NextEpoch.Valid {
		next = sh.NextEpoch.Int64
	}
	x := map[string]any{
		"id": sh.ID, "kind": sh.Kind, "owner": owner, "state": state, "role": roleName(role), "epoch": sh.Epoch, "next_epoch": next,
		"seq": sh.Seq, "rev": sh.Rev, "name_enc": sh.NameEnc, "key": key, "roster": sh.Roster, "roster_sig": sh.RosterSig,
		"members": members, "item_count": count, "created_at": sh.Created,
		// whether the caller may add photos now: owner or a member who can add, the share may grow, sharing on for them
		"can_add": seesItems(state) && role == roleAdd && open && mine,
		// the administrator turned sharing off for the server or the owner: the share stays readable but can't grow
		"frozen": !open,
	}
	if state == asOwner {
		x["needs_rotation"] = sh.NeedsRot
		links := []shareLinkOut{}
		lrows, err := a.db.Query(`SELECT id,expires_at,kdf<>'',created_at,last_used_at,opens,wrong_recent,owner_copy FROM share_links WHERE share_id=? ORDER BY created_at, id`, sh.ID)
		if err != nil {
			return nil, err
		}
		for lrows.Next() {
			var l shareLinkOut
			if lrows.Scan(&l.ID, &l.ExpiresAt, &l.HasPassword, &l.CreatedAt, &l.LastUsedAt, &l.Opens, &l.WrongRecent, &l.OwnerCopy) == nil {
				links = append(links, l)
			}
		}
		lrows.Close()
		x["links"] = links
	}
	return x, nil
}

// ---- making, renaming, stopping ----

type createShareReq struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	NameEnc   string `json:"name_enc"`
	OwnerWrap string `json:"owner_wrap"`
	Roster    string `json:"roster"`
	RosterSig string `json:"roster_sig"`
}

// createShare makes a share (epoch 1, seq 1, no members, no links): of an album the caller owns, or a selection.
func (a *App) createShare(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req createShareReq
	if !readJSONMax(w, r, &req, 256<<10) {
		return
	}
	if !idRe.MatchString(req.ID) || (req.Kind != "album" && req.Kind != "selection" && req.Kind != "partner") || !nameOK(req.NameEnc) || checkLen(req.OwnerWrap, wrappedLen) != nil {
		fail(w, 400, "invalid request")
		return
	}
	if !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	var n int
	if req.Kind == "album" {
		tx.QueryRow(`SELECT COUNT(*) FROM albums WHERE id=? AND user_id=?`, req.ID, u.ID).Scan(&n)
		if n != 1 {
			fail(w, 404, "not found")
			return
		}
	} else if tx.QueryRow(`SELECT COUNT(*) FROM albums WHERE id=?`, req.ID).Scan(&n); n != 0 {
		fail(w, 409, "this id is taken")
		return
	}
	tx.QueryRow(`SELECT COUNT(*) FROM shares WHERE id=?`, req.ID).Scan(&n)
	if n != 0 {
		fail(w, 409, "already shared")
		return
	}
	// one partner share per account: the library is shared once, with everyone it is shared with (§19)
	if req.Kind == "partner" {
		if tx.QueryRow(`SELECT COUNT(*) FROM shares WHERE owner_id=? AND kind='partner'`, u.ID).Scan(&n); n != 0 {
			writeJSON(w, 409, map[string]string{"error": "your library is already shared", "code": "partner_exists"})
			return
		}
	}
	tx.QueryRow(`SELECT COUNT(*) FROM shares WHERE owner_id=?`, u.ID).Scan(&n)
	if n >= maxSharesOwned {
		fail(w, 400, "too many shares")
		return
	}
	want := rosterWant{shareID: req.ID, ownerID: u.ID, kind: req.Kind, epoch: 1, seq: 1, nameEnc: req.NameEnc}
	if _, err := a.checkRoster(tx, want, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	if _, err := tx.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,?,1,?,?,?,?,1,?)`,
		req.ID, u.ID, req.Kind, req.NameEnc, req.OwnerWrap, req.Roster, req.RosterSig, a.now().Unix()); err != nil {
		fail(w, 409, "couldn't create the share")
		return
	}
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.changed(u.ID, tShares)
	writeJSON(w, 201, map[string]bool{"ok": true})
}

type rosterReq struct {
	NameEnc   *string `json:"name_enc"`
	Roster    string  `json:"roster"`
	RosterSig string  `json:"roster_sig"`
}

// patchShare renames the share (its own name copy; the app renames the private album too) or changes members' roles:
// a new roster, with the same members and links.
func (a *App) patchShare(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req rosterReq
	if !readJSONMax(w, r, &req, 256<<10) {
		return
	}
	if req.NameEnc != nil && !nameOK(*req.NameEnc) {
		fail(w, 400, "invalid request")
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	sh, state, _, ok := a.shareAccessIn(w, tx, r.PathValue("id"), u)
	if !ok {
		return
	}
	if state != asOwner {
		fail(w, 404, "not found")
		return
	}
	name := sh.NameEnc
	if req.NameEnc != nil {
		name = *req.NameEnc
	}
	members, err1 := currentMembers(tx, sh.ID)
	links, err2 := currentLinks(tx, sh.ID)
	if err1 != nil || err2 != nil {
		fail(w, 500, "server error")
		return
	}
	want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: sh.Epoch, seq: sh.Seq + 1, nameEnc: name, members: members, links: links, prev: storedRoster(sh)}
	ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
	if err != nil {
		failRoster(w, err)
		return
	}
	if _, err := tx.Exec(`UPDATE shares SET name_enc=? WHERE id=?`, name, sh.ID); err != nil {
		fail(w, 500, "server error")
		return
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.pingPeople(people)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// stopSharing deletes the share: members, rows and links go (the album stays the owner's, private). Also allowed while
// sharing is turned off.
func (a *App) stopSharing(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if state != asOwner {
		fail(w, 404, "not found")
		return
	}
	people := a.sharePeople(a.db, sh.ID)
	res, err := a.db.Exec(`DELETE FROM shares WHERE id=? AND owner_id=?`, sh.ID, u.ID)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.linkSess.dropShare(sh.ID)
	if sh.Kind == "partner" {
		a.audit(u.Email, "stopped sharing their library", "", "")
	} else {
		a.audit(u.Email, "stopped sharing an album", "", "")
	}
	a.pingPeople(people)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- members ----

type inviteReq2 struct {
	UserID    string `json:"user_id"`
	Grant     string `json:"grant"`
	Roster    string `json:"roster"`
	RosterSig string `json:"roster_sig"`
}

func validGrant(g string) bool {
	b, err := b64.DecodeString(g)
	return err == nil && len(b) == grantLen && b[0] == 0x03
}

// inviteMember invites an account to the album's share: its grant and the new roster with it. The invitee gets a
// notice and sees only the invitation until they accept (§3.2).
func (a *App) inviteMember(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req inviteReq2
	if !readJSONMax(w, r, &req, 256<<10) {
		return
	}
	if !idRe.MatchString(req.UserID) || !validGrant(req.Grant) {
		fail(w, 400, "invalid request")
		return
	}
	if idRe.MatchString(r.PathValue("id")) {
		a.expireAlbumLinks(r.PathValue("id"))
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	sh, state, _, ok := a.shareAccessIn(w, tx, r.PathValue("id"), u)
	if !ok {
		return
	}
	if state != asOwner || (sh.Kind != "album" && sh.Kind != "partner") {
		fail(w, 404, "not found")
		return
	}
	if !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	if sh.NeedsRot || a.expiredLinkIn(tx, sh) {
		writeJSON(w, 409, map[string]string{"error": "make the new key first", "code": "needs_rotation"})
		return
	}
	var email, sigPub, kem string
	var off int
	if req.UserID == u.ID || tx.QueryRow(`SELECT email, sig_pubkey, kem_pubkey, sharing_off FROM users WHERE id=? AND status='active'`, req.UserID).
		Scan(&email, &sigPub, &kem, &off) != nil || sigPub == "" || kem == "" || off != 0 {
		fail(w, 404, "not found")
		return
	}
	// the owner blocked this person: said to the owner only (the blocked person learns nothing)
	if a.blocked(tx, u.ID, req.UserID) {
		writeJSON(w, 409, map[string]string{"error": "you blocked this person; unblock them first", "code": "blocked"})
		return
	}
	var n int
	if tx.QueryRow(`SELECT COUNT(*) FROM share_members WHERE share_id=? AND user_id=?`, sh.ID, req.UserID).Scan(&n); n != 0 {
		fail(w, 409, "already a member")
		return
	}
	if tx.QueryRow(`SELECT COUNT(*) FROM share_members WHERE share_id=?`, sh.ID).Scan(&n); n >= maxShareMembers || (sh.Kind == "partner" && n >= maxPartnerMembers) {
		fail(w, 400, "too many members")
		return
	}
	// Only memberships the person accepted count toward maxMemberships; open invitations have their own caps, from
	// everyone and from this owner, so no single account can use up the slots every other inviter needs.
	if tx.QueryRow(`SELECT COUNT(*) FROM share_members WHERE user_id=? AND state='joined'`, req.UserID).Scan(&n); n >= maxMemberships {
		fail(w, 400, "this person is in too many shared albums")
		return
	}
	// invitations from people the invitee blocked don't take their slots (they are kept unseen, safety.go)
	if tx.QueryRow(`SELECT COUNT(*) FROM share_members m JOIN shares s ON s.id=m.share_id WHERE m.user_id=? AND m.state='invited' AND `+notBlockedOwner, req.UserID).Scan(&n); n >= maxPendingInvites {
		fail(w, 400, "this person has too many open invitations")
		return
	}
	if tx.QueryRow(`SELECT COUNT(*) FROM share_members m JOIN shares s ON s.id=m.share_id WHERE m.user_id=? AND m.state='invited' AND s.owner_id=?`,
		req.UserID, u.ID).Scan(&n); n >= maxPendingPair {
		fail(w, 400, "this person has too many open invitations from you")
		return
	}
	// counted at once (as reports.take), so parallel invitations can't pass the hour's limit together; given back
	// when the invitation doesn't go through
	counted, ok := a.invites.takeIn(u.ID)
	if !ok {
		fail(w, 429, "too many invitations, try again later")
		return
	}
	sent := false
	defer func() {
		if !sent {
			a.invites.giveIn(u.ID, counted)
		}
	}()
	members, err1 := currentMembers(tx, sh.ID)
	links, err2 := currentLinks(tx, sh.ID)
	sp, err3 := b64.DecodeString(sigPub)
	if err1 != nil || err2 != nil || err3 != nil {
		fail(w, 500, "server error")
		return
	}
	members = append(members, memberAfter{userID: req.UserID, grant: req.Grant, sigPub: sp})
	want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: sh.Epoch, seq: sh.Seq + 1, nameEnc: sh.NameEnc, members: members, links: links, prev: storedRoster(sh)}
	ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
	if err != nil {
		failRoster(w, err)
		return
	}
	if _, err := tx.Exec(`INSERT INTO share_members(share_id,user_id,state,grant_enc,invited_at) VALUES (?,?,'invited',?,?)`, sh.ID, req.UserID, req.Grant, a.now().Unix()); err != nil {
		fail(w, 500, "server error")
		return
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	sent = true // counts every invitation sent, not only refused ones
	if sh.Kind == "partner" {
		a.notifyActor(req.UserID, noticePartnerInvited, u.Email)
		a.audit(u.Email, "shared their library with", email, "")
	} else {
		a.notifyActor(req.UserID, noticeShareInvited, u.Email)
		a.audit(u.Email, "shared an album with", email, "")
	}
	a.pingPeople(people)
	writeJSON(w, 201, map[string]bool{"ok": true})
}

// acceptShare: the invited person's device checked the owner's signature and accepts; only from now on are the photos
// listed and served to them. Not while sharing is turned off (for the server, the owner or them): accepting grows the
// share.
func (a *App) acceptShare(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if state != asInvited || a.blocked(a.db, u.ID, sh.Owner) {
		fail(w, 404, "not found")
		return
	}
	if !a.shareOpen(sh) || !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	// open invitations don't count toward maxMemberships (inviteMember), so the cap is kept here
	var joined int
	if a.db.QueryRow(`SELECT COUNT(*) FROM share_members WHERE user_id=? AND state='joined'`, u.ID).Scan(&joined); joined >= maxMemberships {
		fail(w, 400, "you are in too many shared albums")
		return
	}
	res, err := a.db.Exec(`UPDATE share_members SET state='joined', joined_at=? WHERE share_id=? AND user_id=? AND state='invited'
		AND (SELECT COUNT(*) FROM share_members WHERE user_id=? AND state='joined') < ?`, a.now().Unix(), sh.ID, u.ID, u.ID, maxMemberships)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	var ownerEmail string
	a.db.QueryRow(`SELECT email FROM users WHERE id=?`, sh.Owner).Scan(&ownerEmail)
	a.notifyActor(sh.Owner, noticeShareJoined, u.Email)
	a.audit(u.Email, "joined a shared album of", ownerEmail, "")
	a.pingShares(sh.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

type removeReq struct {
	Roster    string `json:"roster"`
	RosterSig string `json:"roster_sig"`
}

// removeMember: the owner removes a member (with the new roster), or a member leaves or declines (no roster: the
// owner's device signs the next one at the new epoch). The person's photos leave the share with them, in the same
// transaction; the share needs a new epoch (trigger). Also while sharing is turned off.
func (a *App) removeMember(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	uid := r.PathValue("uid")
	var req removeReq
	if r.ContentLength != 0 {
		if !readJSONMax(w, r, &req, 256<<10) {
			return
		}
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	sh, state, _, ok := a.shareAccessIn(w, tx, r.PathValue("id"), u)
	if !ok {
		return
	}
	byOwner := state == asOwner
	if !idRe.MatchString(uid) || (byOwner && uid == u.ID) || (!byOwner && uid != u.ID) {
		fail(w, 404, "not found")
		return
	}
	var n int
	if tx.QueryRow(`SELECT COUNT(*) FROM share_members WHERE share_id=? AND user_id=?`, sh.ID, uid).Scan(&n); n != 1 {
		fail(w, 404, "not found")
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if _, err := tx.Exec(`DELETE FROM share_items WHERE share_id=? AND item_id IN (SELECT id FROM items WHERE user_id=?)`, sh.ID, uid); err != nil {
		fail(w, 500, "server error")
		return
	}
	if _, err := tx.Exec(`DELETE FROM share_members WHERE share_id=? AND user_id=?`, sh.ID, uid); err != nil {
		fail(w, 500, "server error")
		return
	}
	if byOwner {
		members, err1 := currentMembers(tx, sh.ID)
		links, err2 := currentLinks(tx, sh.ID)
		if err1 != nil || err2 != nil {
			fail(w, 500, "server error")
			return
		}
		want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: sh.Epoch, seq: sh.Seq + 1, nameEnc: sh.NameEnc, members: members, links: links, prev: storedRoster(sh)}
		ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
		if err != nil {
			failRoster(w, err)
			return
		}
		if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
			failRoster(w, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	var ownerEmail, otherEmail string
	a.db.QueryRow(`SELECT email FROM users WHERE id=?`, sh.Owner).Scan(&ownerEmail)
	a.db.QueryRow(`SELECT email FROM users WHERE id=?`, uid).Scan(&otherEmail)
	if byOwner {
		a.notifyActor(uid, noticeShareRemoved, u.Email)
		a.audit(u.Email, "removed someone from a shared album", otherEmail, "")
	} else {
		a.notifyActor(sh.Owner, noticeShareLeft, u.Email)
		a.audit(u.Email, "left a shared album of", ownerEmail, "")
	}
	a.pingPeople(people)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- the share's photos ----

// shareCursorRe: "<sync epoch>.<share epoch>.<rev>". A cursor of another share epoch answers "reset": after a new key
// every row's wrap is new.
var shareCursorRe = regexp.MustCompile(`^([0-9a-f]{16})\.([0-9]{1,10})\.([0-9]{1,19})$`)

func (a *App) shareCursor(sh *shareRow, rev int64) string {
	return fmt.Sprintf("%s.%d.%d", a.setting("sync_epoch"), sh.Epoch, rev)
}

const shareItemCols = `si.item_id,i.kind,i.size_bytes,i.segment_count,i.has_thumb,i.has_preview,i.created_at,i.user_id,si.added_at,si.key_wrap,si.meta_enc,si.orig`

func scanShareItem(rows *sql.Rows, extra ...any) (map[string]any, int, error) {
	var id, kind, owner, key, meta string
	var size, count, created, added int64
	var th, pv, orig bool
	if err := rows.Scan(append([]any{&id, &kind, &size, &count, &th, &pv, &created, &owner, &added, &key, &meta, &orig}, extra...)...); err != nil {
		return nil, 0, err
	}
	return map[string]any{"id": id, "kind": kind, "size": size, "segment_count": count, "has_thumb": th, "has_preview": pv, "created_at": created,
		"added_by": owner, "added_at": added, "key_wrap": key, "meta_enc": meta, "orig": orig}, len(key) + len(meta), nil
}

// listShareItems lists the share's photos for the owner and joined members: paged (?after=<added_at>.<id>), or what
// changed after a cursor (?since). Only finished photos not in the trash, as albums.
func (a *App) listShareItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	if r.URL.Query().Has("since") {
		a.shareItemsSince(w, r, sh)
		return
	}
	ts, after, has, ok := pageAfter(r)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	q, args := `SELECT `+shareItemCols+` FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND i.state='ready' AND i.trashed_at IS NULL`, []any{sh.ID}
	if has {
		q, args = q+` AND (si.added_at > ? OR (si.added_at = ? AND si.item_id > ?))`, append(args, ts, ts, after)
	}
	rows, err := a.db.QueryContext(r.Context(), q+` ORDER BY si.added_at, si.item_id LIMIT ?`, append(args, listPage)...)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	next, sent := "", 0
	for sent < pageBytes && rows.Next() {
		it, n, err := scanShareItem(rows)
		if err != nil {
			continue
		}
		out = append(out, it)
		next = fmt.Sprintf("%d.%s", it["added_at"], it["id"])
		sent += n
	}
	if !donePage(w, rows) {
		return
	}
	if len(out) < listPage && sent < pageBytes {
		next = ""
	}
	writeJSON(w, 200, map[string]any{"items": out, "removed": []string{}, "next": next, "cursor": a.shareCursor(sh, sh.Rev), "reset": false, "more": false})
}

// shareItemsSince answers ?since: the rows changed after the cursor (a row whose photo is no longer shown comes as
// removed) and the tombstones, in number order, a page at a time ("more"). "reset" for a cursor of another sync or
// share epoch, ahead of the share, below its tombstone floor, or with more than maxShareRemovals removals.
func (a *App) shareItemsSince(w http.ResponseWriter, r *http.Request, sh *shareRow) {
	m := shareCursorRe.FindStringSubmatch(r.URL.Query().Get("since"))
	if m == nil {
		fail(w, 400, "invalid request")
		return
	}
	ep, err1 := strconv.ParseInt(m[2], 10, 64)
	since, err2 := strconv.ParseInt(m[3], 10, 64)
	if err1 != nil || err2 != nil {
		fail(w, 400, "invalid request")
		return
	}
	out := map[string]any{"items": []map[string]any{}, "removed": []string{}, "cursor": a.shareCursor(sh, sh.Rev), "next": "", "more": false, "reset": false}
	if m[1] != a.setting("sync_epoch") || ep != sh.Epoch || since > sh.Rev || since < sh.TombFloor {
		out["reset"] = true
		writeJSON(w, 200, out)
		return
	}
	var nt int
	if err := a.db.QueryRow(`SELECT COUNT(*) FROM (SELECT 1 FROM share_tombstones WHERE share_id=? AND rev>? AND rev<=? LIMIT ?)`,
		sh.ID, since, sh.Rev, maxShareRemovals+1).Scan(&nt); err != nil {
		fail(w, 500, "server error")
		return
	}
	if nt > maxShareRemovals {
		out["reset"] = true
		writeJSON(w, 200, out)
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT `+shareItemCols+`, si.rev, (i.state='ready' AND i.trashed_at IS NULL) FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND si.rev>? AND si.rev<=? ORDER BY si.rev LIMIT ?`, sh.ID, since, sh.Rev, listPage)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	items, removed := []map[string]any{}, []string{}
	upto, held, n := sh.Rev, 0, 0
	for rows.Next() {
		var rev int64
		var shown bool
		it, size, err := scanShareItem(rows, &rev, &shown)
		if err != nil {
			continue
		}
		if shown {
			items = append(items, it)
			held += size
		} else {
			removed = append(removed, it["id"].(string))
		}
		n++
		if n >= listPage || held >= pageBytes {
			upto = rev // the rest, rows and tombstones after this number, come with the next page
			break
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		fail(w, 500, "server error")
		return
	}
	trows, err := a.db.QueryContext(r.Context(), `SELECT DISTINCT item_id FROM share_tombstones WHERE share_id=? AND rev>? AND rev<=?`, sh.ID, since, upto)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	for trows.Next() {
		var id string
		if trows.Scan(&id) == nil {
			removed = append(removed, id)
		}
	}
	trows.Close()
	if err := trows.Err(); err != nil {
		fail(w, 500, "server error")
		return
	}
	out["items"], out["removed"] = items, removed
	if upto < sh.Rev {
		out["more"] = true
		out["cursor"] = a.shareCursor(sh, upto)
	}
	writeJSON(w, 200, out)
}

type shareItemIn struct {
	ID      string `json:"id"`
	KeyWrap string `json:"key_wrap"`
	MetaEnc string `json:"meta_enc"`
	Orig    *int   `json:"orig"`
}

type addShareReq struct {
	Epoch int64         `json:"epoch"`
	Items []shareItemIn `json:"items"`
}

// addShareItems adds the caller's own photos: finished, not in the trash, by the owner or a joined member who may add,
// while the share may grow and only under the current epoch (409 epoch_changed). The rows count toward the caller's
// storage (they own the photos). A photo added again replaces its row (a repair, a new wrap).
func (a *App) addShareItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req addShareReq
	if !readJSONMax(w, r, &req, 4<<20) {
		return
	}
	if len(req.Items) == 0 || len(req.Items) > shareAddBatch {
		fail(w, 400, "invalid request")
		return
	}
	seen := map[string]bool{}
	var charge int64
	for _, it := range req.Items {
		if !idRe.MatchString(it.ID) || seen[it.ID] || checkLen(it.KeyWrap, wrappedLen) != nil || !blobOK(it.MetaEnc, maxMetaBytes) || it.Orig == nil || (*it.Orig != 0 && *it.Orig != 1) {
			fail(w, 400, "invalid request")
			return
		}
		seen[it.ID] = true
		charge += int64(len(it.KeyWrap) + len(it.MetaEnc))
	}
	sh, state, role, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	if role != roleAdd {
		writeJSON(w, 403, map[string]string{"error": "you can view this album but not add to it", "code": "view_only"})
		return
	}
	if !a.shareOpen(sh) || !a.sharingFor(u.ID) {
		sharingOff(w)
		return
	}
	// what rows being replaced already count is given back first (a bound: settled exactly by the triggers)
	release, ok := a.reserveBytes(u.ID, charge)
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	a.expireAlbumLinks(sh.ID)
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	// again inside the transaction: a removal, a role change or a new epoch committed meanwhile wins
	cur, state, role, ok := a.shareAccessIn(w, tx, sh.ID, u)
	if !ok {
		return
	}
	if !seesItems(state) || role != roleAdd {
		fail(w, 404, "not found")
		return
	}
	if req.Epoch != cur.Epoch {
		writeJSON(w, 409, map[string]any{"error": "the album's key changed; load it again", "code": "epoch_changed", "epoch": cur.Epoch})
		return
	}
	// someone lost access and still holds the current key: nothing new goes in under it until the owner's new epoch
	// (as for invitations and links)
	if cur.NeedsRot || a.expiredLinkIn(tx, cur) {
		writeJSON(w, 409, map[string]string{"error": "the album's key is being renewed; try again after", "code": "needs_rotation"})
		return
	}
	var inShare, mine int64
	tx.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=?`, sh.ID).Scan(&inShare)
	tx.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE i.user_id=?`, u.ID).Scan(&mine)
	var fresh int64
	for _, it := range req.Items {
		var n int
		tx.QueryRow(`SELECT COUNT(*) FROM items WHERE id=? AND user_id=? AND state='ready' AND trashed_at IS NULL`, it.ID, u.ID).Scan(&n)
		if n != 1 {
			fail(w, 404, "not found")
			return
		}
		tx.QueryRow(`SELECT COUNT(*) FROM share_items WHERE share_id=? AND item_id=?`, sh.ID, it.ID).Scan(&n)
		if n == 0 {
			fresh++
		}
	}
	// a partner share holds the whole library: only the account's cap on share rows bounds it (§19)
	if (cur.Kind != "partner" && inShare+fresh > maxShareItems) || mine+fresh > maxShareRowsOwned {
		fail(w, 400, "too many photos in shared albums")
		return
	}
	now := a.now().Unix()
	for _, it := range req.Items {
		if _, err := tx.Exec(`INSERT INTO share_items(share_id,item_id,key_wrap,meta_enc,orig,added_at) VALUES (?,?,?,?,?,?)
			ON CONFLICT(share_id,item_id) DO UPDATE SET key_wrap=excluded.key_wrap, meta_enc=excluded.meta_enc, orig=excluded.orig`,
			sh.ID, it.ID, it.KeyWrap, it.MetaEnc, *it.Orig, now); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.pingPeople(people)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// putShareMeta replaces the shared copy of a photo's metadata, by the photo's owner after an edit (§3.6); base as for
// PUT /api/items/{id}/meta.
func (a *App) putShareMeta(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		MetaEnc string  `json:"meta_enc"`
		Base    *string `json:"base"`
		// Orig 0: members no longer get the original (the place or date was changed after sharing, §3.6). Only ever
		// lowered here: an original is given out again only by adding the photo again.
		Orig *int `json:"orig"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if !blobOK(req.MetaEnc, maxMetaBytes) || (req.Base != nil && !sha256Hex.MatchString(*req.Base)) || (req.Orig != nil && *req.Orig != 0) {
		fail(w, 400, "invalid request")
		return
	}
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	iid := r.PathValue("item")
	var old string
	if !seesItems(state) || !idRe.MatchString(iid) || a.db.QueryRow(`SELECT si.meta_enc FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND si.item_id=? AND i.user_id=?`, sh.ID, iid, u.ID).Scan(&old) != nil {
		fail(w, 404, "not found")
		return
	}
	if req.Base != nil && metaDigest(old) != *req.Base {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	release, ok := a.reserveBytes(u.ID, int64(len(req.MetaEnc)-len(old)))
	if !ok {
		fail(w, 413, "this would go over your storage limit")
		return
	}
	defer release()
	res, err := a.db.Exec(`UPDATE share_items SET meta_enc=?, orig=CASE WHEN ? THEN 0 ELSE orig END WHERE share_id=? AND item_id=? AND meta_enc=?`,
		req.MetaEnc, req.Orig != nil, sh.ID, iid, old)
	if rowsAffected(res, err) != 1 {
		fail(w, 409, "the item changed meanwhile")
		return
	}
	a.pingShares(sh.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// removeShareItem takes a photo out of the share (never deletes it): the share's owner any, a member only their own.
func (a *App) removeShareItem(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	iid := r.PathValue("item")
	if !idRe.MatchString(iid) || !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	q, args := `DELETE FROM share_items WHERE share_id=? AND item_id=?`, []any{sh.ID, iid}
	if state != asOwner {
		q, args = q+` AND item_id IN (SELECT id FROM items WHERE user_id=?)`, append(args, u.ID)
	}
	res, err := a.db.Exec(q, args...)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not found")
		return
	}
	a.pingShares(sh.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// shareItemFile finds a shared photo's file for someone allowed to see the share's photos: the photo is in the share,
// finished and not in the trash; the original's segments only where its row allows (orig = 1), or for its owner.
func (a *App) shareItemFile(shareID, iid, kind, nStr, viewer string) (string, bool) {
	if !idRe.MatchString(iid) {
		return "", false
	}
	var count int64
	var orig bool
	var owner string
	if a.db.QueryRow(`SELECT i.segment_count, si.orig, i.user_id FROM share_items si JOIN items i ON i.id=si.item_id
		WHERE si.share_id=? AND si.item_id=? AND i.state='ready' AND i.trashed_at IS NULL`, shareID, iid).Scan(&count, &orig, &owner) != nil {
		return "", false
	}
	name := kind
	if kind == "seg" {
		if !orig && owner != viewer {
			return "", false
		}
		n, err := strconv.ParseInt(nStr, 10, 64)
		if err != nil || n < 0 || n >= count {
			return "", false
		}
		name = fmt.Sprintf("seg%06d", n)
	}
	return filepath.Join(a.itemDir(iid), name), true
}

func serveFile(w http.ResponseWriter, r *http.Request, path string) {
	f, err := os.Open(path)
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", time.Time{}, f)
}

func (a *App) shareBlob(kind string) func(http.ResponseWriter, *http.Request, *user, *session) {
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		sh, state, _, ok := a.shareAccess(w, r, u)
		if !ok {
			return
		}
		path, ok := a.shareItemFile(sh.ID, r.PathValue("item"), kind, r.PathValue("n"), u.ID)
		if !seesItems(state) || !ok {
			fail(w, 404, "not found")
			return
		}
		serveFile(w, r, path)
	}
}

// writeThumbs answers a batch of thumbnails as POST /api/items/thumbs does, for the ids in have.
func (a *App) writeThumbs(w http.ResponseWriter, ids []string, have map[string]bool) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	var buf bytes.Buffer
	for _, id := range ids {
		var b []byte
		if have[id] {
			b = readSmall(filepath.Join(a.itemDir(id), "thumb"), maxThumbBytes)
		}
		if b == nil {
			buf.Write([]byte{0xFF, 0xFF, 0xFF, 0xFF})
		} else {
			n := len(b)
			buf.Write([]byte{byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)})
			buf.Write(b)
		}
		if buf.Len() > 256<<10 {
			w.Write(buf.Bytes())
			buf.Reset()
		}
	}
	w.Write(buf.Bytes())
}

// thumbIDs reads and checks a thumbnail batch's ids.
func thumbIDs(w http.ResponseWriter, r *http.Request) ([]string, bool) {
	var req idsReq
	if !readJSON(w, r, &req) {
		return nil, false
	}
	if len(req.ItemIDs) == 0 || len(req.ItemIDs) > thumbBatch {
		fail(w, 400, "invalid request")
		return nil, false
	}
	for _, id := range req.ItemIDs {
		if !idRe.MatchString(id) {
			fail(w, 400, "invalid request")
			return nil, false
		}
	}
	return req.ItemIDs, true
}

// sharedWithThumb is which of the ids are photos of the share that are shown and have a thumbnail.
func (a *App) sharedWithThumb(shareID string, ids []string) (map[string]bool, error) {
	args := []any{shareID}
	for _, id := range ids {
		args = append(args, id)
	}
	rows, err := a.db.Query(`SELECT si.item_id FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.has_thumb=1
		AND i.state='ready' AND i.trashed_at IS NULL AND si.item_id IN (?`+strings.Repeat(",?", len(ids)-1)+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	have := map[string]bool{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			have[id] = true
		}
	}
	return have, rows.Err()
}

func (a *App) shareThumbs(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	ids, ok := thumbIDs(w, r)
	if !ok {
		return
	}
	sh, state, _, ok := a.shareAccess(w, r, u)
	if !ok {
		return
	}
	if !seesItems(state) {
		fail(w, 404, "not found")
		return
	}
	have, err := a.sharedWithThumb(sh.ID, ids)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.writeThumbs(w, ids, have)
}

// ---- a new epoch (§3.8) ----

// ownedShare loads the share of the path for its owner only (404 for everyone else).
func (a *App) ownedShare(w http.ResponseWriter, q queryRower, r *http.Request, u *user) (*shareRow, bool) {
	sh, state, _, ok := a.shareAccessIn(w, q, r.PathValue("id"), u)
	if !ok {
		return nil, false
	}
	if state != asOwner {
		fail(w, 404, "not found")
		return nil, false
	}
	return sh, true
}

// rotateStart begins epoch n+1: the rows' wraps under the new key are collected in next_wrap until the commit.
// Starting again (an interrupted rotation, or another of the owner's devices) clears what was collected before and
// gives a new rotation id: the batches and the commit carry it, so a device whose rotation was replaced meanwhile gets
// 409 rotation_replaced and can't mix its wraps (under its own new key) with the other device's.
func (a *App) rotateStart(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Epoch int64 `json:"epoch"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	sh, ok := a.ownedShare(w, tx, r, u)
	if !ok {
		return
	}
	if req.Epoch != sh.Epoch+1 {
		writeJSON(w, 409, map[string]any{"error": "the epoch must be the next one", "code": "epoch_changed", "epoch": sh.Epoch})
		return
	}
	if _, err := tx.Exec(`UPDATE share_items SET next_wrap=NULL WHERE share_id=? AND next_wrap IS NOT NULL`, sh.ID); err != nil {
		fail(w, 500, "server error")
		return
	}
	rot := randID()
	if _, err := tx.Exec(`UPDATE shares SET next_epoch=?, rotation_id=? WHERE id=?`, req.Epoch, rot, sh.ID); err != nil {
		fail(w, 500, "server error")
		return
	}
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "rotation": rot})
}

// rotationUnderWay answers 409 unless the request's epoch and rotation id are the ones the last start set: no new epoch
// under way (epoch_changed), or another start replaced this one (rotation_replaced).
func rotationUnderWay(w http.ResponseWriter, sh *shareRow, epoch int64, rotation string) bool {
	if !sh.NextEpoch.Valid || sh.NextEpoch.Int64 != epoch {
		writeJSON(w, 409, map[string]any{"error": "no such new epoch under way", "code": "epoch_changed", "epoch": sh.Epoch})
		return false
	}
	if !sh.RotationID.Valid || !ctEqual(sh.RotationID.String, rotation) {
		writeJSON(w, 409, map[string]any{"error": "another device started the album's new key", "code": "rotation_replaced"})
		return false
	}
	return true
}

// rotateRows lists every row of the share with its wrap, for the owner's new epoch, paged by item id (?after=<id>):
// photos in the trash and unfinished ones too, which the album's list leaves out but whose rows the commit needs a new
// wrap for (a photo restored from the trash must open under the new key). Only ids and wraps: nothing the owner's
// device doesn't already hold for the rows it can see.
func (a *App) rotateRows(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	sh, ok := a.ownedShare(w, a.db, r, u)
	if !ok {
		return
	}
	after := r.URL.Query().Get("after")
	if after != "" && !idRe.MatchString(after) {
		fail(w, 400, "invalid request")
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT item_id, key_wrap FROM share_items WHERE share_id=? AND item_id > ? ORDER BY item_id LIMIT ?`, sh.ID, after, rotateListPage)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer rows.Close()
	out := []map[string]string{}
	for rows.Next() {
		var id, wrap string
		if rows.Scan(&id, &wrap) == nil {
			out = append(out, map[string]string{"id": id, "key_wrap": wrap})
		}
	}
	if !donePage(w, rows) {
		return
	}
	next := ""
	if len(out) == rotateListPage {
		next = out[len(out)-1]["id"]
	}
	writeJSON(w, 200, map[string]any{"items": out, "next": next})
}

// rotateItems stores rows' wraps under the new key. They count toward the photos' owners' storage like the rest of the
// rows, but aren't refused at the limit: a member at their limit must not be able to hold up the owner's new key.
func (a *App) rotateItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req struct {
		Epoch    int64  `json:"epoch"`
		Rotation string `json:"rotation"`
		Items    []struct {
			ID      string `json:"id"`
			KeyWrap string `json:"key_wrap"`
		} `json:"items"`
	}
	if !readJSONMax(w, r, &req, 1<<20) {
		return
	}
	if len(req.Items) == 0 || len(req.Items) > rotateBatch || !idRe.MatchString(req.Rotation) {
		fail(w, 400, "invalid request")
		return
	}
	for _, it := range req.Items {
		if !idRe.MatchString(it.ID) || checkLen(it.KeyWrap, wrappedLen) != nil {
			fail(w, 400, "invalid request")
			return
		}
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	sh, ok := a.ownedShare(w, tx, r, u)
	if !ok {
		return
	}
	if !rotationUnderWay(w, sh, req.Epoch, req.Rotation) {
		return
	}
	updated := 0
	for _, it := range req.Items {
		// a row taken out meanwhile (its owner left) is simply not there any more
		res, err := tx.Exec(`UPDATE share_items SET next_wrap=? WHERE share_id=? AND item_id=?`, it.KeyWrap, sh.ID, it.ID)
		if err != nil {
			fail(w, 500, "server error")
			return
		}
		updated += int(rowsAffected(res, nil))
	}
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	writeJSON(w, 200, map[string]int{"updated": updated})
}

type commitReq struct {
	Epoch     int64             `json:"epoch"`
	Rotation  string            `json:"rotation"`
	NameEnc   string            `json:"name_enc"`
	OwnerWrap string            `json:"owner_wrap"`
	Grants    map[string]string `json:"grants"`
	Links     map[string]string `json:"links"`
	Roster    string            `json:"roster"`
	RosterSig string            `json:"roster_sig"`
	// the old epoch's comment key wrapped under the new one (comments.go); absent from apps before comments
	PrevWrap *string `json:"prev_wrap"`
}

// rotateCommit swaps everything to the new epoch in one transaction: every row's wrap, every remaining member's grant,
// every link's key, the name, the owner's copy, the roster. 409 {missing} when a row has no new wrap yet (added under the
// old epoch meanwhile); 409 when the grants or links don't name exactly the current members and links.
func (a *App) rotateCommit(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req commitReq
	if !readJSONMax(w, r, &req, 1<<20) {
		return
	}
	if !nameOK(req.NameEnc) || checkLen(req.OwnerWrap, wrappedLen) != nil || !idRe.MatchString(req.Rotation) ||
		(req.PrevWrap != nil && checkLen(*req.PrevWrap, wrappedLen) != nil) {
		fail(w, 400, "invalid request")
		return
	}
	for uid, g := range req.Grants {
		if !idRe.MatchString(uid) || !validGrant(g) {
			fail(w, 400, "invalid request")
			return
		}
	}
	for lid, k := range req.Links {
		if !idRe.MatchString(lid) || checkLen(k, wrappedLen) != nil {
			fail(w, 400, "invalid request")
			return
		}
	}
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	sh, ok := a.ownedShare(w, tx, r, u)
	if !ok {
		return
	}
	if !rotationUnderWay(w, sh, req.Epoch, req.Rotation) {
		return
	}
	mrows, err := tx.Query(`SELECT item_id FROM share_items WHERE share_id=? AND next_wrap IS NULL ORDER BY item_id LIMIT ?`, sh.ID, rotateBatch)
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	missing := []string{}
	for mrows.Next() {
		var id string
		if mrows.Scan(&id) == nil {
			missing = append(missing, id)
		}
	}
	mrows.Close()
	if len(missing) > 0 {
		writeJSON(w, 409, map[string]any{"error": "some photos have no new key yet", "code": "missing", "missing": missing})
		return
	}
	members, err1 := currentMembers(tx, sh.ID)
	links, err2 := currentLinks(tx, sh.ID)
	if err1 != nil || err2 != nil {
		fail(w, 500, "server error")
		return
	}
	if len(members) != len(req.Grants) || len(links) != len(req.Links) {
		writeJSON(w, 409, map[string]string{"error": "the members or links changed meanwhile; load the album again", "code": "members_changed"})
		return
	}
	for i, m := range members {
		g, ok := req.Grants[m.userID]
		if !ok {
			writeJSON(w, 409, map[string]string{"error": "the members or links changed meanwhile; load the album again", "code": "members_changed"})
			return
		}
		members[i].grant = g
	}
	for i, l := range links {
		k, ok := req.Links[l.id]
		if !ok {
			writeJSON(w, 409, map[string]string{"error": "the members or links changed meanwhile; load the album again", "code": "members_changed"})
			return
		}
		links[i].wrapped = k
	}
	want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: req.Epoch, seq: sh.Seq + 1, nameEnc: req.NameEnc, members: members, links: links, prev: storedRoster(sh)}
	ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
	if err != nil {
		failRoster(w, err)
		return
	}
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE share_items SET key_wrap=next_wrap, next_wrap=NULL WHERE share_id=?`, []any{sh.ID}},
		{`UPDATE shares SET epoch=?, next_epoch=NULL, rotation_id=NULL, needs_rotation=0, name_enc=?, owner_wrap=? WHERE id=?`, []any{req.Epoch, req.NameEnc, req.OwnerWrap, sh.ID}},
	} {
		if _, err := tx.Exec(q.sql, q.args...); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	for uid, g := range req.Grants {
		if _, err := tx.Exec(`UPDATE share_members SET grant_enc=? WHERE share_id=? AND user_id=?`, g, sh.ID, uid); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	for lid, k := range req.Links {
		if _, err := tx.Exec(`UPDATE share_links SET wrapped_key=? WHERE share_id=? AND id=?`, k, sh.ID, lid); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	// the chain to the old epoch's comments: its comment key under the new epoch's (comments.go)
	if req.PrevWrap != nil {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO share_ckeys(share_id,epoch,wrap) VALUES (?,?,?)`, sh.ID, sh.Epoch, *req.PrevWrap); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	a.pingPeople(people)
	writeJSON(w, 200, map[string]any{"ok": true, "epoch": req.Epoch})
}

// ---- upkeep ----

// pruneShareTombstones drops share tombstones older than tombRetention (and a share's beyond maxShareRemovals): a
// cursor from before them answers "reset".
func (a *App) pruneShareTombstones() {
	cutoff := a.now().Add(-tombRetention).Unix()
	tx, err := a.db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`UPDATE shares SET tomb_floor=MAX(tomb_floor, (SELECT MAX(rev) FROM share_tombstones t WHERE t.share_id=shares.id AND t.at<?))
		WHERE id IN (SELECT share_id FROM share_tombstones WHERE at<?)`, cutoff, cutoff); err != nil {
		return
	}
	if _, err := tx.Exec(`DELETE FROM share_tombstones WHERE at<?`, cutoff); err != nil {
		return
	}
	if _, err := tx.Exec(`UPDATE shares SET tomb_floor=MAX(tomb_floor,
			(SELECT rev FROM share_tombstones t WHERE t.share_id=shares.id ORDER BY rev DESC LIMIT 1 OFFSET ?))
		WHERE id IN (SELECT share_id FROM share_tombstones GROUP BY share_id HAVING COUNT(*) > ?)`, maxShareRemovals, maxShareRemovals); err != nil {
		return
	}
	if _, err := tx.Exec(`DELETE FROM share_tombstones WHERE rev<=(SELECT tomb_floor FROM shares WHERE id=share_tombstones.share_id)`); err != nil {
		return
	}
	tx.Commit()
}
