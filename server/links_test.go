package main

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// ---- helpers ----

type testLink struct {
	id, lookup, access string
}

// makeLinkCode makes a link with the owner's signed roster; the model follows when the server took it.
func (m *mShare) makeLinkCode(pw bool, expires int64) (int, *testLink) {
	m.e.t.Helper()
	l := &testLink{id: randID(), lookup: rb(32), access: rb(32)}
	n := m.clone()
	n.seq++
	wrapped := rb(wrappedLen)
	n.links[l.id] = &mLink{wrapped: wrapped, expires: expires, pw: pw}
	// the owner copy: f || K_L for a password link (105 B), f alone without one (73 B), as web and Android make them
	ownerCopy := rb(wrappedLen)
	if pw {
		ownerCopy = rb(ownerCopyLen)
	}
	body := with(n.signed(), "id", l.id, "lookup", l.lookup, "access", l.access, "wrapped_key", wrapped, "owner_copy", ownerCopy, "expires_at", expires)
	if pw {
		body["kdf"] = map[string]any{"salt": rb(16), "ops": 3, "mem": 64 << 20}
	}
	code, out := m.owner.c.do("POST", m.path("/links"), body, true)
	if code == 201 {
		*m = *n
	} else {
		m.e.t.Logf("link: %d %v", code, out)
	}
	return code, l
}

func (m *mShare) makeLink(pw bool, expires int64) *testLink {
	m.e.t.Helper()
	code, l := m.makeLinkCode(pw, expires)
	if code != 201 {
		m.e.t.Fatalf("link: %d", code)
	}
	return l
}

func (m *mShare) revokeLinkCode(id string) (int, map[string]any) {
	m.e.t.Helper()
	n := m.clone()
	n.seq++
	delete(n.links, id)
	var body any = n.signed()
	if m.kind == "selection" && len(n.links) == 0 {
		body = nil
	}
	code, out := m.owner.c.do("DELETE", m.path("/links/"+id), body, true)
	if code == 200 {
		*m = *n
	}
	return code, out
}

func (m *mShare) revokeLink(id string) {
	m.e.t.Helper()
	if code, out := m.revokeLinkCode(id); code != 200 {
		m.e.t.Fatalf("revoke: %d %v", code, out)
	}
}

// postRaw sends a JSON body and returns the raw answer.
func (c *client) postRawH(path string, body any) (int, []byte) {
	c.e.t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", c.e.srv.URL+path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	if c.csrf != "" {
		req.Header.Set("X-CSRF-Token", c.csrf)
	}
	for k, v := range c.hdr {
		req.Header.Set(k, v)
	}
	resp, err := c.c.Do(req)
	if err != nil {
		c.e.t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, out
}

// slowPut sends a body that stalls after a few bytes; the status, or 0 when the connection was cut.
func (c *client) slowPut(path string) int {
	req, _ := http.NewRequest("PUT", c.e.srv.URL+path, &slowBody{})
	req.ContentLength = 1 << 20
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-CSRF-Token", c.csrf)
	u, _ := url.Parse(c.e.srv.URL)
	for _, ck := range c.c.Jar.Cookies(u) {
		req.AddCookie(ck)
	}
	hc := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	resp, err := hc.Do(req)
	if err != nil {
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}

// holder is a browser without an account (or with one: its cookies must make no difference) holding a link.
type holder struct {
	c   *client
	tok string
}

func (h *holder) do(method, path string, body any) (int, map[string]any) {
	h.c.e.t.Helper()
	h.c.hdr = map[string]string{"X-CF-Link": h.tok}
	defer func() { h.c.hdr = nil }()
	return h.c.do(method, path, body, false)
}

func (h *holder) raw(path string) int {
	h.c.e.t.Helper()
	req, _ := http.NewRequest("GET", h.c.e.srv.URL+path, nil)
	req.Header.Set("X-CF-Link", h.tok)
	resp, err := h.c.c.Do(req)
	if err != nil {
		h.c.e.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func (e *env) openLink(c *client, l *testLink) (*holder, map[string]any) {
	e.t.Helper()
	code, out := c.do("POST", "/api/link/open", map[string]any{"lookup": l.lookup, "access": l.access}, false)
	if code != 200 {
		e.t.Fatalf("open: %d %v", code, out)
	}
	return &holder{c: c, tok: out["token"].(string)}, out
}

// ---- tests ----

func TestLinkOpenAndWhatItShows(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	shown, noOrig, other := e.readyItemThumb(owner.c), e.readyItemThumb(member.c), e.readyItemThumb(owner.c)
	m.add(owner, 1, shown)
	m.add(member, 0, noOrig)
	l := m.makeLink(true, 0)
	anon := e.client()
	code, out := anon.do("POST", "/api/link/params", map[string]any{"lookup": l.lookup}, false)
	if code != 200 || out["link_id"] != l.id || keysOf(out) != "kdf,link_id" || keysOf(out["kdf"].(map[string]any)) != "mem,ops,salt" {
		t.Fatalf("params: %d %v", code, out)
	}
	h, opened := e.openLink(anon, l)
	sh := opened["share"].(map[string]any)
	if keysOf(opened) != "expires_in,share,token" || keysOf(sh) != "epoch,expires_at,id,item_count,kind,name_enc,wrapped_key" || sh["id"] != m.id ||
		sh["item_count"] != float64(2) || sh["wrapped_key"] != m.links[l.id].wrapped || sh["name_enc"] != m.name {
		t.Fatalf("open: %v", opened)
	}
	code, list := h.do("GET", "/api/link/items", nil)
	items := list["items"].([]any)
	if code != 200 || len(items) != 2 || keysOf(list) != "epoch,items,next" {
		t.Fatalf("items: %d %v", code, list)
	}
	for _, x := range items {
		if k := keysOf(x.(map[string]any)); k != "has_preview,has_thumb,id,key_wrap,kind,meta_enc,orig,segment_count,size" {
			t.Fatalf("item keys: %s", k)
		}
	}
	// nothing of an account anywhere in the answers
	for _, s := range []string{fmtJSON(out), fmtJSON(opened), fmtJSON(list)} {
		for _, bad := range []string{owner.id, member.id, "owner@x.org", "m1@x.org", "roster", "added_by", "added_at", "quota"} {
			if strings.Contains(s, bad) {
				t.Fatalf("a link answer holds %q", bad)
			}
		}
	}
	// files: thumbnails, previews, originals only where orig = 1, nothing outside the share
	if code := h.raw("/api/link/items/" + shown + "/thumb"); code != 200 {
		t.Fatalf("thumb: %d", code)
	}
	if code := h.raw("/api/link/items/" + shown + "/segments/0"); code != 200 {
		t.Fatalf("original: %d", code)
	}
	if code := h.raw("/api/link/items/" + noOrig + "/segments/0"); code != 404 {
		t.Fatalf("original of orig=0: %d", code)
	}
	if code := h.raw("/api/link/items/" + other + "/thumb"); code != 404 {
		t.Fatalf("a photo outside the share: %d", code)
	}
	code, body := (&client{e: e, c: anon.c, hdr: map[string]string{"X-CF-Link": h.tok}}).postRawH("/api/link/thumbs", map[string]any{"item_ids": []string{shown, other}})
	if code != 200 || len(body) != 4+200+4 {
		t.Fatalf("thumbs: %d %d", code, len(body))
	}
	// a trashed photo: gone for the link too
	owner.c.do("POST", "/api/items/trash", map[string]any{"item_ids": []string{shown}}, true)
	if code := h.raw("/api/link/items/" + shown + "/thumb"); code != 404 {
		t.Fatalf("trashed: %d", code)
	}
	// the token only in X-CF-Link: not in the query, not from a cookie; a signed-in browser's cookies change nothing
	if code, _ := anon.do("GET", "/api/link/items?token="+url.QueryEscape(h.tok), nil, false); code != 404 {
		t.Fatalf("token in the query: %d", code)
	}
	if code, _ := owner.c.do("GET", "/api/link/items", nil, false); code != 404 {
		t.Fatalf("an account session without the token: %d", code)
	}
	signedIn := &holder{c: member.c, tok: h.tok}
	if code, l2 := signedIn.do("GET", "/api/link/items", nil); code != 200 || len(l2["items"].([]any)) != 1 {
		t.Fatalf("with an account's cookies: %d %v", code, l2)
	}
	if code, _ := (&holder{c: anon, tok: rb(32)}).do("GET", "/api/link/items", nil); code != 404 {
		t.Fatalf("a made-up token: %d", code)
	}
	// the owner sees the link with its counts, members don't see its details
	_, ol := owner.c.do("GET", "/api/shares", nil, false)
	link := ol["shares"].([]any)[0].(map[string]any)["links"].([]any)[0].(map[string]any)
	if link["opens"] != float64(1) || link["has_password"] != true || link["owner_copy"] == "" {
		t.Fatalf("owner's view: %v", link)
	}
	_, ml := member.c.do("GET", "/api/shares", nil, false)
	if ml["shares"].([]any)[0].(map[string]any)["links"] != nil {
		t.Fatal("a member sees the links' details")
	}
}

func fmtJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func TestLinkMissingExpiredRevokedLookAlike(t *testing.T) {
	e, p := sharingEnv(t, 0)
	owner := p[0]
	clk := e.pinClock()
	m := e.newShare(owner, "album")
	m.add(owner, 1, e.readyItem(owner.c))
	expiring := m.makeLink(false, clk.at.Add(24*time.Hour).Unix())
	revoked := m.makeLink(false, 0)
	kept := m.makeLink(false, 0)
	anon := e.client()
	hExp, _ := e.openLink(anon, expiring)
	hRev, _ := e.openLink(anon, revoked)
	m.revokeLink(revoked.id)
	clk.tick(25 * time.Hour)
	answers := map[string]string{}
	for name, l := range map[string]*testLink{"missing": {id: randID(), lookup: rb(32), access: rb(32)}, "expired": expiring, "revoked": revoked} {
		c1, o1 := anon.do("POST", "/api/link/params", map[string]any{"lookup": l.lookup}, false)
		c2, o2 := anon.do("POST", "/api/link/open", map[string]any{"lookup": l.lookup, "access": l.access}, false)
		answers[name] = fmtJSON([]any{c1, o1, c2, o2})
	}
	if answers["missing"] != answers["expired"] || answers["missing"] != answers["revoked"] || !strings.Contains(answers["missing"], "404") {
		t.Fatalf("answers differ: %v", answers)
	}
	// their sessions end
	if code, _ := hExp.do("GET", "/api/link/items", nil); code != 404 {
		t.Fatalf("session of an expired link: %d", code)
	}
	if code, _ := hRev.do("GET", "/api/link/items", nil); code != 404 {
		t.Fatalf("session of a revoked link: %d", code)
	}
	// a session ends after 12 hours
	h, _ := e.openLink(anon, kept)
	clk.tick(11 * time.Hour)
	if code, _ := h.do("GET", "/api/link/items", nil); code != 200 {
		t.Fatalf("within 12 hours: %d", code)
	}
	clk.tick(2 * time.Hour)
	if code, _ := h.do("GET", "/api/link/items", nil); code != 404 {
		t.Fatalf("after 12 hours: %d", code)
	}
	// the janitor deletes the expired link; an album link's deletion makes a new epoch due
	m.rotate() // the revoked one's
	e.app.pruneLinks()
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM share_links WHERE id=?`, expiring.id).Scan(&n)
	if n != 0 || !e.shareRow(m.id).NeedsRot {
		t.Fatalf("expired link: %d rows, needs_rotation %v", n, e.shareRow(m.id).NeedsRot)
	}
	// stopping sharing ends the remaining link's sessions
	h, _ = e.openLink(anon, kept)
	owner.c.do("DELETE", m.path(""), nil, true)
	if code, _ := h.do("GET", "/api/link/items", nil); code != 404 {
		t.Fatalf("after stop sharing: %d", code)
	}
	if e.app.linkSess.count() != 0 {
		t.Fatalf("sessions left: %d", e.app.linkSess.count())
	}
}

func TestLinkWrongAccessLocksTheLink(t *testing.T) {
	e, p := sharingEnv(t, 0)
	owner := p[0]
	m := e.newShare(owner, "album")
	l := m.makeLink(true, 0)
	other := m.makeLink(true, 0)
	anon := e.client()
	wrong := func(l *testLink) int {
		code, _ := anon.do("POST", "/api/link/open", map[string]any{"lookup": l.lookup, "access": rb(32)}, false)
		return code
	}
	for i := 0; i < linkWrongShort; i++ {
		if code := wrong(l); code != 403 {
			t.Fatalf("wrong %d: %d", i, code)
		}
	}
	// locked for everyone, also with the right proof; params too
	if code, _ := anon.do("POST", "/api/link/open", map[string]any{"lookup": l.lookup, "access": l.access}, false); code != 429 {
		t.Fatalf("right proof while locked: %d", code)
	}
	if code, _ := anon.do("POST", "/api/link/params", map[string]any{"lookup": l.lookup}, false); code != 429 {
		t.Fatalf("params while locked: %d", code)
	}
	// another link isn't
	if _, out := e.openLink(anon, other); out["token"] == "" {
		t.Fatal("another link locked")
	}
	var wr int
	e.app.db.QueryRow(`SELECT wrong_recent FROM share_links WHERE id=?`, l.id).Scan(&wr)
	if wr != linkWrongShort {
		t.Fatalf("wrong_recent %d", wr)
	}
	// the window passes: open again, a right proof gives its count back
	at := time.Now()
	for _, lim := range []*limiter{e.app.linkWrong, e.app.linkWrongD, e.app.linkOpens} {
		lim.now = func() time.Time { return at }
	}
	at = at.Add(16 * time.Minute)
	if _, out := e.openLink(anon, l); out["token"] == "" {
		t.Fatal("still locked after the window")
	}
	// 50 a day: five windows of ten
	for w := 0; w < linkWrongDay/linkWrongShort-1; w++ {
		for i := 0; i < linkWrongShort; i++ {
			wrong(l)
		}
		at = at.Add(16 * time.Minute)
	}
	if code := wrong(l); code != 429 {
		t.Fatalf("after %d wrong in a day: %d", linkWrongDay, code)
	}
	at = at.Add(16 * time.Minute)
	if code, _ := anon.do("POST", "/api/link/open", map[string]any{"lookup": l.lookup, "access": l.access}, false); code != 429 {
		t.Fatalf("right proof the same day: %d", code)
	}
	at = at.Add(24 * time.Hour)
	if _, out := e.openLink(anon, l); out["token"] == "" {
		t.Fatal("still locked the next day")
	}
}

func TestLinkSourceLimit(t *testing.T) {
	e, p := sharingEnv(t, 0)
	m := e.newShare(p[0], "album")
	l := m.makeLink(false, 0)
	anon := e.client()
	for i := 0; i < linkOpensPerSource; i++ {
		if code, _ := anon.do("POST", "/api/link/params", map[string]any{"lookup": rb(32)}, false); code != 404 {
			t.Fatalf("params %d: %d", i, code)
		}
	}
	if code, _ := anon.do("POST", "/api/link/open", map[string]any{"lookup": l.lookup, "access": l.access}, false); code != 429 {
		t.Fatalf("over the source limit: %d", code)
	}
}

// One account's many links (50 links of 20 sessions each would fill the server) push out only its own sessions.
func TestLinkSessionsCappedPerOwner(t *testing.T) {
	hub := newLinkHub()
	now := time.Now()
	heavy, light := randID(), randID()
	var lightToks []string
	for i := 0; i < 10; i++ {
		lightToks = append(lightToks, hub.add(randID(), randID(), light, now))
	}
	for l := 0; l < 50; l++ {
		lid, sid := randID(), randID()
		for i := 0; i < linkSessPer; i++ {
			hub.add(lid, sid, heavy, now.Add(time.Duration(l*linkSessPer+i)*time.Millisecond))
		}
	}
	n := 0
	hub.drop(func(s *linkSession) bool {
		if s.ownerID == heavy {
			n++
		}
		return false
	})
	if n != linkSessPerOwner {
		t.Fatalf("one owner's sessions: %d, want %d", n, linkSessPerOwner)
	}
	for i, tok := range lightToks {
		if hub.get(sha256hex(tok), now) == nil {
			t.Fatalf("another owner's session %d was pushed out", i)
		}
	}
	// the server full of many owners: the one with the most sessions gives way, not a newcomer's few
	for hub.count() < linkSessInAll {
		hub.add(randID(), randID(), randID(), now)
	}
	newcomer := hub.add(randID(), randID(), randID(), now.Add(time.Hour))
	if hub.count() != linkSessInAll || hub.get(sha256hex(newcomer), now.Add(time.Hour)) == nil {
		t.Fatalf("full: %d sessions", hub.count())
	}
	for i, tok := range lightToks {
		if hub.get(sha256hex(tok), now) == nil {
			t.Fatalf("a light owner's session %d went while a heavier owner had more", i)
		}
	}
}

func TestLinkSessionLimits(t *testing.T) {
	e, p := sharingEnv(t, 0)
	m := e.newShare(p[0], "album")
	l := m.makeLink(false, 0)
	hub := e.app.linkSess
	now := time.Now()
	var first string
	for i := 0; i < linkSessPer+5; i++ {
		tok := hub.add(l.id, m.id, p[0].id, now.Add(time.Duration(i)*time.Second))
		if i == 0 {
			first = tok
		}
	}
	if hub.count() != linkSessPer {
		t.Fatalf("sessions of one link: %d", hub.count())
	}
	if hub.get(sha256hex(first), now.Add(time.Minute)) != nil {
		t.Fatal("the oldest wasn't the one to go")
	}
	for i := 0; i < linkSessInAll+10; i++ {
		hub.add(randID(), m.id, randID(), now)
	}
	if hub.count() != linkSessInAll {
		t.Fatalf("sessions in all: %d", hub.count())
	}
	// requests per session per minute
	h, _ := e.openLink(e.client(), l)
	for i := 0; i < linkReqsPerMinute; i++ {
		e.app.linkReqs.take(sha256hex(h.tok))
	}
	if code, _ := h.do("GET", "/api/link/items", nil); code != 429 {
		t.Fatalf("over the request limit: %d", code)
	}
}

func TestOnlyTheOwnerMakesLinks(t *testing.T) {
	e, p := sharingEnv(t, 1)
	owner, member := p[0], p[1]
	m := e.newShare(owner, "album")
	m.join(member, roleAdd)
	// a member signing a roster of their own: not the owner, 404
	l := &testLink{id: randID(), lookup: rb(32), access: rb(32)}
	n := m.clone()
	n.seq++
	n.links[l.id] = &mLink{wrapped: rb(wrappedLen)}
	body := with(n.signedBy(member.sg), "id", l.id, "lookup", l.lookup, "access", l.access, "wrapped_key", n.links[l.id].wrapped, "owner_copy", rb(wrappedLen), "expires_at", 0)
	if code, _ := member.c.do("POST", m.path("/links"), body, true); code != 404 {
		t.Fatalf("member makes a link: %d", code)
	}
	// bad requests: kdf out of range, expiry in the past or too far, short values
	for name, kv := range map[string][]any{
		"weak kdf":   {"kdf", map[string]any{"salt": rb(16), "ops": 1, "mem": 1 << 20}},
		"past":       {"expires_at", time.Now().Add(-time.Hour).Unix()},
		"far":        {"expires_at", time.Now().Add(500 * 24 * time.Hour).Unix()},
		"short key":  {"wrapped_key", rb(20)},
		"lookup":     {"lookup", rb(16)},
		"owner copy": {"owner_copy", rb(wrappedLen + 1)},
	} {
		if code, _ := owner.c.do("POST", m.path("/links"), with(body, kv...), true); code != 400 {
			t.Fatalf("%s: %d", name, code)
		}
	}
	// selection: made by its owner with their own photos, opened, gone with its last link
	sel := e.newShare(owner, "selection")
	if code, _ := sel.add(owner, 1, e.readyItem(member.c)); code != 404 {
		t.Fatalf("someone else's photo in a selection: %d", code)
	}
	sel.add(owner, 1, e.readyItem(owner.c))
	sl := sel.makeLink(false, 0)
	h, out := e.openLink(e.client(), sl)
	if out["share"].(map[string]any)["kind"] != "selection" {
		t.Fatalf("selection: %v", out)
	}
	if _, l := member.c.do("GET", "/api/shares", nil, false); len(l["shares"].([]any)) != 1 {
		t.Fatal("a member sees the owner's selection")
	}
	sel.revokeLink(sl.id)
	if code, _ := h.do("GET", "/api/link/items", nil); code != 404 {
		t.Fatalf("after the last link: %d", code)
	}
	var c int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action IN ('made a share link','revoked a share link') AND ` + selfService).Scan(&c)
	if c != 2 {
		t.Fatalf("log entries: %d", c)
	}
}

// slotWatch notes how many link list places are taken when the answer starts to be written.
type slotWatch struct {
	*httptest.ResponseRecorder
	held int
}

func (s *slotWatch) WriteHeader(code int) {
	s.held = max(s.held, len(linkLists)+len(listsInAll))
	s.ResponseRecorder.WriteHeader(code)
}

func (s *slotWatch) Write(b []byte) (int, error) {
	s.held = max(s.held, len(linkLists)+len(listsInAll))
	return s.ResponseRecorder.Write(b)
}

// A link's list page gives its places among all link sessions' pages up before it writes the answer, so a client that
// stops reading can't hold them, and with them every other link's listing.
func TestLinkItemsFreesItsPlacesBeforeWriting(t *testing.T) {
	e, p := sharingEnv(t, 0)
	owner := p[0]
	m := e.newShare(owner, "album")
	m.add(owner, 1, e.readyItemThumb(owner.c))
	w := &slotWatch{ResponseRecorder: httptest.NewRecorder()}
	e.app.linkItems(w, httptest.NewRequest("GET", "/api/link/items", nil), &linkSession{shareID: m.id})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"items"`) {
		t.Fatalf("items: %d %s", w.Code, w.Body.String())
	}
	if w.held != 0 {
		t.Fatalf("places held while writing: %d", w.held)
	}
	if len(linkLists) != 0 || len(listsInAll) != 0 {
		t.Fatal("places not given back")
	}
}
