package main

import (
	"errors"
	"net/http"
	"sort"
)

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
func (a *App) checkRoster(q dbtx, want rosterWant, rosterB64, sigB64 string) (*roster, error) {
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
func currentMembers(q dbtx, shareID string) ([]memberAfter, error) {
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

func currentLinks(q dbtx, shareID string) ([]linkAfter, error) {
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

// saveRoster stores a checked roster (only over the seq it was checked against) and the members' roles from it.
func saveRoster(tx dbtx, sh *shareRow, r *roster, rosterB64, sigB64 string) error {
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
