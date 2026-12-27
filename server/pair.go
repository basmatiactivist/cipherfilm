package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// Connecting a phone with a QR code (docs/CRYPTO.md section 5, "Connecting a phone"; docs/THREAT_MODEL.md). A signed-in
// browser starts a pairing and shows a QR code with its id and a secret that never comes here; the phone joins with a
// one-time X-Wing public key, its name and a MAC under that secret, which this server can't make or check; the browser
// checks it, shows a code made from the secret and the key, and on Allow (the password and, with two-step sign-in, the
// second step, as for a password change) sends the master key sealed to the phone's key and the SHA-256 of a claim
// sealed with it. The phone opens the box and shows the claim: only then is its session started, on its own request,
// as a sign-in with the password would (device record, notice to the other devices, idle limits).
//
// A pairing lives in memory only, for pairTTL per step (to join, to be allowed, to be claimed), is used once, belongs
// to the session that started it (one at a time) and goes with a denial, a wrong claim, its session's end, a password
// change (the claim then starts nothing) or a restart. Its id alone gets nobody anything: a join is refused once one
// came, and the box opens only with the phone's one-time secret key.

const (
	pairTTL     = 2 * time.Minute
	pairNameMax = 100   // bytes of UTF-8 in a device name (web/src/crypto/pair.ts PAIR_NAME_MAX)
	pairMax     = 10000 // open pairings on the server at once
	pairMacLen  = 32
	pairClaim   = 32
	// the sealed hand-over: version 3 sealed format (1161 bytes) around u8 version, master key, claim, user id, and the
	// account's e-mail (u8 length, up to 254 bytes, zero-padded: web/src/crypto/pair.ts)
	pairBoxLen = 1 + 1120 + 24 + 16 + 1 + 32 + pairClaim + 16 + 1 + 254

	pairStartsPerSession = 10  // QR codes per session per 15 minutes
	pairJoinsPerSource   = 30  // join requests per source per 15 minutes
	pairPollsPerSource   = 600 // the phone's polls per source per 15 minutes (one a second for a pairing's life)
	pairClaimsPerSource  = 30  // claims per source per 15 minutes
	pairWindow           = 15 * time.Minute

	pairGoneMsg = "this code expired or was already used; show a new one on the web"
)

var pairIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

type pairState int

const (
	pairWaiting  pairState = iota // shown, no phone yet
	pairJoined                    // a phone joined: the browser asks to allow it
	pairApproved                  // allowed: the box waits for the phone
	pairDenied                    // denied on the web: kept only so the phone can say so
)

var pairStateName = map[pairState]string{pairWaiting: "waiting", pairJoined: "joined", pairApproved: "approved", pairDenied: "denied"}

type pairing struct {
	id       string
	userID   string
	sessHash string // the session that started it, the only one that sees and allows it
	state    pairState
	expires  time.Time
	pubkey   string // the phone's one-time X-Wing public key, base64url, as it sent it
	name     string
	mac      string
	box      string
	claim    [32]byte // SHA-256 of the claim
	authHash string   // the password hash checked at Allow: a change after that starts no session
}

type pairStore struct {
	mu  sync.Mutex
	m   map[string]*pairing
	byS map[string]string // session hash -> its pairing's id
}

func newPairStore() *pairStore {
	return &pairStore{m: map[string]*pairing{}, byS: map[string]string{}}
}

// sweep drops what has expired. Under mu.
func (p *pairStore) sweep(now time.Time) {
	for id, x := range p.m {
		if now.After(x.expires) {
			p.dropLocked(id)
		}
	}
}

func (p *pairStore) dropLocked(id string) {
	if x := p.m[id]; x != nil {
		if p.byS[x.sessHash] == id {
			delete(p.byS, x.sessHash)
		}
	}
	delete(p.m, id)
}

// live is the pairing of an id while it lasts, nil otherwise. Under mu.
func (p *pairStore) live(id string, now time.Time) *pairing {
	x := p.m[id]
	if x == nil {
		return nil
	}
	if now.After(x.expires) {
		p.dropLocked(id)
		return nil
	}
	return x
}

func (a *App) pairRoutes(m *http.ServeMux) {
	// the browser, signed in
	m.HandleFunc("POST /api/pair/start", a.auth(false, a.pairStart))
	m.HandleFunc("GET /api/pair/{id}", a.auth(false, a.pairGet))
	m.HandleFunc("POST /api/pair/{id}/approve", a.auth(false, a.pairApprove))
	m.HandleFunc("DELETE /api/pair/{id}", a.auth(false, a.pairCancel))
	// the phone, signed out: what it sends is good only with the QR code's secret and its own one-time key
	m.HandleFunc("POST /api/pair/{id}/join", a.pairJoin)
	m.HandleFunc("GET /api/pair/{id}/box", a.pairBox)
	m.HandleFunc("POST /api/pair/{id}/claim", a.pairClaimSession)
}

func failPairGone(w http.ResponseWriter) {
	writeJSON(w, 404, map[string]string{"error": pairGoneMsg, "code": "pair_gone"})
}

// ---- the browser ----

func (a *App) pairStart(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if !a.pairStarts.take(s.IDHash) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	now := a.now()
	p := a.pairs
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sweep(now)
	// one at a time per session: a new code replaces the one shown before
	if old, ok := p.byS[s.IDHash]; ok {
		p.dropLocked(old)
	}
	if len(p.m) >= pairMax {
		failBusy(w)
		return
	}
	x := &pairing{id: randID(), userID: u.ID, sessHash: s.IDHash, state: pairWaiting, expires: now.Add(pairTTL)}
	p.m[x.id] = x
	p.byS[s.IDHash] = x.id
	writeJSON(w, 201, map[string]any{"id": x.id, "expires_at": x.expires.Unix(), "ttl": int(pairTTL.Seconds())})
}

// mine is the session's own pairing of the request's id, or nil (answered 404). Under p.mu.
func (a *App) minePair(w http.ResponseWriter, r *http.Request, s *session) *pairing {
	x := a.pairs.live(r.PathValue("id"), a.now())
	if x == nil || x.sessHash != s.IDHash {
		failPairGone(w)
		return nil
	}
	return x
}

func (a *App) pairGet(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	a.pairs.mu.Lock()
	defer a.pairs.mu.Unlock()
	x := a.minePair(w, r, s)
	if x == nil {
		return
	}
	out := map[string]any{"state": pairStateName[x.state], "expires_at": x.expires.Unix()}
	if x.state == pairJoined || x.state == pairApproved {
		out["pubkey"], out["device_name"], out["mac"] = x.pubkey, x.name, x.mac
	}
	writeJSON(w, 200, out)
}

func (a *App) pairCancel(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	a.pairs.mu.Lock()
	defer a.pairs.mu.Unlock()
	x := a.minePair(w, r, s)
	if x == nil {
		return
	}
	if x.state == pairWaiting {
		a.pairs.dropLocked(x.id)
	} else {
		// a phone is waiting: it learns it was declined (and nothing else is kept)
		*x = pairing{id: x.id, userID: x.userID, sessHash: x.sessHash, state: pairDenied, expires: x.expires}
	}
	noContent(w)
}

type pairApproveReq struct {
	CurrentAuth string          `json:"current_auth"`
	Code        string          `json:"code"`
	Passkey     json.RawMessage `json:"passkey"`
	Box         string          `json:"box"`
	ClaimHash   string          `json:"claim_hash"`
}

// pairApprove is Allow on the web: with the same proof as a password change (the password and, with two-step sign-in
// on, the second step), since the phone gets a session and the master key from it, as a sign-in would. A stolen
// unlocked tab alone can't connect a phone of its own.
func (a *App) pairApprove(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req pairApproveReq
	if !readJSON(w, r, &req) {
		return
	}
	box, e1 := b64.DecodeString(req.Box)
	ch, e2 := b64.DecodeString(req.ClaimHash)
	if e1 != nil || e2 != nil || len(box) != pairBoxLen || box[0] != 3 || len(ch) != 32 {
		fail(w, 400, "invalid request")
		return
	}
	// the pairing must be waiting for this before the proof is checked (nothing is used up for a gone one)
	a.pairs.mu.Lock()
	x := a.minePair(w, r, s)
	ok := x != nil && x.state == pairJoined
	if x != nil && !ok {
		failPairGone(w)
	}
	a.pairs.mu.Unlock()
	if !ok {
		return
	}
	at, okr := reserve(slot{a.loginAcct, "pair|" + s.IDHash, true})
	if !okr {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if !a.proofOK(w, r, u, s, at, req.CurrentAuth) {
		return
	}
	if !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	// as with a password change: only while the password just checked is still the account's, and, when no second step
	// was checked, while two-step sign-in is still off
	checked := u.twoFactor()
	var still bool
	if err := a.db.QueryRow(`SELECT EXISTS (SELECT 1 FROM users WHERE id=? AND auth_hash=? AND status='active' AND (? OR `+noSecondStep+`))`,
		u.ID, u.AuthHash, checked).Scan(&still); err != nil {
		fail(w, 500, "server error")
		return
	}
	if !still {
		if !stepUpLate(w, a.db, u.ID, checked) {
			fail(w, 409, "your password was changed on another device; sign in with the new one")
		}
		return
	}
	at.success()
	a.pairs.mu.Lock()
	defer a.pairs.mu.Unlock()
	x = a.minePair(w, r, s)
	if x == nil {
		return
	}
	if x.state != pairJoined {
		failPairGone(w)
		return
	}
	x.state, x.box, x.authHash = pairApproved, req.Box, u.AuthHash
	copy(x.claim[:], ch)
	x.expires = a.now().Add(pairTTL)
	noContent(w)
}

// ---- the phone ----

type pairJoinReq struct {
	Pubkey string `json:"pubkey"`
	Name   string `json:"device_name"`
	MAC    string `json:"mac"`
}

// pairName is a device name as the phone sent it, or false: one this server would have to change to store or show
// (controls, surrounding spaces, too long) is refused, since the MAC covers its exact bytes.
func pairName(n string) bool {
	if n == "" || len(n) > pairNameMax || !utf8.ValidString(n) || clean(n) != n {
		return false
	}
	for _, c := range n {
		if unicode.IsControl(c) || unicode.Is(unicode.Bidi_Control, c) || c == '\u2028' || c == '\u2029' {
			return false
		}
	}
	return true
}

func (a *App) pairJoin(w http.ResponseWriter, r *http.Request) {
	if !a.pairJoins.take("join|" + limiterIP(a.clientIP(r))) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var req pairJoinReq
	if !readJSON(w, r, &req) {
		return
	}
	pk, e1 := b64.DecodeString(req.Pubkey)
	mac, e2 := b64.DecodeString(req.MAC)
	if !pairIDRe.MatchString(r.PathValue("id")) || e1 != nil || e2 != nil || len(pk) != kemPubkeyLen || len(mac) != pairMacLen || !pairName(req.Name) {
		fail(w, 400, "invalid request")
		return
	}
	a.pairs.mu.Lock()
	defer a.pairs.mu.Unlock()
	x := a.pairs.live(r.PathValue("id"), a.now())
	// a disabled or deleted account, or a session that ended, has no pairing any more
	// one phone per code: a second join is refused, never queued
	if x == nil || x.state != pairWaiting || !a.pairOwnerLive(x) {
		failPairGone(w)
		return
	}
	x.state, x.pubkey, x.name, x.mac = pairJoined, req.Pubkey, req.Name, req.MAC
	x.expires = a.now().Add(pairTTL)
	writeJSON(w, 200, map[string]any{"expires_at": x.expires.Unix()})
}

// pairOwnerLive: the session that started the pairing still exists and its account is active.
func (a *App) pairOwnerLive(x *pairing) bool {
	var ok bool
	a.db.QueryRow(`SELECT EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id_hash=? AND s.user_id=? AND u.status='active' AND s.expires_at>=?)`,
		x.sessHash, x.userID, a.now().Unix()).Scan(&ok)
	return ok
}

// pairBox is the phone's poll: whether it was allowed yet, and then the sealed box (of use only to the holder of the
// one-time secret key). Says nothing about the account.
func (a *App) pairBox(w http.ResponseWriter, r *http.Request) {
	if !a.pairPolls.take("poll|" + limiterIP(a.clientIP(r))) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	a.pairs.mu.Lock()
	defer a.pairs.mu.Unlock()
	x := a.pairs.live(r.PathValue("id"), a.now())
	if x == nil || x.state == pairWaiting {
		failPairGone(w)
		return
	}
	if x.state == pairDenied {
		a.pairs.dropLocked(x.id) // told once
		writeJSON(w, 403, map[string]string{"error": "this was declined on the web", "code": "pair_denied"})
		return
	}
	out := map[string]any{"state": pairStateName[x.state], "expires_at": x.expires.Unix()}
	if x.state == pairApproved {
		out["box"] = x.box
	}
	writeJSON(w, 200, out)
}

type pairClaimReq struct {
	Claim string `json:"claim"`
}

var errPairGone = errors.New("pairing gone")

// pairClaimSession starts the phone's session, for the claim sealed in the box: on this request, so the cookie, the
// device record and its name are the phone's, as at a sign-in with the password. A wrong claim ends the pairing.
func (a *App) pairClaimSession(w http.ResponseWriter, r *http.Request) {
	if !a.pairClaims.take("claim|" + limiterIP(a.clientIP(r))) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var req pairClaimReq
	if !readJSON(w, r, &req) {
		return
	}
	claim, err := b64.DecodeString(req.Claim)
	if err != nil || len(claim) != pairClaim {
		fail(w, 400, "invalid request")
		return
	}
	x, err := a.takePairing(r.PathValue("id"), claim)
	if err != nil {
		failPairGone(w)
		return
	}
	u, err := a.userByID(x.userID)
	if err != nil || u.Status != "active" {
		failPairGone(w)
		return
	}
	// only with the password checked at Allow still the account's (a change or recovery since ends it), and only if
	// the browser that allowed it is still signed in
	if !a.pairOwnerLive(&x) {
		failPairGone(w)
		return
	}
	ss, err := a.startSession(w, r, u.ID, x.authHash)
	if errors.Is(err, errCredentialsChanged) {
		failPairGone(w)
		return
	}
	if err != nil {
		fail(w, 500, "server error")
		return
	}
	a.noticeSignIn(u, ss, r)
	a.audit(u.Email, "connected a phone", u.Email, deviceName(r))
	writeJSON(w, 200, a.sessionBundle(u, ss))
}

// takePairing uses up an allowed pairing with its claim: once, whether the claim is right or not.
func (a *App) takePairing(id string, claim []byte) (pairing, error) {
	a.pairs.mu.Lock()
	defer a.pairs.mu.Unlock()
	x := a.pairs.live(id, a.now())
	if x == nil || x.state != pairApproved {
		return pairing{}, errPairGone
	}
	got := sha256.Sum256(claim)
	a.pairs.dropLocked(x.id)
	if subtle.ConstantTimeCompare(got[:], x.claim[:]) != 1 {
		return pairing{}, errPairGone
	}
	return *x, nil
}
