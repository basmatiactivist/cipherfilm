package main

import (
	"encoding/json"
	"net"
	"net/http"
	"slices"
	"strings"

	"github.com/coreos/go-oidc/v3/oidc"
)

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
	scanned(a.db.QueryRow(`SELECT COUNT(*) FROM sso_links`).Scan(&linked))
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
		serverError(w, err)
		return
	}
	if req.ClearSecret {
		a.db.Exec(`DELETE FROM settings WHERE key=?`, settingSSOSecret)
	} else if req.ClientSecret != "" {
		if err := set(settingSSOSecret, a.sealSSOSecret(req.ClientSecret)); err != nil {
			serverError(w, err)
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
