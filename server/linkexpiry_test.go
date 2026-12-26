package main

import (
	"testing"
	"time"
)

// An expired album link makes a new key due at once, not only when the hourly janitor deletes it: nothing is added,
// no one invited and no link made under the key its holder kept, and the owner's device is told a new key is due.
func TestExpiredAlbumLinkMakesANewKeyDueAtOnce(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, m1 := p[0], p[1]
	clk := e.pinClock()
	m := e.newShare(owner, "album")
	it := e.readyItem(owner.c)
	l := m.makeLink(false, clk.at.Unix()+3600)
	clk.tick(time.Hour + time.Second) // expired; the janitor hasn't run
	if code, out := m.add(owner, 1, it); code != 409 || out["code"] != "needs_rotation" {
		t.Fatalf("add after the link expired: %d %v", code, out)
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_links WHERE id=?`, l.id).Scan(&n)
	if n != 0 || !e.shareRow(m.id).NeedsRot {
		t.Fatalf("expired link left (%d) or no new key due", n)
	}
	if code, out := m.invite(m1, roleAdd); code != 409 || out["code"] != "needs_rotation" {
		t.Fatalf("invite: %d %v", code, out)
	}
	if code, _ := m.makeLinkCode(false, 0); code != 409 {
		t.Fatalf("link: %d", code)
	}
}

// The owner's share list deletes the album's expired links first, so needs_rotation says a new key is due.
func TestShareListShowsAnExpiredLinkAsDue(t *testing.T) {
	e, p := sharingEnv(t, 0)
	owner := p[0]
	clk := e.pinClock()
	m := e.newShare(owner, "album")
	m.makeLink(false, clk.at.Unix()+60)
	clk.tick(2 * time.Minute)
	_, out := owner.c.do("GET", "/api/shares", nil, false)
	found := false
	for _, x := range out["shares"].([]any) {
		if sh := x.(map[string]any); sh["id"] == m.id {
			found = true
			if sh["needs_rotation"] != true {
				t.Fatalf("not due: %v", sh["needs_rotation"])
			}
		}
	}
	if !found {
		t.Fatal("share not listed")
	}
	// a selection's expired link is left to the janitor (which also deletes the selection with its last link)
}
