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
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
)

const (
	ssoCookie      = "__Host-cf-sso" // binds a round trip (and then its result) to the browser that started it
	ssoFlowTTL     = 10 * time.Minute
	ssoResultTTL   = 10 * time.Minute
	ssoIntentTTL   = 5 * time.Minute
	ssoAppStartTTL = 5 * time.Minute // an app's start token (ssoAppBegin), until the browser opens the start with it
	ssoEntriesMax  = 10000           // round trips, results and link intents held at once, each
	ssoPerSource   = 20              // round trips, and results, held for one source (challengeSource) at once, each
	ssoPerSubject  = 3               // results held for one account of the IdP at once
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
	scanned(a.db.QueryRow(`SELECT issuer,subject,linked_at FROM sso_links WHERE user_id=?`, userID).Scan(&issuer, &subject, &linkedAt))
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
