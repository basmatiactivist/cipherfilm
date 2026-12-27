package main

// Single sign-on with OpenID Connect (docs/SSO.md), in the way Vaultwarden does it: the identity provider (IdP) says
// who someone is and whether they may use this server (its groups); the person's own password still opens their
// library. The IdP never sees a key, and neither does the server: an SSO sign-in still sends the password's proof
// (authKey, docs/CRYPTO.md), checked as at any sign-in, before the server hands out the wrapped master key. So an IdP
// alone, however compromised, can't start a session of an existing account or get anything to guess the password
// against; it can only create new accounts when sign-up through it is on (docs/THREAT_MODEL.md).
//
// The round trip is the authorization code flow with PKCE (S256), a state and a nonce, all bound to the browser that
// started it by an HttpOnly cookie, single use and short-lived. The ID token is checked by go-oidc (signature against
// the IdP's JWKS, refetched when a new key id shows up; iss; aud; exp) and here (nonce, azp, iat). The Android app goes
// through the browser and gets back only a one-time code at its fixed address, which counts only with the verifier of
// the challenge the app made for this one request.

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const (
	ssoCookie      = "__Host-cf-sso" // binds a round trip (and then its result) to the browser that started it
	ssoFlowTTL     = 10 * time.Minute
	ssoResultTTL   = 10 * time.Minute
	ssoIntentTTL   = 5 * time.Minute
	ssoEntriesMax  = 10000 // round trips, results and link intents held at once, each
	ssoPerSource   = 20    // round trips, and results, held for one source (challengeSource) at once, each
	ssoPerSubject  = 3     // results held for one account of the IdP at once
	ssoHTTPTimeout = 10 * time.Second
	ssoBodyMax     = 1 << 20 // the IdP's discovery document, keys, token and user info answers
	ssoIATSkew     = 2 * time.Minute
	ssoIATMaxAge   = 10 * time.Minute // an ID token is made for this exchange: an older one is not this sign-in's
	ssoProviderTTL = time.Hour        // the discovery document is fetched again after this (keys rotate on their own)
	ssoStartsMax   = 60               // round trips started (and callbacks) per source per 15 minutes
	ssoTestsMax    = 20               // "Test connection" per session per 15 minutes

	ssoModeOptional = "optional" // password sign-in and SSO both work
	ssoModeRequired = "required" // accounts linked to SSO sign in only through it (the password still unlocks)

	settingSSO       = "sso_config"        // the settings made in Admin, JSON (ssoConfig)
	settingSSOSecret = "sso_client_secret" // the client secret made in Admin, sealed (sealSSOSecret)

	ssoActor = "single sign-on" // the activity log's actor for what the IdP's groups change
)

// ssoConfig is the SSO setup: from Admin (settingSSO), each field overridden by its environment variable (ssoEnv).
type ssoConfig struct {
	Enabled       bool     `json:"enabled"`
	Issuer        string   `json:"issuer"`
	ClientID      string   `json:"client_id"`
	Scopes        []string `json:"scopes"`
	DisplayName   string   `json:"display_name"`
	GroupsClaim   string   `json:"groups_claim"`
	AllowedGroups []string `json:"allowed_groups"` // empty: anyone the IdP signs in
	AdminGroups   []string `json:"admin_groups"`   // empty: SSO doesn't touch who is an administrator
	Signup        bool     `json:"signup"`
	Mode          string   `json:"mode"`
	SecondStep    bool     `json:"second_step"` // the IdP's sign-in counts as the second step
}

func ssoDefaults() ssoConfig {
	return ssoConfig{Scopes: []string{"openid", "email", "profile"}, DisplayName: "single sign-on", GroupsClaim: "groups",
		AllowedGroups: []string{}, AdminGroups: []string{}, Mode: ssoModeOptional}
}

// ssoFields are the settings in the order Admin shows them, each with its environment variable (SSO_ + upper case).
var ssoFields = []string{"enabled", "issuer", "client_id", "scopes", "display_name", "groups_claim", "allowed_groups",
	"admin_groups", "signup", "mode", "second_step"}

func ssoEnvName(field string) string { return "SSO_" + strings.ToUpper(field) }

// ssoEnv is what the environment sets; a variable that is empty counts as not set (compose.yaml passes every one).
type ssoEnv struct {
	vals      map[string]string // field -> value
	secret    string            // SSO_CLIENT_SECRET, or the file SSO_CLIENT_SECRET_FILE names
	secretSet bool
	allowHTTP bool // SSO_ALLOW_HTTP=1: an http issuer on a test host (ssoIssuerOK), for testing only
}

func readSSOEnv(getenv func(string) string, readFile func(string) ([]byte, error)) (ssoEnv, error) {
	e := ssoEnv{vals: map[string]string{}}
	for _, f := range ssoFields {
		if v := strings.TrimSpace(getenv(ssoEnvName(f))); v != "" {
			e.vals[f] = v
		}
	}
	if v := getenv("SSO_CLIENT_SECRET"); v != "" {
		e.secret, e.secretSet = v, true
	}
	if p := strings.TrimSpace(getenv("SSO_CLIENT_SECRET_FILE")); p != "" {
		if e.secretSet {
			return e, errors.New("SSO_CLIENT_SECRET and SSO_CLIENT_SECRET_FILE: set only one")
		}
		b, err := readFile(p)
		if err != nil {
			return e, fmt.Errorf("SSO_CLIENT_SECRET_FILE: %v", err)
		}
		e.secret, e.secretSet = strings.TrimRight(string(b), "\r\n"), true
	}
	switch v := strings.TrimSpace(getenv("SSO_ALLOW_HTTP")); v {
	case "", "0":
	case "1":
		e.allowHTTP = true
	default:
		return e, fmt.Errorf("SSO_ALLOW_HTTP: 1 or 0, not %q", v)
	}
	var c ssoConfig
	if err := e.apply(&c); err != nil {
		return e, err
	}
	return e, nil
}

func parseBool(name, v string) (bool, error) {
	switch strings.ToLower(v) {
	case "1", "true", "yes", "on":
		return true, nil
	case "0", "false", "no", "off":
		return false, nil
	}
	return false, fmt.Errorf("%s: 1 or 0, not %q", name, v)
}

// splitList reads a list: comma-separated (group names may contain spaces), or for scopes also space-separated.
func splitList(v string, spaces bool) []string {
	out := []string{}
	for _, f := range strings.FieldsFunc(v, func(r rune) bool { return r == ',' || (spaces && r == ' ') }) {
		if f = strings.TrimSpace(f); f != "" && !slices.Contains(out, f) {
			out = append(out, f)
		}
	}
	return out
}

// apply puts the environment's values into c.
func (e ssoEnv) apply(c *ssoConfig) error {
	var err error
	for f, v := range e.vals {
		name := ssoEnvName(f)
		switch f {
		case "enabled":
			c.Enabled, err = parseBool(name, v)
		case "signup":
			c.Signup, err = parseBool(name, v)
		case "second_step":
			c.SecondStep, err = parseBool(name, v)
		case "issuer":
			c.Issuer = v
		case "client_id":
			c.ClientID = v
		case "display_name":
			c.DisplayName = v
		case "groups_claim":
			c.GroupsClaim = v
		case "mode":
			c.Mode = strings.ToLower(v)
		case "scopes":
			c.Scopes = splitList(v, true)
		case "allowed_groups":
			c.AllowedGroups = splitList(v, false)
		case "admin_groups":
			c.AdminGroups = splitList(v, false)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

var (
	ssoClaimRe = regexp.MustCompile(`^[A-Za-z0-9_:/-]+(\.[A-Za-z0-9_:/-]+)*$`)
	ssoScopeRe = regexp.MustCompile(`^[\x21\x23-\x5b\x5d-\x7e]{1,100}$`) // RFC 6749 scope-token
)

func printable(s string) bool {
	for _, r := range s {
		if !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

// validate checks a configuration; only an enabled one must be complete.
func (c *ssoConfig) validate(allowHTTP bool) error {
	if c.Mode != ssoModeOptional && c.Mode != ssoModeRequired {
		return errors.New("mode: optional or required")
	}
	if len(c.ClientID) > 500 || !printable(c.ClientID) {
		return errors.New("client id: at most 500 printable characters")
	}
	if c.DisplayName = strings.TrimSpace(c.DisplayName); c.DisplayName == "" || len([]rune(c.DisplayName)) > 40 || !printable(c.DisplayName) {
		return errors.New("display name: 1 to 40 printable characters")
	}
	if len(c.GroupsClaim) > 100 || !ssoClaimRe.MatchString(c.GroupsClaim) {
		return errors.New("groups claim: a claim name such as groups (letters, digits, _ : / -, dots for nested claims)")
	}
	if !slices.Contains(c.Scopes, "openid") {
		c.Scopes = append([]string{"openid"}, c.Scopes...)
	}
	if len(c.Scopes) > 20 {
		return errors.New("scopes: at most 20")
	}
	for _, s := range c.Scopes {
		if !ssoScopeRe.MatchString(s) {
			return fmt.Errorf("scope %q is not a valid scope", s)
		}
	}
	for _, l := range [][]string{c.AllowedGroups, c.AdminGroups} {
		if len(l) > 50 {
			return errors.New("groups: at most 50 per list")
		}
		for _, g := range l {
			if g == "" || len(g) > 200 || !printable(g) || strings.Contains(g, ",") {
				return fmt.Errorf("group %q: 1 to 200 printable characters, no comma", g)
			}
		}
	}
	if c.Issuer != "" || c.Enabled {
		if err := ssoIssuerOK(c.Issuer, allowHTTP); err != nil {
			return err
		}
	}
	if c.Enabled && c.ClientID == "" {
		return errors.New("client id: needed to turn single sign-on on")
	}
	return nil
}

// ssoIssuerOK: an https address without query, fragment or user name. http only with SSO_ALLOW_HTTP=1, and only for a
// test host: localhost, a loopback address or a name without a dot (a container on the same Docker network).
func ssoIssuerOK(s string, allowHTTP bool) error {
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || len(s) > 500 || u.Opaque != "" {
		return errors.New("issuer: the identity provider's https address, e.g. https://id.example.org/realms/photos")
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		if allowHTTP && ssoTestHost(u.Hostname()) {
			return nil
		}
	}
	return errors.New("issuer: must start with https://")
}

func ssoTestHost(h string) bool {
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	h = strings.ToLower(h)
	return h == "localhost" || strings.HasSuffix(h, ".localhost") || (h != "" && !strings.Contains(h, "."))
}

// ---- the configuration as stored ----

func (a *App) ssoAEAD() cipher.AEAD {
	block, err := aes.NewCipher(hmacSum(a.secret, "cipherfilm sso client secret at rest v1"))
	if err != nil {
		panic(err)
	}
	g, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return g
}

// sealSSOSecret encrypts the client secret made in Admin for the settings table, as authenticator secrets are.
func (a *App) sealSSOSecret(s string) string {
	g := a.ssoAEAD()
	nonce := randBytes(g.NonceSize())
	return "1." + b64.EncodeToString(append(nonce, g.Seal(nil, nonce, []byte(s), []byte("sso-client-secret"))...))
}

func (a *App) openSSOSecret(stored string) string {
	v, ok := strings.CutPrefix(stored, "1.")
	if !ok {
		return ""
	}
	b, err := b64.DecodeString(v)
	g := a.ssoAEAD()
	if err != nil || len(b) < g.NonceSize()+g.Overhead() {
		return ""
	}
	p, err := g.Open(nil, b[:g.NonceSize()], b[g.NonceSize():], []byte("sso-client-secret"))
	if err != nil {
		return ""
	}
	return string(p)
}

// ssoStored is the configuration made in Admin, without the environment.
func (a *App) ssoStored() ssoConfig {
	c := ssoDefaults()
	if v := a.setting(settingSSO); v != "" {
		json.Unmarshal([]byte(v), &c)
	}
	return c
}

// ssoConf is the configuration in force (Admin's, the environment's on top) and the client secret.
func (a *App) ssoConf() (ssoConfig, string) {
	c := a.ssoStored()
	a.ssoEnv.apply(&c) // checked at start (readSSOEnv)
	secret := a.openSSOSecret(a.setting(settingSSOSecret))
	if a.ssoEnv.secretSet {
		secret = a.ssoEnv.secret
	}
	return c, secret
}

// ssoActive is the configuration when SSO is on and complete, nil otherwise.
func (a *App) ssoActive() (*ssoConfig, string) {
	c, secret := a.ssoConf()
	if !c.Enabled || c.validate(a.ssoEnv.allowHTTP) != nil {
		return nil, ""
	}
	return &c, secret
}

// ssoLinkOf is the account's link to the IdP: issuer and subject, "" when it has none.
func (a *App) ssoLinkOf(userID string) (issuer, subject string, linkedAt int64) {
	a.db.QueryRow(`SELECT issuer,subject,linked_at FROM sso_links WHERE user_id=?`, userID).Scan(&issuer, &subject, &linkedAt)
	return
}

// ssoRequired: the account must sign in through the IdP (SSO on, mode required, the account linked to the IdP in
// force; a link to one configured before doesn't count). Accounts without a link keep signing in with their password:
// the way back in when the IdP is gone (docs/SSO.md, "Break glass").
func (a *App) ssoRequired(u *user) bool {
	c, _ := a.ssoActive()
	if c == nil || c.Mode != ssoModeRequired {
		return false
	}
	iss, _, _ := a.ssoLinkOf(u.ID)
	return iss == c.Issuer
}

// ssoSecondStep: the administrator lets the IdP's sign-in count as the second step (docs/SSO.md says what that costs).
func (a *App) ssoSecondStep() bool {
	c, _ := a.ssoActive()
	return c != nil && c.SecondStep
}

func failSSORequired(w http.ResponseWriter, a *App) {
	name := "single sign-on"
	if c, _ := a.ssoActive(); c != nil {
		name = c.DisplayName
	}
	writeJSON(w, 403, map[string]string{"code": "sso_required", "display_name": name,
		"error": "this account signs in with " + name + "; your password then unlocks it"})
}

// ---- talking to the IdP ----

// capBody fails a read past ssoBodyMax, so an IdP (or whatever answers at its address) can't fill the memory.
type capBody struct {
	io.ReadCloser
	left int64
}

func (b *capBody) Read(p []byte) (int, error) {
	if b.left <= 0 {
		return 0, errors.New("answer too large")
	}
	if int64(len(p)) > b.left {
		p = p[:b.left]
	}
	n, err := b.ReadCloser.Read(p)
	b.left -= int64(n)
	if b.left <= 0 && err == nil {
		// exactly at the cap: one more byte would be too many; look ahead once
		var one [1]byte
		if m, _ := b.ReadCloser.Read(one[:]); m > 0 {
			return n, errors.New("answer too large")
		}
		return n, io.EOF
	}
	return n, err
}

type capTransport struct{ base http.RoundTripper }

func (t capTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := t.base.RoundTrip(r)
	if err == nil {
		resp.Body = &capBody{resp.Body, ssoBodyMax}
	}
	return resp, err
}

// newSSOClient is the client for the IdP: a timeout, a cap on every answer, no redirects (the discovery document
// names every address).
func newSSOClient(base http.RoundTripper) *http.Client {
	if base == nil {
		base = http.DefaultTransport.(*http.Transport).Clone()
	}
	return &http.Client{Timeout: ssoHTTPTimeout, Transport: capTransport{base},
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("the identity provider redirected") }}
}

func (a *App) ssoCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(ctx, 2*ssoHTTPTimeout)
	return oidc.ClientContext(context.WithValue(ctx, oauth2.HTTPClient, a.ssoClient), a.ssoClient), cancel
}

type ssoProviderCache struct {
	mu     sync.Mutex
	issuer string
	p      *oidc.Provider
	at     time.Time
}

// ssoProvider is the IdP's discovery document (and its keys, which go-oidc fetches again when a token names a key it
// doesn't know: rotation), cached for ssoProviderTTL. go-oidc refuses a document whose issuer isn't the configured one.
func (a *App) ssoProvider(ctx context.Context, issuer string) (*oidc.Provider, error) {
	a.ssoProv.mu.Lock()
	defer a.ssoProv.mu.Unlock()
	if a.ssoProv.p != nil && a.ssoProv.issuer == issuer && a.now().Sub(a.ssoProv.at) < ssoProviderTTL {
		return a.ssoProv.p, nil
	}
	c, cancel := a.ssoCtx(context.WithoutCancel(ctx))
	defer cancel()
	p, err := oidc.NewProvider(c, issuer)
	if err != nil {
		return nil, err
	}
	a.ssoProv.issuer, a.ssoProv.p, a.ssoProv.at = issuer, p, a.now()
	return p, nil
}

func (a *App) ssoForget() {
	a.ssoProv.mu.Lock()
	a.ssoProv.p = nil
	a.ssoProv.mu.Unlock()
}

// ---- round trips, results, link intents (in memory) ----

type ssoFlow struct {
	bind, nonce, verifier, redirect string // bind: SHA-256 of the cookie that started it
	issuer, clientID                string // the configuration it was started with
	app, appState, appChallenge     string // the Android app's request: which app, its state, its challenge
	linkUser                        string // a link asked for under Account (ssoLinkStart)
	source                          string // who started it (challengeSource): its share of the store is capped
	expires                         time.Time
}

func (f *ssoFlow) heldBy() (string, string) { return f.source, "" }
func (f *ssoFlow) expiry() time.Time        { return f.expires }

type ssoResult struct {
	kind              string // "signin", "link" (an account with this verified e-mail, not linked yet), "signup"
	userID, email     string
	issuer, subject   string
	admin             *bool // in the admin groups; nil when none are set
	app, appChallenge string
	claimed           bool   // its code was exchanged for a token (ssoClaim)
	conf              string // the settings it was decided under (ssoConfKey): used only while they are in force
	source            string // whose callback made it (challengeSource): its share of the store is capped
	expires           time.Time
}

func (r *ssoResult) heldBy() (string, string) { return r.source, r.issuer + "\x00" + r.subject }
func (r *ssoResult) expiry() time.Time        { return r.expires }

// ssoHeld is what the round-trip and result stores hold: whose it is (a source, and for a result the IdP's account)
// and until when.
type ssoHeld interface {
	heldBy() (source, subject string)
	expiry() time.Time
}

// putHeld stores v under k in m (swept already), as challengeStore.putFrom does: a source holds at most perSource
// entries and an IdP account at most perSubject (0: no such cap), a newer one replacing its oldest. When m holds max,
// the new one takes the place of the oldest of the source that holds the most, as long as that is more than the new
// one's source holds: so many sources filling the store never shut out another source, they only end up with equal
// shares. False only when no source holds more than the new one's.
func putHeld[T ssoHeld](m map[string]T, k string, v T, max, perSource, perSubject int) bool {
	src, sub := v.heldBy()
	oldest := func(match func(T) bool) (string, int) {
		o, n := "", 0
		for key, x := range m {
			if match(x) {
				if n++; n == 1 || x.expiry().Before(m[o].expiry()) {
					o = key
				}
			}
		}
		return o, n
	}
	bySource := func(s string) func(T) bool { return func(x T) bool { xs, _ := x.heldBy(); return xs == s } }
	if sub != "" && perSubject > 0 {
		for {
			o, n := oldest(func(x T) bool { _, xs := x.heldBy(); return xs == sub })
			if n < perSubject {
				break
			}
			delete(m, o)
		}
	}
	for {
		o, n := oldest(bySource(src))
		if n < perSource {
			break
		}
		delete(m, o)
	}
	if len(m) >= max {
		counts := map[string]int{}
		for _, x := range m {
			s, _ := x.heldBy()
			counts[s]++
		}
		heavy, most := "", -1
		for s, n := range counts {
			if n > most || (n == most && s < heavy) {
				heavy, most = s, n
			}
		}
		if most <= counts[src] {
			return false
		}
		o, _ := oldest(bySource(heavy))
		delete(m, o)
	}
	m[k] = v
	return true
}

// ssoConfKey sums up the settings an SSO result is decided under (who may sign in, who is an administrator, whether
// sign-up is open): a result made under other settings is not used (ssoBeforeSession, ssoSignup).
func ssoConfKey(c *ssoConfig) string {
	b, _ := json.Marshal([]any{c.Issuer, c.ClientID, c.GroupsClaim, c.AllowedGroups, c.AdminGroups, c.Signup, c.Mode, c.SecondStep})
	return sha256hex(string(b))
}

type ssoIntent struct {
	userID, sessHash string
	expires          time.Time
}

type ssoStore struct {
	mu      sync.Mutex
	flows   map[string]*ssoFlow   // SHA-256 of the state ->
	results map[string]*ssoResult // SHA-256 of the code, the result cookie or the token ->
	intents map[string]*ssoIntent // SHA-256 of a link intent ->
}

func newSSOStore() *ssoStore {
	return &ssoStore{flows: map[string]*ssoFlow{}, results: map[string]*ssoResult{}, intents: map[string]*ssoIntent{}}
}

func sweepMap[T any](m map[string]*T, expired func(*T) bool) {
	for k, v := range m {
		if expired(v) {
			delete(m, k)
		}
	}
}

func (s *ssoStore) sweep(now time.Time) {
	sweepMap(s.flows, func(f *ssoFlow) bool { return now.After(f.expires) })
	sweepMap(s.results, func(r *ssoResult) bool { return now.After(r.expires) })
	sweepMap(s.intents, func(i *ssoIntent) bool { return now.After(i.expires) })
}

func (s *ssoStore) addFlow(k string, f *ssoFlow, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	return putHeld(s.flows, k, f, ssoEntriesMax, ssoPerSource, 0)
}

// takeFlow: single use, whatever comes of it.
func (s *ssoStore) takeFlow(k string, now time.Time) *ssoFlow {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := s.flows[k]
	delete(s.flows, k)
	if f == nil || now.After(f.expires) {
		return nil
	}
	return f
}

func (s *ssoStore) addResult(k string, r *ssoResult, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	return putHeld(s.results, k, r, ssoEntriesMax, ssoPerSource, ssoPerSubject)
}

// takeResult removes and returns the result under k when ok says it is the one asked for; otherwise it stays.
func (s *ssoStore) takeResult(k string, now time.Time, ok func(*ssoResult) bool) *ssoResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.results[k]
	if r == nil || now.After(r.expires) {
		delete(s.results, k)
		return nil
	}
	if !ok(r) {
		return nil
	}
	delete(s.results, k)
	return r
}

func (s *ssoStore) addIntent(k string, i *ssoIntent, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	if len(s.intents) >= ssoEntriesMax {
		return false
	}
	s.intents[k] = i
	return true
}

func (s *ssoStore) takeIntent(k string, now time.Time) *ssoIntent {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.intents[k]
	delete(s.intents, k)
	if i == nil || now.After(i.expires) {
		return nil
	}
	return i
}

// dropUser forgets what is open for an account (deleted, disabled, its link removed).
func (s *ssoStore) dropUser(userID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sweepMap(s.results, func(r *ssoResult) bool { return r.userID == userID })
	sweepMap(s.intents, func(i *ssoIntent) bool { return i.userID == userID })
	sweepMap(s.flows, func(f *ssoFlow) bool { return f.linkUser == userID })
}

// ---- routes ----

func (a *App) ssoRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/auth/sso", a.ssoInfo)
	m.HandleFunc("GET /api/auth/sso/start", a.ssoStart)
	m.HandleFunc("GET /api/auth/sso/callback", a.ssoCallback)
	m.HandleFunc("POST /api/auth/sso/claim", a.ssoClaim)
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

// ssoStart begins a round trip (a top-level navigation): a state, a nonce and a PKCE verifier, kept here, the browser
// given a cookie that names them, and sent on to the IdP. With app=android|android-test (the Android app, through the
// browser), s (its state, given back) and c (base64url SHA-256 of a verifier it keeps): the result goes back to the
// app's fixed address as a code that counts only with that verifier. With link=…: a link asked for under Account
// (ssoLinkStart), from the same browser session.
func (a *App) ssoStart(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	app, appState, appChallenge := q.Get("app"), q.Get("s"), q.Get("c")
	if app != "" {
		if _, ok := ssoApps[app]; !ok || !ssoStateRe.MatchString(appState) || !ssoChallengeRe.MatchString(appChallenge) {
			fail(w, 400, "invalid request")
			return
		}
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
	a.db.QueryRow(`SELECT user_id FROM sso_links WHERE issuer=? AND subject=?`, id.issuer, id.subject).Scan(&linked)
	who := id.email
	if who == "" {
		who = "an account of the identity provider"
	}
	refused := func(u *user) {
		if u != nil {
			who = u.Email
		}
		a.audit(who, "single sign-on refused (groups)", "", "")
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
			a.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n)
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
		fail(w, 500, "server error")
		return
	}
	defer tx.Rollback()
	uid, err := insertUser(r.Context(), tx, res.email, role, defQuota, req.keyBundle, a.now())
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			fail(w, 409, "an account with this e-mail already exists")
			return
		}
		fail(w, 500, "server error")
		return
	}
	if _, err := tx.Exec(`INSERT INTO sso_links(user_id,issuer,subject,linked_at,last_used_at) VALUES (?,?,?,?,?)`,
		uid, res.issuer, res.subject, a.now().Unix(), a.now().Unix()); err != nil {
		writeJSON(w, 409, map[string]string{"error": "this account of the identity provider is linked to another account", "code": "sso_linked_elsewhere"})
		return
	}
	if err := tx.Commit(); err != nil {
		fail(w, 500, "server error")
		return
	}
	ss, err := a.startSession(w, r, uid, "")
	if err != nil {
		fail(w, 500, "server error")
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

// ---- Admin ----

// ssoView is the configuration for Admin: never the client secret, only whether one is set.
func (a *App) ssoView(r *http.Request) map[string]any {
	stored := a.ssoStored()
	c, secret := a.ssoConf()
	locked := map[string]bool{}
	for f := range a.ssoEnv.vals {
		locked[f] = true
	}
	locked["client_secret"] = a.ssoEnv.secretSet
	hosts := []string{}
	for h := range a.hosts {
		hosts = append(hosts, h)
	}
	slices.Sort(hosts)
	uris := []string{}
	for _, h := range hosts {
		if ports := a.ports[h]; len(ports) > 0 {
			for p := range ports {
				uris = append(uris, ssoRedirectURI(net.JoinHostPort(h, p)))
			}
			continue
		}
		uris = append(uris, ssoRedirectURI(h))
	}
	if len(uris) == 0 {
		uris = append(uris, ssoRedirectURI(r.Host))
	}
	slices.Sort(uris)
	var linked int
	a.db.QueryRow(`SELECT COUNT(*) FROM sso_links`).Scan(&linked)
	out := map[string]any{"settings": c, "stored": stored, "locked": locked, "secret_set": secret != "",
		"redirect_uris": uris, "linked_accounts": linked, "active": false}
	if err := c.validate(a.ssoEnv.allowHTTP); err != nil {
		out["problem"] = err.Error()
	} else {
		out["active"] = c.Enabled
	}
	return out
}

func (a *App) ssoAdminGet(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	writeJSON(w, 200, a.ssoView(r))
}

type ssoPutReq struct {
	proofReq
	Settings     ssoConfig `json:"settings"`
	ClientSecret string    `json:"client_secret"` // empty: keep the one set
	ClearSecret  bool      `json:"clear_secret"`
}

// ssoAdminPut stores the settings made in Admin. A setting the environment makes can't be changed here (locked): the
// request must carry the value in force. Who changes them could let an IdP of their choosing create accounts, even
// administrators, so the password (and the second step when it is on) is asked for, as for a password change.
func (a *App) ssoAdminPut(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req ssoPutReq
	if !readJSON(w, r, &req) {
		return
	}
	if len(req.ClientSecret) > 1000 || !printable(req.ClientSecret) {
		fail(w, 400, "client secret: at most 1000 printable characters")
		return
	}
	n := req.Settings
	n.Issuer, n.ClientID = strings.TrimSpace(n.Issuer), strings.TrimSpace(n.ClientID)
	n.Mode = strings.ToLower(strings.TrimSpace(n.Mode))
	n.Scopes, n.AllowedGroups, n.AdminGroups = cleanList(n.Scopes), cleanList(n.AllowedGroups), cleanList(n.AdminGroups)
	cur, _ := a.ssoConf()
	curJ, newJ := ssoFieldMap(cur), ssoFieldMap(n)
	for f := range a.ssoEnv.vals {
		if !jsonEqual(curJ[f], newJ[f]) {
			writeJSON(w, 400, map[string]string{"error": ssoEnvName(f) + " is set on the server; change it there", "code": "locked", "field": f})
			return
		}
	}
	if a.ssoEnv.secretSet && (req.ClientSecret != "" || req.ClearSecret) {
		writeJSON(w, 400, map[string]string{"error": "the client secret is set on the server; change it there", "code": "locked", "field": "client_secret"})
		return
	}
	check := n
	a.ssoEnv.apply(&check)
	if err := check.validate(a.ssoEnv.allowHTTP); err != nil {
		writeJSON(w, 400, map[string]string{"error": err.Error(), "code": "invalid"})
		return
	}
	n.Scopes = check.Scopes // openid added
	n.DisplayName = check.DisplayName
	if !a.checkPassword(w, r, u, s, "ssoadmin", req.CurrentAuth) || !a.stepUp(w, r, u, s, req.Code, req.Passkey) {
		return
	}
	b, _ := json.Marshal(n)
	set := func(k, v string) error {
		_, err := a.db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
		return err
	}
	if err := set(settingSSO, string(b)); err != nil {
		fail(w, 500, "server error")
		return
	}
	if req.ClearSecret {
		a.db.Exec(`DELETE FROM settings WHERE key=?`, settingSSOSecret)
	} else if req.ClientSecret != "" {
		if err := set(settingSSOSecret, a.sealSSOSecret(req.ClientSecret)); err != nil {
			fail(w, 500, "server error")
			return
		}
	}
	a.ssoForget()
	detail := map[bool]string{true: "on", false: "off"}[check.Enabled]
	if check.Enabled {
		detail += ", " + check.Mode
		if check.Signup {
			detail += ", sign-up on"
		}
	}
	a.audit(u.Email, "single sign-on settings changed", "", detail)
	writeJSON(w, 200, a.ssoView(r))
}

func cleanList(l []string) []string {
	out := []string{}
	for _, x := range l {
		if x = strings.TrimSpace(x); x != "" && !slices.Contains(out, x) {
			out = append(out, x)
		}
	}
	return out
}

func ssoFieldMap(c ssoConfig) map[string]json.RawMessage {
	b, _ := json.Marshal(c)
	m := map[string]json.RawMessage{}
	json.Unmarshal(b, &m)
	return m
}

func jsonEqual(a, b json.RawMessage) bool { return string(a) == string(b) }

type ssoTestReq struct {
	Issuer string `json:"issuer"` // empty: the one in force
}

// ssoAdminTest fetches the IdP's discovery document: whether the issuer answers, says it is that issuer, and names
// the addresses a sign-in needs. It tests no credentials (only a real sign-in can).
func (a *App) ssoAdminTest(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	var req ssoTestReq
	if !readJSON(w, r, &req) {
		return
	}
	if !a.ssoTests.take(s.IDHash) {
		fail(w, 429, "too many attempts, try later")
		return
	}
	iss := strings.TrimSpace(req.Issuer)
	if iss == "" {
		c, _ := a.ssoConf()
		iss = c.Issuer
	}
	if err := ssoIssuerOK(iss, a.ssoEnv.allowHTTP); err != nil {
		writeJSON(w, 200, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	cx, cancel := a.ssoCtx(r.Context())
	defer cancel()
	p, err := oidc.NewProvider(cx, iss)
	if err != nil {
		writeJSON(w, 200, map[string]any{"ok": false, "error": ssoTestError(err)})
		return
	}
	var meta struct {
		Methods []string `json:"code_challenge_methods_supported"`
	}
	p.Claims(&meta)
	out := map[string]any{"ok": true, "issuer": iss, "authorization_endpoint": p.Endpoint().AuthURL,
		"token_endpoint": p.Endpoint().TokenURL, "userinfo_endpoint": p.UserInfoEndpoint()}
	if len(meta.Methods) > 0 && !slices.Contains(meta.Methods, "S256") {
		out["warning"] = "the identity provider doesn't list PKCE with S256; sign-in may fail"
	}
	writeJSON(w, 200, out)
}

// ssoTestError says what went wrong without passing on what the address answered (it may be anything).
func ssoTestError(err error) string {
	s := err.Error()
	switch {
	case strings.Contains(s, "did not match the issuer"):
		return "the identity provider calls itself by another address: use exactly its issuer"
	case strings.Contains(s, "too large"):
		return "the answer was too large"
	case strings.Contains(s, "redirected"):
		return "the address redirects elsewhere: use exactly the issuer"
	case strings.Contains(s, "deadline") || strings.Contains(s, "timeout"):
		return "no answer in time"
	case strings.Contains(s, "no such host"):
		return "the name isn't found"
	case strings.Contains(s, "certificate"):
		return "its certificate isn't trusted"
	case strings.Contains(s, "404"):
		return "no discovery document at /.well-known/openid-configuration"
	}
	return "the discovery document couldn't be read"
}

// ssoAdminUnlink removes an account's link: it then signs in with its password again (or links anew).
func (a *App) ssoAdminUnlink(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	target, err := a.userByID(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "not found")
		return
	}
	res, err := a.db.Exec(`DELETE FROM sso_links WHERE user_id=?`, target.ID)
	if rowsAffected(res, err) != 1 {
		fail(w, 404, "not linked")
		return
	}
	a.ssoState.dropUser(target.ID)
	a.audit(u.Email, "single sign-on link removed", target.Email, "")
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ssoStartupNote is logged at start: what the environment sets, so a mistake shows before anyone tries.
func (a *App) ssoStartupNote() string {
	c, _ := a.ssoConf()
	if !c.Enabled {
		return ""
	}
	if err := c.validate(a.ssoEnv.allowHTTP); err != nil {
		return "single sign-on is on but can't work: " + err.Error()
	}
	note := "single sign-on: " + c.Issuer + ", mode " + c.Mode
	if c.Signup && len(c.AllowedGroups) == 0 {
		note += "; sign-up is open to ANYONE the identity provider signs in (no allowed groups)"
	}
	return note
}
