package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const deviceCookie = "__Host-dev"

// A device cookie marks a browser that has signed in to an account before. A request carrying a valid one is
// counted in a separate per-account bucket instead of the per-source ones, so strangers who share the same source
// address (every client behind one proxy, e.g. Tailscale Serve) cannot lock the real user out. The cookie is an HMAC
// over the user id, the current password hash and the account's device epoch, so changing the password invalidates
// it, and so does signing a device out from another one (endSession, endOtherSessions, endUnusedSessions move the
// epoch on), a device's session ending because it went unused (endIdleSessions), and an account disabled or signed out
// everywhere by an administrator or the console: a browser signed out that way must not keep using, and filling, the
// known lane. The account's devices
// that are still signed in get a fresh cookie with their next request (refreshDevice). It grants nothing except a
// different rate-limit bucket: the password is still required.
func (a *App) deviceMAC(userID, authHash string, epoch int64) string {
	m := hmac.New(sha256.New, a.secret)
	in := "device|" + userID + "|" + authHash
	if epoch != 0 { // epoch 0 keeps the cookies made before there was one
		in += "|" + strconv.FormatInt(epoch, 10)
	}
	m.Write([]byte(in))
	return hex.EncodeToString(m.Sum(nil))
}

func (a *App) knownDevice(r *http.Request, u *user) bool {
	c, err := r.Cookie(deviceCookie)
	if err != nil {
		return false
	}
	id, mac, ok := strings.Cut(c.Value, ".")
	if !ok || id != u.ID {
		return false
	}
	return hmac.Equal([]byte(mac), []byte(a.deviceMAC(u.ID, u.AuthHash, u.DeviceEpoch)))
}

func (a *App) setDevice(w http.ResponseWriter, u *user) {
	http.SetCookie(w, &http.Cookie{Name: deviceCookie, Value: u.ID + "." + a.deviceMAC(u.ID, u.AuthHash, u.DeviceEpoch), Path: "/",
		MaxAge: 180 * 24 * 3600, HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
}

// refreshDevice gives a signed-in browser whose device cookie of this account is out of date (the epoch moved on when
// another device was signed out) a current one: it is still signed in, so it is still a known browser.
//
// "Still signed in" is checked again here, in the same statement that reads the epoch the cookie is made for: the
// request may have found its session before another device signed this one out (which deletes the session, then
// moves the epoch on), and read the account after. Every sign-out deletes the session before it moves the epoch, so
// a read that finds the session sees the epoch from before; one that sees the new epoch no longer finds the session,
// and the browser gets nothing.
func (a *App) refreshDevice(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	c, err := r.Cookie(deviceCookie)
	if err != nil || !strings.HasPrefix(c.Value, u.ID+".") || a.knownDevice(r, u) {
		return
	}
	cur := *u
	if a.db.QueryRow(`SELECT auth_hash, device_epoch FROM users WHERE id=? AND status='active'
		AND EXISTS (SELECT 1 FROM sessions WHERE id_hash=? AND user_id=users.id)`, u.ID, s.IDHash).Scan(&cur.AuthHash, &cur.DeviceEpoch) != nil {
		return
	}
	a.setDevice(w, &cur)
}

// forgetDevices moves the account's device epoch on, after devices were signed out from another one: their device
// cookies no longer count. The calling browser gets a current cookie if it is still signed in, checked in the same
// statement that reads the epoch, as refreshDevice does: another device may have signed this one out while the
// request ran (deleting its session, then moving the epoch on), and must not leave it a cookie for the new epoch.
func (a *App) forgetDevices(w http.ResponseWriter, userID string, s *session) {
	a.moveEpoch(userID)
	cur := user{ID: userID}
	if a.db.QueryRow(`SELECT auth_hash, device_epoch FROM users WHERE id=? AND status='active'
		AND EXISTS (SELECT 1 FROM sessions WHERE id_hash=? AND user_id=users.id)`, userID, s.IDHash).Scan(&cur.AuthHash, &cur.DeviceEpoch) != nil {
		return
	}
	a.setDevice(w, &cur)
}

// moveEpoch moves the account's device epoch on (forgetDevices without a browser to give a current cookie): for
// devices signed out on purpose, also when it isn't the person who does it (the idle limit, an administrator).
func (a *App) moveEpoch(userID string) {
	a.db.Exec(`UPDATE users SET device_epoch=device_epoch+1 WHERE id=?`, userID)
}

// endIdleSessions signs out the account's sessions unused for longer than it allows (sessions.go idleLimit), as if
// from another device: they are remembered as such, so the device deletes what it keeps when it comes back (an unused
// device may be a lost one), and the device epoch moves on, so its device cookie no longer counts as a known browser.
// A session ends this way however its device is next heard of, with its session cookie or only its device cookie
// (login, recoverStart). It says whether any ended.
func (a *App) endIdleSessions(userID string) bool {
	var idle int
	scanned(a.db.QueryRow(`SELECT device_idle_days FROM users WHERE id=?`, userID).Scan(&idle))
	cut := a.now().Unix() - idleLimit(idle)
	const where = `user_id=? AND last_seen < ?`
	var n int64
	if a.db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE `+where, userID, cut).Scan(&n) != nil || n == 0 {
		return false // nothing to end: no writes
	}
	a.remember(where, userID, cut)
	if n, _ = a.deleteSessions(where, userID, cut); n == 0 {
		return false
	}
	a.moveEpoch(userID)
	a.live.recheck(userID)
	return true
}

// knownDeviceNow is knownDevice after the account's sessions that went unused for too long have ended: a browser whose
// session ended that way is no longer a known one, even when it only sends its device cookie. u is reloaded when the
// device epoch moved.
func (a *App) knownDeviceNow(r *http.Request, u *user) (*user, bool) {
	// only a cookie that is right as it stands leads to any write; a made-up one is no known browser anyway
	if !a.knownDevice(r, u) {
		return u, false
	}
	if a.endIdleSessions(u.ID) {
		if nu, err := a.userByID(u.ID); err == nil {
			u = nu
		}
	}
	return u, a.knownDevice(r, u)
}

// knownInFlight is how many credential checks from known browsers one account may have running or waiting at once.
// The known lane is not turned away when the server is busy, so without this one account (anyone who has its
// password and signed in once) could queue checks without end and keep every other sign-in waiting.
const knownInFlight = 2

// Password proofs of signed-in sessions (proofOK), per session, right or wrong: plenty for a person, few for a flood;
// and at most proofInFlight of a session's proofs at once.
const (
	proofsPerSession = 30
	proofWindow      = 15 * time.Minute
	proofInFlight    = 1
)

type inFlight struct {
	mu sync.Mutex
	m  map[string]int
}

// take admits one more check for key, false when it has max running or waiting already. release must be called when
// the check is done.
func (f *inFlight) take(key string, max int) (release func(), ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.m == nil {
		f.m = map[string]int{}
	}
	if f.m[key] >= max {
		return nil, false
	}
	f.m[key]++
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.m[key]--; f.m[key] <= 0 {
			delete(f.m, key)
		}
	}, true
}

// knownTurn admits one credential check from a known browser of the account; false when it has knownInFlight
// already. release must be called when the check is done.
func (a *App) knownTurn(userID string) (release func(), ok bool) {
	return a.knownBusy.take(userID, knownInFlight)
}

// sourceInFlight is how many sign-in and recovery checks from unknown browsers one source may have running or waiting
// at once, well below maxArgonWaiting: a right password or recovery key gives back its place in the per-source bucket,
// so without this someone who knows their own (or any one) account's credentials could keep the queue full from one
// address, and everyone else's sign-ins from new browsers would be turned away.
const sourceInFlight = 4

// sourceTurn admits one credential check from an unknown browser of the source (limiterIP of the client).
func (a *App) sourceTurn(source string) (release func(), ok bool) {
	return a.sourceBusy.take(source, sourceInFlight)
}
