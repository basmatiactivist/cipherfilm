package main

import (
	"database/sql"
	"errors"
	"net/http"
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

func loadShare(q dbtx, id string) (*shareRow, error) {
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

func (a *App) shareAccessIn(w http.ResponseWriter, q dbtx, id string, u *user) (*shareRow, string, int, bool) {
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
		serverError(w, err)
		return
	}
	var list []*shareRow
	for rows.Next() {
		if sh, err := scanShare(rows); err == nil {
			list = append(list, sh)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, err)
		return
	}
	mine := a.sharingFor(u.ID)
	out := []map[string]any{}
	for _, sh := range list {
		x, err := a.shareOut(sh, u, mine)
		if err != nil {
			serverError(w, err)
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
	scanned(a.db.QueryRow(`SELECT COUNT(*) FROM share_items si JOIN items i ON i.id=si.item_id WHERE si.share_id=? AND i.state='ready' AND i.trashed_at IS NULL`, sh.ID).Scan(&count))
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
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	var n int
	if req.Kind == "album" {
		scanned(tx.QueryRow(`SELECT COUNT(*) FROM albums WHERE id=? AND user_id=?`, req.ID, u.ID).Scan(&n))
		if n != 1 {
			fail(w, 404, "not found")
			return
		}
	} else if tx.QueryRow(`SELECT COUNT(*) FROM albums WHERE id=?`, req.ID).Scan(&n); n != 0 {
		fail(w, 409, "this id is taken")
		return
	}
	scanned(tx.QueryRow(`SELECT COUNT(*) FROM shares WHERE id=?`, req.ID).Scan(&n))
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
	scanned(tx.QueryRow(`SELECT COUNT(*) FROM shares WHERE owner_id=?`, u.ID).Scan(&n))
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
		serverError(w, err)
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
		serverError(w, err)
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
		serverError(w, errors.Join(err1, err2))
		return
	}
	want := rosterWant{shareID: sh.ID, ownerID: u.ID, kind: sh.Kind, epoch: sh.Epoch, seq: sh.Seq + 1, nameEnc: name, members: members, links: links, prev: storedRoster(sh)}
	ro, err := a.checkRoster(tx, want, req.Roster, req.RosterSig)
	if err != nil {
		failRoster(w, err)
		return
	}
	if _, err := tx.Exec(`UPDATE shares SET name_enc=? WHERE id=?`, name, sh.ID); err != nil {
		serverError(w, err)
		return
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		serverError(w, err)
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

type shareInviteReq struct {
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
	var req shareInviteReq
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
		serverError(w, err)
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
	if scanned(tx.QueryRow(`SELECT COUNT(*) FROM share_members m JOIN shares s ON s.id=m.share_id WHERE m.user_id=? AND m.state='invited' AND s.owner_id=?`,
		req.UserID, u.ID).Scan(&n)); n >= maxPendingPair {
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
		serverError(w, errors.Join(err1, err2, err3))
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
		serverError(w, err)
		return
	}
	if err := saveRoster(tx, sh, ro, req.Roster, req.RosterSig); err != nil {
		failRoster(w, err)
		return
	}
	people := a.sharePeople(tx, sh.ID)
	if err := tx.Commit(); err != nil {
		serverError(w, err)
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
	scanned(a.db.QueryRow(`SELECT email FROM users WHERE id=?`, sh.Owner).Scan(&ownerEmail))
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
		serverError(w, err)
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
		serverError(w, err)
		return
	}
	if _, err := tx.Exec(`DELETE FROM share_members WHERE share_id=? AND user_id=?`, sh.ID, uid); err != nil {
		serverError(w, err)
		return
	}
	if byOwner {
		members, err1 := currentMembers(tx, sh.ID)
		links, err2 := currentLinks(tx, sh.ID)
		if err1 != nil || err2 != nil {
			serverError(w, errors.Join(err1, err2))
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
		serverError(w, err)
		return
	}
	var ownerEmail, otherEmail string
	scanned(a.db.QueryRow(`SELECT email FROM users WHERE id=?`, sh.Owner).Scan(&ownerEmail))
	scanned(a.db.QueryRow(`SELECT email FROM users WHERE id=?`, uid).Scan(&otherEmail))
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
