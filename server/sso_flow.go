package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

// ---- routes ----

func (a *App) ssoRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/auth/sso", a.ssoInfo)
	m.HandleFunc("POST /api/auth/sso/app", a.ssoAppBegin)
	m.HandleFunc("GET /api/auth/sso/start", a.ssoStart)
	m.HandleFunc("GET /api/auth/sso/callback", a.ssoCallback)
	m.HandleFunc("POST /api/auth/sso/claim", a.ssoClaim)
	m.HandleFunc("POST /api/auth/sso/app/check", a.ssoAppCheck)
	m.HandleFunc("POST /api/auth/sso/app/cancel", a.ssoAppCancel)
	m.HandleFunc("POST /api/auth/sso/signup", a.ssoSignup)
	m.HandleFunc("GET /api/me/sso", a.auth(false, a.ssoMe))
	m.HandleFunc("POST /api/me/sso/link", a.auth(false, a.ssoLinkStart))
	m.HandleFunc("POST /api/me/sso/unlink", a.auth(false, a.ssoUnlinkMe))
	m.HandleFunc("GET /api/admin/sso", a.auth(true, a.ssoAdminGet))
	m.HandleFunc("PUT /api/admin/sso", a.auth(true, a.ssoAdminPut))
	m.HandleFunc("POST /api/admin/sso/test", a.auth(true, a.ssoAdminTest))
	m.HandleFunc("DELETE /api/admin/users/{id}/sso", a.auth(true, a.ssoAdminUnlink))
}

// ssoInfo tells the sign-in page whether to offer SSO, and with which name.
func (a *App) ssoInfo(w http.ResponseWriter, r *http.Request) {
	c, _ := a.ssoActive()
	if c == nil {
		writeJSON(w, 200, map[string]any{"enabled": false})
		return
	}
	writeJSON(w, 200, map[string]any{"enabled": true, "display_name": c.DisplayName, "mode": c.Mode, "signup": c.Signup})
}

// The apps a round trip hands back to, by their fixed address (as the /passkey page does: never one from a request).
var ssoApps = map[string]string{"android": "cipherfilm://sso", "android-test": "cipherfilm-test://sso"}

var (
	ssoStateRe     = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
	ssoChallengeRe = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
)

// The reasons a round trip ends without a result, as the apps show them (a fixed list: nothing from the IdP).
const (
	ssoErrExpired    = "expired"          // took too long, opened in another browser, or used twice
	ssoErrCancelled  = "cancelled"        // the IdP said the person didn't go on
	ssoErrFailed     = "failed"           // the IdP's answer wasn't accepted
	ssoErrOff        = "disabled"         // SSO is off, or its settings changed meanwhile
	ssoErrBusy       = "busy"             // too many attempts
	ssoErrNotAllowed = "not_allowed"      // not in the allowed groups, or the account is locked
	ssoErrUnverified = "unverified_email" // the IdP gave no verified e-mail
	ssoErrNoAccount  = "no_account"       // no account, and sign-up through SSO is off
	ssoErrElsewhere  = "linked_elsewhere" // the IdP's account is linked to another account here, or this one to another
	ssoErrSetup      = "setup"            // the server isn't set up yet
)

// ssoBack ends a round trip on the web app's /sso page: with the reason (err) or what comes next (frag; the web's
// result goes in the cookie). An app's round trip ends there too, with to=<app>, its state and the code or reason:
// the page sends the browser on to the app's fixed address (ssoApps, the same list in web/src/sso.ts) at once and
// offers a button for it. A redirect from here straight to the app's address can be dropped by the browser when
// the IdP sent it back without a tap (no user gesture), and the person would be left on an empty page.
func ssoBack(w http.ResponseWriter, r *http.Request, app, appState, err, frag string) {
	w.Header().Set("Cache-Control", "no-store")
	if _, ok := ssoApps[app]; ok {
		v := "to=" + app + "&s=" + appState
		if err != "" {
			v += "&error=" + err
		} else {
			v += "&" + frag
		}
		http.Redirect(w, r, "/sso#"+v, http.StatusSeeOther)
		return
	}
	if err != "" {
		http.Redirect(w, r, "/sso#error="+err, http.StatusSeeOther)
		return
	}
	http.Redirect(w, r, "/sso#"+frag, http.StatusSeeOther)
}

func setSSOCookie(w http.ResponseWriter, v string, ttl time.Duration) {
	// SameSite=Lax: the IdP sends the browser back with a top-level GET from its own site, which a Strict cookie
	// wouldn't come with. It only names this round trip, and opens nothing on its own.
	http.SetCookie(w, &http.Cookie{Name: ssoCookie, Value: v, Path: "/", MaxAge: int(ttl.Seconds()), HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
}

func clearSSOCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: ssoCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
}

// ssoRedirectURI is the one callback address of a host (as PUBLIC_HOSTS names it, with its port): registered at the
// IdP exactly like this.
func ssoRedirectURI(host string) string { return "https://" + host + "/api/auth/sso/callback" }

func s256(v string) string {
	h := sha256.Sum256([]byte(v))
	return b64.EncodeToString(h[:])
}

func (a *App) ssoOAuth(c *ssoConfig, secret string, p *oidc.Provider, redirect string) *oauth2.Config {
	return &oauth2.Config{ClientID: c.ClientID, ClientSecret: secret, Endpoint: p.Endpoint(), RedirectURL: redirect, Scopes: c.Scopes}
}

type ssoAppReq struct {
	App       string `json:"app"`
	State     string `json:"state"`
	Challenge string `json:"challenge"`
}

// ssoAppBegin is the Android app's first step of a round trip, sent by the app itself: which app (android|android-test),
// its state (given back) and its challenge (base64url SHA-256 of a verifier it keeps). It answers a one-time token that
// the browser's start takes (ssoStart, ?t=…). A JSON POST no other site can send (sameOrigin) nor read, so a page
// can't start an app's round trip with a challenge of its own and have the result handed to whichever app takes the
// app's address (any app can register the scheme).
func (a *App) ssoAppBegin(w http.ResponseWriter, r *http.Request) {
	var req ssoAppReq
	if !readJSON(w, r, &req) {
		return
	}
	if _, ok := ssoApps[req.App]; !ok || !ssoStateRe.MatchString(req.State) || !ssoChallengeRe.MatchString(req.Challenge) {
		fail(w, 400, "invalid request")
		return
	}
	ip := limiterIP(a.clientIP(r))
	if !a.ssoStarts.take("app|" + ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if c, _ := a.ssoActive(); c == nil {
		fail(w, 404, "single sign-on is off")
		return
	}
	t := randToken()
	if !a.ssoState.addAppStart(sha256hex(t), &ssoAppStart{app: req.App, appState: req.State, appChallenge: req.Challenge,
		source: challengeSource(ip), expires: a.now().Add(ssoAppStartTTL)}, a.now()) {
		failBusy(w)
		return
	}
	writeJSON(w, 200, map[string]string{"t": t})
}

// ssoStart begins a round trip (a top-level navigation): a state, a nonce and a PKCE verifier, kept here, the browser
// given a cookie that names them, and sent on to the IdP. With t=… (the Android app's start token, ssoAppBegin): the
// result goes back to that app's fixed address with its state, as a code that counts only with the verifier of its
// challenge. The older form with the app's request in the address (app=, s=, c=) is refused: any page could send it.
// With link=…: a link asked for under Account (ssoLinkStart), from the same browser session.
func (a *App) ssoStart(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if q.Has("app") || q.Has("s") || q.Has("c") {
		fail(w, 400, "update the app to sign in with single sign-on")
		return
	}
	var app, appState, appChallenge string
	if t := q.Get("t"); t != "" {
		x := a.ssoState.takeAppStart(sha256hex(t), a.now())
		if x == nil {
			fail(w, 400, "this single sign-on expired; start again in the app")
			return
		}
		app, appState, appChallenge = x.app, x.appState, x.appChallenge
	}
	back := func(err string) { ssoBack(w, r, app, appState, err, "") }
	ip := limiterIP(a.clientIP(r))
	if !a.ssoStarts.take("start|" + ip) {
		back(ssoErrBusy)
		return
	}
	c, secret := a.ssoActive()
	if c == nil {
		back(ssoErrOff)
		return
	}
	f := &ssoFlow{nonce: randToken(), verifier: oauth2.GenerateVerifier(), redirect: ssoRedirectURI(r.Host),
		issuer: c.Issuer, clientID: c.ClientID, app: app, appState: appState, appChallenge: appChallenge,
		source: challengeSource(ip), expires: a.now().Add(ssoFlowTTL)}
	if l := q.Get("link"); l != "" {
		// only in the browser session that asked for it under Account, a moment ago (its session cookie, Strict, comes
		// with this same-site navigation)
		in := a.ssoState.takeIntent(sha256hex(l), a.now())
		sid, err := r.Cookie(cookieName)
		if app != "" || in == nil || err != nil || !ctEqual(sha256hex(sid.Value), in.sessHash) {
			back(ssoErrExpired)
			return
		}
		f.linkUser = in.userID
	}
	p, err := a.ssoProvider(r.Context(), c.Issuer)
	if err != nil {
		back(ssoErrFailed)
		return
	}
	state, bind := randToken(), randToken()
	f.bind = sha256hex(bind)
	if !a.ssoState.addFlow(sha256hex(state), f, a.now()) {
		back(ssoErrBusy)
		return
	}
	setSSOCookie(w, bind, ssoFlowTTL)
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, a.ssoOAuth(c, secret, p, f.redirect).AuthCodeURL(state, oidc.Nonce(f.nonce), oauth2.S256ChallengeOption(f.verifier)), http.StatusSeeOther)
}

// ssoIdentity is what the IdP said about the person, checked.
type ssoIdentity struct {
	issuer, subject string
	email           string // normalised, "" if none or unusable
	verified        bool
	groups          []string
}

// claimAt finds a claim by its name, dots for nested objects ("realm_access.roles").
func claimAt(m map[string]any, name string) (any, bool) {
	if v, ok := m[name]; ok {
		return v, true
	}
	cur := any(m)
	for _, part := range strings.Split(name, ".") {
		o, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		if cur, ok = o[part]; !ok {
			return nil, false
		}
	}
	return cur, true
}

// groupsOf reads a groups claim: a list of strings, or one string.
func groupsOf(v any) []string {
	out := []string{}
	switch x := v.(type) {
	case string:
		out = append(out, x)
	case []any:
		for _, g := range x {
			if s, ok := g.(string); ok && len(out) < 1000 {
				out = append(out, s)
			}
		}
	}
	return out
}

func truthy(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return strings.EqualFold(x, "true")
	}
	return false
}

func anyIn(have, want []string) bool {
	for _, g := range have {
		if slices.Contains(want, g) {
			return true
		}
	}
	return false
}

var errSSOToken = errors.New("the identity provider's answer wasn't accepted")

// ssoExchange turns the callback's code into a checked identity: the code exchanged with the PKCE verifier, the ID
// token verified (go-oidc: signature against the IdP's keys, iss, aud, exp) and here: nonce, azp, iat.
func (a *App) ssoExchange(ctx context.Context, c *ssoConfig, secret string, f *ssoFlow, code string) (*ssoIdentity, error) {
	p, err := a.ssoProvider(ctx, c.Issuer)
	if err != nil {
		return nil, err
	}
	cx, cancel := a.ssoCtx(ctx)
	defer cancel()
	tok, err := a.ssoOAuth(c, secret, p, f.redirect).Exchange(cx, code, oauth2.VerifierOption(f.verifier))
	if err != nil {
		return nil, errSSOToken
	}
	raw, _ := tok.Extra("id_token").(string)
	if raw == "" {
		return nil, errSSOToken
	}
	idt, err := p.Verifier(&oidc.Config{ClientID: c.ClientID, Now: a.now}).Verify(cx, raw)
	if err != nil {
		return nil, errSSOToken
	}
	if idt.Nonce == "" || !ctEqual(idt.Nonce, f.nonce) || idt.Subject == "" || len(idt.Subject) > 255 {
		return nil, errSSOToken
	}
	now := a.now()
	if idt.IssuedAt.IsZero() || idt.IssuedAt.After(now.Add(ssoIATSkew)) || idt.IssuedAt.Before(now.Add(-ssoIATMaxAge)) {
		return nil, errSSOToken
	}
	claims := map[string]any{}
	if idt.Claims(&claims) != nil {
		return nil, errSSOToken
	}
	// azp: when present it names this client, and with more than one audience it must be there
	azp, _ := claims["azp"].(string)
	if (len(idt.Audience) > 1 && azp == "") || (azp != "" && azp != c.ClientID) {
		return nil, errSSOToken
	}
	// e-mail and groups from the user info endpoint when the ID token leaves them out (some IdPs keep the token small);
	// only for the same subject
	_, hasEmail := claims["email"]
	_, hasGroups := claimAt(claims, c.GroupsClaim)
	needGroups := len(c.AllowedGroups) > 0 || len(c.AdminGroups) > 0
	if (!hasEmail || (needGroups && !hasGroups)) && p.UserInfoEndpoint() != "" {
		if ui, err := p.UserInfo(cx, oauth2.StaticTokenSource(tok)); err == nil && ui.Subject == idt.Subject {
			extra := map[string]any{}
			if ui.Claims(&extra) == nil {
				for k, v := range extra {
					if _, ok := claims[k]; !ok && k != "sub" && k != "iss" && k != "aud" {
						claims[k] = v
					}
				}
			}
		}
	}
	id := &ssoIdentity{issuer: c.Issuer, subject: idt.Subject, verified: truthy(claims["email_verified"])}
	if e, ok := claims["email"].(string); ok {
		id.email, _ = normEmail(e)
	}
	if v, ok := claimAt(claims, c.GroupsClaim); ok {
		id.groups = groupsOf(v)
	}
	return id, nil
}

// ssoCallback is where the IdP sends the browser back: the round trip of this browser (its cookie), single use. What
// comes of it: a link made (from Account), or a result for the next step (signin: the password; link: the password
// and second step of the account with this e-mail; signup: a new password), or a reason it ended.
func (a *App) ssoCallback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	clearSSOCookie(w)
	ip := limiterIP(a.clientIP(r))
	if !a.ssoStarts.take("cb|" + ip) {
		ssoBack(w, r, "", "", ssoErrBusy, "")
		return
	}
	f := a.ssoState.takeFlow(sha256hex(q.Get("state")), a.now())
	if f == nil {
		ssoBack(w, r, "", "", ssoErrExpired, "")
		return
	}
	back := func(err string) { ssoBack(w, r, f.app, f.appState, err, "") }
	ck, err := r.Cookie(ssoCookie)
	if err != nil || !ctEqual(sha256hex(ck.Value), f.bind) || ssoRedirectURI(r.Host) != f.redirect {
		back(ssoErrExpired)
		return
	}
	if e := q.Get("error"); e != "" {
		back(map[bool]string{true: ssoErrCancelled, false: ssoErrFailed}[e == "access_denied"])
		return
	}
	c, secret := a.ssoActive()
	if c == nil || c.Issuer != f.issuer || c.ClientID != f.clientID {
		back(ssoErrOff)
		return
	}
	code := q.Get("code")
	if code == "" || len(code) > 4096 {
		back(ssoErrFailed)
		return
	}
	id, err := a.ssoExchange(r.Context(), c, secret, f, code)
	if err != nil {
		back(ssoErrFailed)
		return
	}
	allowed := len(c.AllowedGroups) == 0 || anyIn(id.groups, c.AllowedGroups)
	var linked string
	scanned(a.db.QueryRow(`SELECT user_id FROM sso_links WHERE issuer=? AND subject=?`, id.issuer, id.subject).Scan(&linked))
	// a refusal of an account of this server is logged under its e-mail. One of an IdP account linked to none is
	// logged under one fixed name, never under the e-mail the IdP sends (not checked yet, and maybe unverified or
	// another account's), so such refusals can't take the rows of a real account's sign-in entries (audit keeps
	// auditPerActor per actor); the e-mail goes with it only when the IdP says it is verified
	refused := func(u *user) {
		actor, target := "an account of the identity provider", ""
		if u != nil {
			actor = u.Email
		} else if id.verified {
			target = id.email
		}
		a.audit(actor, "single sign-on refused (groups)", target, "")
	}

	if f.linkUser != "" { // a link asked for under Account, with the password (and second step) just given
		u, err := a.userByID(f.linkUser)
		if err != nil || u.Status != "active" {
			back(ssoErrExpired)
			return
		}
		if !allowed {
			refused(u)
			back(ssoErrNotAllowed)
			return
		}
		if linked != "" && linked != u.ID {
			back(ssoErrElsewhere)
			return
		}
		if err := a.ssoLink(u.ID, id.issuer, id.subject); err != nil {
			back(ssoErrElsewhere)
			return
		}
		a.audit(u.Email, "linked single sign-on", u.Email, "")
		ssoBack(w, r, "", "", "", "linked")
		return
	}

	res := &ssoResult{issuer: id.issuer, subject: id.subject, app: f.app, appChallenge: f.appChallenge,
		conf: ssoConfKey(c), source: challengeSource(ip), expires: a.now().Add(ssoResultTTL)}
	if len(c.AdminGroups) > 0 {
		in := anyIn(id.groups, c.AdminGroups)
		res.admin = &in
	}
	if linked != "" {
		u, err := a.userByID(linked)
		if err != nil || u.Status != "active" {
			back(ssoErrNotAllowed)
			return
		}
		if !allowed {
			refused(u)
			// required mode: the IdP decides who uses the server, so the account's devices are signed out too (as if
			// from another device: they delete what they keep). Optional mode leaves them: the password still signs in.
			if c.Mode == ssoModeRequired {
				a.ssoEndSessions(u.ID)
			}
			back(ssoErrNotAllowed)
			return
		}
		res.kind, res.userID, res.email = "signin", u.ID, u.Email
	} else {
		if !allowed {
			refused(nil)
			back(ssoErrNotAllowed)
			return
		}
		if id.email == "" || !id.verified {
			back(ssoErrUnverified)
			return
		}
		if u, err := a.userByEmail(id.email); err == nil {
			// never linked by the e-mail alone: the account's password (and second step) must say yes once. An account
			// linked to another account of this IdP is not linked again this way (a link to an IdP configured before is)
			if iss, _, _ := a.ssoLinkOf(u.ID); iss == c.Issuer {
				back(ssoErrElsewhere)
				return
			}
			if u.Status != "active" {
				back(ssoErrNotAllowed)
				return
			}
			res.kind, res.userID, res.email = "link", u.ID, u.Email
		} else {
			if !c.Signup {
				back(ssoErrNoAccount)
				return
			}
			var n int
			scanned(a.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n))
			if n == 0 {
				back(ssoErrSetup)
				return
			}
			res.kind, res.email = "signup", id.email
		}
	}
	code2 := randToken()
	if !a.ssoState.addResult(sha256hex(code2), res, a.now()) {
		back(ssoErrBusy)
		return
	}
	if f.app != "" {
		ssoBack(w, r, f.app, f.appState, "", "c="+code2)
		return
	}
	setSSOCookie(w, code2, ssoResultTTL)
	ssoBack(w, r, "", "", "", "done")
}

// ssoEndSessions signs out every device of the account as if from another device.
func (a *App) ssoEndSessions(userID string) {
	a.remember(`user_id=?`, userID)
	a.deleteSessions(`user_id=?`, userID)
	a.moveEpoch(userID)
	a.pending.dropUser(userID, a.now())
	a.live.recheck(userID)
}

// ssoLink links the account to the IdP's account (replacing a link it had). Fails when that IdP account is linked to
// another account.
func (a *App) ssoLink(userID, issuer, subject string) error {
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var other string
	if tx.QueryRow(`SELECT user_id FROM sso_links WHERE issuer=? AND subject=?`, issuer, subject).Scan(&other) == nil && other != userID {
		return errors.New("linked elsewhere")
	}
	if _, err := tx.Exec(`INSERT INTO sso_links(user_id,issuer,subject,linked_at) VALUES (?,?,?,?)
		ON CONFLICT(user_id) DO UPDATE SET issuer=excluded.issuer, subject=excluded.subject, linked_at=excluded.linked_at, last_used_at=0`,
		userID, issuer, subject, a.now().Unix()); err != nil {
		return err
	}
	return tx.Commit()
}

type ssoClaimReq struct {
	Code     string `json:"code"`
	Verifier string `json:"verifier"`
}

// ssoClaim exchanges the round trip's result for a token the next step sends: the web app's comes in its cookie, the
// Android app's as the code from its address with the verifier of the challenge it started with. Single use.
func (a *App) ssoClaim(w http.ResponseWriter, r *http.Request) {
	var req ssoClaimReq
	if !readJSON(w, r, &req) {
		return
	}
	ip := "ssoclaim|" + limiterIP(a.clientIP(r))
	if !a.loginIP.allowed(ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var res *ssoResult
	if req.Code != "" {
		if len(req.Code) > 100 || len(req.Verifier) < 43 || len(req.Verifier) > 128 {
			fail(w, 400, "invalid request")
			return
		}
		want := s256(req.Verifier)
		res = a.ssoState.takeResult(sha256hex(req.Code), a.now(), func(x *ssoResult) bool {
			return !x.claimed && x.app != "" && ctEqual(x.appChallenge, want)
		})
	} else if ck, err := r.Cookie(ssoCookie); err == nil {
		clearSSOCookie(w)
		res = a.ssoState.takeResult(sha256hex(ck.Value), a.now(), func(x *ssoResult) bool { return !x.claimed && x.app == "" })
	}
	if res == nil {
		a.loginIP.fail(ip)
		writeJSON(w, 401, map[string]string{"error": "this single sign-on expired; start again", "code": "sso_expired"})
		return
	}
	tok := randToken()
	res.claimed = true
	res.expires = a.now().Add(ssoResultTTL)
	if !a.ssoState.addResult(sha256hex(tok), res, a.now()) {
		failBusy(w)
		return
	}
	name := "single sign-on"
	if c, _ := a.ssoActive(); c != nil {
		name = c.DisplayName
	}
	writeJSON(w, 200, map[string]any{"token": tok, "kind": res.kind, "email": res.email, "display_name": name,
		"expires_in": int(ssoResultTTL.Seconds())})
}

type ssoAppCodeReq struct {
	Code string `json:"code"`
}

// ssoAppCheck: the /sso page asks, before it hands an Android app's result to the app's address, which account the
// result is for, so the person can confirm that they just started it in the app (the address can reach any app that
// registered the scheme, and anyone can start a round trip). The result stays, unclaimed.
func (a *App) ssoAppCheck(w http.ResponseWriter, r *http.Request) {
	var req ssoAppCodeReq
	if !readJSON(w, r, &req) {
		return
	}
	ip := "ssoclaim|" + limiterIP(a.clientIP(r))
	if !a.loginIP.allowed(ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	var kind, email string
	if req.Code != "" && len(req.Code) <= 100 {
		a.ssoState.peekResult(sha256hex(req.Code), a.now(), func(x *ssoResult) bool {
			if x.claimed || x.app == "" {
				return false
			}
			kind, email = x.kind, x.email
			return true
		})
	}
	if kind == "" {
		a.loginIP.fail(ip)
		writeJSON(w, 401, map[string]string{"error": "this single sign-on expired; start again", "code": "sso_expired"})
		return
	}
	name := "single sign-on"
	if c, _ := a.ssoActive(); c != nil {
		name = c.DisplayName
	}
	writeJSON(w, 200, map[string]any{"kind": kind, "email": email, "display_name": name})
}

// ssoAppCancel: the person said no on the /sso page: the app's result is dropped, so no app can claim it.
func (a *App) ssoAppCancel(w http.ResponseWriter, r *http.Request) {
	var req ssoAppCodeReq
	if !readJSON(w, r, &req) {
		return
	}
	if req.Code != "" && len(req.Code) <= 100 {
		a.ssoState.takeResult(sha256hex(req.Code), a.now(), func(x *ssoResult) bool { return !x.claimed && x.app != "" })
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ssoTake takes a claimed result for the account u (signin or link) at the password step; nil when there is none.
func (a *App) ssoTake(token string, u *user) *ssoResult {
	return a.ssoState.takeResult(sha256hex(token), a.now(), func(x *ssoResult) bool {
		return x.claimed && x.userID == u.ID && (x.kind == "signin" || x.kind == "link")
	})
}

// ssoBeforeSession runs right before an SSO sign-in's session starts (the password, and the second step where it was
// asked for, were right): a link by e-mail is made now. False (and answered) when it can't be.
//
// The result was decided at the callback (the groups, the link it signs in by): it is used only while the settings it
// was decided under are still in force and, for a sign-in, the account is still linked to that IdP account. So an
// administrator who narrows the allowed or admin groups, or removes the link, also ends the round trips under way.
func (a *App) ssoBeforeSession(w http.ResponseWriter, u *user, res *ssoResult) bool {
	c, _ := a.ssoActive()
	if c == nil || c.Issuer != res.issuer || ssoConfKey(c) != res.conf {
		writeJSON(w, 401, map[string]string{"error": "single sign-on was turned off or changed meanwhile", "code": "sso_expired"})
		return false
	}
	if res.kind == "signin" {
		if iss, sub, _ := a.ssoLinkOf(u.ID); iss != res.issuer || sub != res.subject {
			writeJSON(w, 401, map[string]string{"error": "single sign-on was turned off or changed meanwhile", "code": "sso_expired"})
			return false
		}
	}
	if res.kind != "link" {
		return true
	}
	if err := a.ssoLink(u.ID, res.issuer, res.subject); err != nil {
		writeJSON(w, 409, map[string]string{"error": "this account of the identity provider is linked to another account", "code": "sso_linked_elsewhere"})
		return false
	}
	a.audit(u.Email, "linked single sign-on", u.Email, "")
	return true
}

// ssoSignedIn runs once an SSO sign-in's session started: the activity log, and the role from the admin groups.
func (a *App) ssoSignedIn(u *user, res *ssoResult) {
	a.db.Exec(`UPDATE sso_links SET last_used_at=? WHERE user_id=?`, a.now().Unix(), u.ID)
	a.audit(u.Email, "signed in with single sign-on", u.Email, "")
	if res.admin != nil {
		a.ssoSyncRole(u.ID, *res.admin)
	}
}

// ssoSyncRole makes the account an administrator when it is in the admin groups, and a regular user (default limit)
// when it is not, never the last active administrator.
func (a *App) ssoSyncRole(userID string, admin bool) {
	a.adminMu.Lock()
	defer a.adminMu.Unlock()
	u, err := a.userByID(userID)
	if err != nil || (u.Role == "admin") == admin {
		return
	}
	var res sql.Result
	if admin {
		res, err = a.db.Exec(`UPDATE users SET role='admin', quota_bytes=0 WHERE id=? AND role='user'`, userID)
	} else {
		res, err = a.db.Exec(`UPDATE users SET role='user', quota_bytes=? WHERE id=? AND role='admin' AND `+keepsAdmin, a.defaultQuota(), userID)
	}
	if rowsAffected(res, err) == 1 {
		role := map[bool]string{true: "admin", false: "user"}[admin]
		if !admin {
			a.dropInvitesOf(userID, `1`)
		}
		a.audit(ssoActor, "role changed", u.Email, role)
	}
}

type ssoSignupReq struct {
	Token string `json:"token"`
	keyBundle
}

// ssoSignup creates the account of a signup result: the keys made in the browser for a new password, as with an
// invite; the storage limit is the default for new people, the role from the admin groups.
func (a *App) ssoSignup(w http.ResponseWriter, r *http.Request) {
	var req ssoSignupReq
	if !readJSON(w, r, &req) {
		return
	}
	ip := "ssosignup|" + limiterIP(a.clientIP(r))
	if !a.loginIP.allowed(ip) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	if req.keyBundle.validate() != nil || req.Token == "" {
		fail(w, 400, "invalid request")
		return
	}
	res := a.ssoState.takeResult(sha256hex(req.Token), a.now(), func(x *ssoResult) bool { return x.claimed && x.kind == "signup" })
	c, _ := a.ssoActive()
	if res == nil || c == nil || !c.Signup || c.Issuer != res.issuer || ssoConfKey(c) != res.conf {
		a.loginIP.fail(ip)
		writeJSON(w, 401, map[string]string{"error": "this single sign-on expired; start again", "code": "sso_expired"})
		return
	}
	role := "user"
	if res.admin != nil && *res.admin {
		role = "admin"
	}
	defQuota := a.defaultQuota()
	a.acceptMu.Lock()
	defer a.acceptMu.Unlock()
	tx, err := a.db.BeginTx(r.Context(), nil)
	if err != nil {
		serverError(w, err)
		return
	}
	defer tx.Rollback()
	uid, err := insertUser(r.Context(), tx, res.email, role, defQuota, req.keyBundle, a.now())
	if err != nil {
		if isUniqueViolation(err) {
			fail(w, 409, "an account with this e-mail already exists")
			return
		}
		serverError(w, err)
		return
	}
	if _, err := tx.Exec(`INSERT INTO sso_links(user_id,issuer,subject,linked_at,last_used_at) VALUES (?,?,?,?,?)`,
		uid, res.issuer, res.subject, a.now().Unix(), a.now().Unix()); err != nil {
		writeJSON(w, 409, map[string]string{"error": "this account of the identity provider is linked to another account", "code": "sso_linked_elsewhere"})
		return
	}
	if err := tx.Commit(); err != nil {
		serverError(w, err)
		return
	}
	ss, err := a.startSession(w, r, uid, "")
	if err != nil {
		serverError(w, err)
		return
	}
	u, _ := a.userByID(uid)
	a.audit(res.email, "joined with single sign-on", res.email, role)
	writeJSON(w, 201, a.sessionBundle(u, ss))
}

// ---- Account ----

func (a *App) ssoMe(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	c, _ := a.ssoActive()
	iss, _, at := a.ssoLinkOf(u.ID)
	out := map[string]any{"available": c != nil, "linked": iss != "", "linked_at": at}
	if c != nil {
		out["display_name"] = c.DisplayName
		out["mode"] = c.Mode
		out["can_unlink"] = iss != "" && c.Mode != ssoModeRequired
		out["current"] = iss == c.Issuer // linked to the IdP in force (not one configured before)
	} else {
		out["can_unlink"] = iss != ""
	}
	writeJSON(w, 200, out)
}

// ssoLinkStart: under Account, link the signed-in account to the IdP. The password (and the second step when it is
// on) first, as for a password change; then a link intent for this browser session, which /api/auth/sso/start takes.
func (a *App) ssoLinkStart(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req proofReq
	if !readJSON(w, r, &req) {
		return
	}
	if c, _ := a.ssoActive(); c == nil {
		fail(w, 404, "single sign-on is off")
		return
	}
	if !a.checkPassword(w, r, u, s, "ssolink", req.CurrentAuth) || !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	l := randToken()
	if !a.ssoState.addIntent(sha256hex(l), &ssoIntent{userID: u.ID, sessHash: s.IDHash, expires: a.now().Add(ssoIntentTTL)}, a.now()) {
		failBusy(w)
		return
	}
	writeJSON(w, 200, map[string]string{"url": "/api/auth/sso/start?link=" + url.QueryEscape(l)})
}

// ssoUnlinkMe removes the account's link, with the password (and second step). Not while SSO is required: then only
// an administrator or the server console can (someone the IdP turned away must not unlink and go on with the password).
func (a *App) ssoUnlinkMe(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req proofReq
	if !readJSON(w, r, &req) {
		return
	}
	if a.ssoRequired(u) {
		writeJSON(w, 403, map[string]string{"code": "sso_required", "error": "single sign-on is required on this server; an administrator can remove the link"})
		return
	}
	if iss, _, _ := a.ssoLinkOf(u.ID); iss == "" {
		fail(w, 404, "not linked")
		return
	}
	if !a.checkPassword(w, r, u, s, "ssounlink", req.CurrentAuth) || !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	a.db.Exec(`DELETE FROM sso_links WHERE user_id=?`, u.ID)
	a.ssoState.dropUser(u.ID)
	a.audit(u.Email, "unlinked single sign-on", u.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}
