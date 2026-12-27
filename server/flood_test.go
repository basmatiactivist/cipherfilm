package main

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// Sharing notices come from what other accounts do. However many they cause, they never prune or hide a security
// notice (sign-in, unfinished password step, two-step changes, an administrator's reset): those are kept and listed
// in their own group.
func TestSharingNoticesNeverPushOutSecurityNotices(t *testing.T) {
	e, p := sharingEnv(t, 1)
	m1 := p[1]
	e.app.notify(m1.id, noticeTwoFactorReset, "", "")
	var sec int64
	e.app.db.QueryRow(`SELECT MAX(id) FROM notices WHERE user_id=?`, m1.id).Scan(&sec)
	for i := 0; i < 3*noticesKept; i++ { // from many accounts, so no per-account rate applies
		e.app.notifyActor(m1.id, noticeShareInvited, fmt.Sprintf("a%d@x.org", i))
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE id=?`, sec).Scan(&n)
	if n != 1 {
		t.Fatal("the security notice was pruned by sharing notices")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind=?`, m1.id, noticeShareInvited).Scan(&n)
	if n != noticesKept {
		t.Fatalf("%d sharing notices kept, want %d", n, noticesKept)
	}
	kinds := shownKinds(t, m1.c)
	shares, reset := 0, 0
	for _, k := range kinds {
		switch k {
		case noticeShareInvited:
			shares++
		case noticeTwoFactorReset:
			reset++
		}
	}
	if reset != 1 || shares != noticesListed {
		t.Fatalf("listed: %d resets, %d sharing notices", reset, shares)
	}
	// and the other way round: many security notices don't push out the sharing ones
	for i := 0; i < 2*noticesKept; i++ {
		e.app.notify(m1.id, noticeSignIn, "x", "")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND kind=?`, m1.id, noticeShareInvited).Scan(&n)
	if n != noticesKept {
		t.Fatalf("%d sharing notices after sign-ins", n)
	}
}

// One other account causes at most actorNoticesPerHour sharing notices an hour (invite, remove, invite again).
func TestSharingNoticesPerActorAreLimited(t *testing.T) {
	e, p := sharingEnv(t, 1)
	clk := e.pinClock()
	m1 := p[1]
	count := func() (n int) {
		e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND actor='x@x.org'`, m1.id).Scan(&n)
		return
	}
	for i := 0; i < 3*actorNoticesPerHour; i++ {
		e.app.notifyActor(m1.id, noticeShareInvited, "x@x.org")
	}
	if n := count(); n != actorNoticesPerHour {
		t.Fatalf("%d from one account in an hour", n)
	}
	e.app.notifyActor(m1.id, noticeShareInvited, "y@x.org")
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM notices WHERE user_id=? AND actor='y@x.org'`, m1.id).Scan(&n)
	if n != 1 {
		t.Fatal("another account's notice was held back")
	}
	clk.tick(time.Hour + time.Second)
	e.app.notifyActor(m1.id, noticeShareInvited, "x@x.org")
	if n := count(); n != actorNoticesPerHour+1 {
		t.Fatalf("%d after an hour", n)
	}
}

// Open invitations don't use up the person's membership slots: they have their own caps, from everyone and from one
// owner, and accepting keeps the cap on memberships.
func TestOpenInvitationCaps(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	db := e.app.db
	// from one owner
	for i := 0; i < maxPendingPair; i++ {
		if code, out := e.newShare(owner, "album").invite(m1, roleAdd); code != 201 {
			t.Fatalf("invite %d: %d %v", i, code, out)
		}
	}
	if code, _ := e.newShare(owner, "album").invite(m1, roleAdd); code != 400 {
		t.Fatalf("open invitations from one owner over the cap: %d", code)
	}
	// someone else can still invite m1
	if code, out := e.newShare(m2, "album").invite(m1, roleAdd); code != 201 {
		t.Fatalf("another owner's invitation: %d %v", code, out)
	}
	// from everyone
	for i := 0; i < maxPendingInvites; i++ {
		sid := randID()
		db.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,'album',1,'','','','',1,1)`, sid, m1.id)
		db.Exec(`INSERT INTO share_members(share_id,user_id,state,grant_enc,invited_at) VALUES (?,?,'invited','',1)`, sid, m2.id)
	}
	if code, _ := e.newShare(owner, "album").invite(m2, roleAdd); code != 400 {
		t.Fatalf("open invitations over the cap: %d", code)
	}
	db.Exec(`DELETE FROM shares WHERE roster=''`)
	// open invitations don't count as memberships: m1 has maxPendingPair+1 open ones and can still be invited by
	// m2 after its joined memberships are near the cap; accepting past the cap is refused
	for i := 0; i < maxMemberships; i++ {
		sid := randID()
		db.Exec(`INSERT INTO shares(id,owner_id,kind,epoch,name_enc,owner_wrap,roster,roster_sig,seq,created_at) VALUES (?,?,'album',1,'','','','',1,1)`, sid, m2.id)
		db.Exec(`INSERT INTO share_members(share_id,user_id,state,grant_enc,invited_at) VALUES (?,?,'joined','',1)`, sid, m1.id)
	}
	var sid string
	db.QueryRow(`SELECT m.share_id FROM share_members m JOIN shares s ON s.id=m.share_id WHERE m.user_id=? AND m.state='invited' AND s.roster<>'' LIMIT 1`, m1.id).Scan(&sid)
	if code, _ := m1.c.do("POST", "/api/shares/"+sid+"/accept", nil, true); code != 400 {
		t.Fatalf("accept over the membership cap: %d", code)
	}
	db.Exec(`DELETE FROM shares WHERE roster=''`)
	if code, out := m1.c.do("POST", "/api/shares/"+sid+"/accept", nil, true); code != 200 {
		t.Fatalf("accept: %d %v", code, out)
	}
}

// The hour's invitation limit is counted when the invitation starts, not after it went through: invitations sent at
// the same time can't pass it together, and one the server refuses gives its count back.
func TestInvitationsPerHourCountedAtOnce(t *testing.T) {
	e, p := sharingEnv(t, 6)
	owner := p[0]
	e.app.invites = newLimiter(time.Hour, 2)
	// refused (a roster that isn't one above the stored one): not counted
	bad := e.newShare(owner, "album")
	if code, _ := owner.c.do("POST", bad.path("/members"), with(bad.signed(), "user_id", p[1].id, "grant", newGrant()), true); code == 201 || code == 429 {
		t.Fatalf("a stale roster: %d", code)
	}
	shares := make([]*mShare, 5)
	for i := range shares {
		shares[i] = e.newShare(owner, "album")
	}
	codes := make([]int, len(shares))
	var wg sync.WaitGroup
	for i, m := range shares {
		wg.Add(1)
		go func(i int, m *mShare, s *sharer) {
			defer wg.Done()
			codes[i], _ = m.invite(s, roleAdd)
		}(i, m, p[1+i])
	}
	wg.Wait()
	// at once: never more than the limit (a request the database turned away, 500, gives its count back)
	sent := 0
	for _, c := range codes {
		switch c {
		case 201:
			sent++
		case 429, 500:
		default:
			t.Fatalf("unexpected answer %d", c)
		}
	}
	if sent > 2 {
		t.Fatalf("%d invitations went through at once, the limit is 2", sent)
	}
	// one after another: exactly up to the limit, so nothing refused or failed was counted
	for i, m := range shares {
		if codes[i] == 201 || sent == 2 {
			continue
		}
		if code, out := m.invite(p[1+i], roleAdd); code != 201 {
			t.Fatalf("invitation %d of 2: %d %v", sent+1, code, out)
		}
		sent++
	}
	for i, m := range shares {
		if codes[i] != 201 && m.members[p[1+i].id] == nil {
			if code, _ := m.invite(p[1+i], roleAdd); code != 429 {
				t.Fatalf("over the limit: %d", code)
			}
			break
		}
	}
}

// One account sends at most invitesPerHour invitations an hour.
func TestInvitationsPerHour(t *testing.T) {
	e, p := sharingEnv(t, 2)
	owner, m1, m2 := p[0], p[1], p[2]
	e.app.invites = newLimiter(time.Hour, 1)
	if code, _ := e.newShare(owner, "album").invite(m1, roleAdd); code != 201 {
		t.Fatalf("first: %d", code)
	}
	if code, _ := e.newShare(owner, "album").invite(m2, roleAdd); code != 429 {
		t.Fatalf("over the hour's limit: %d", code)
	}
	if code, _ := e.newShare(m1, "album").invite(m2, roleAdd); code != 201 {
		t.Fatalf("another account: %d", code)
	}
}
