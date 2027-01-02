package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

// mapBundle is sessionBundle as it was, a map, kept here so the typed answer can be checked against it.
func (a *App) mapBundle(u *user, s *session) map[string]any {
	b := map[string]any{
		"user":              userView{u.ID, u.Email, u.Role, u.NSFW},
		"csrf":              s.CSRF,
		"session_id":        s.Pub,
		"indexer":           a.liveIndexer(u),
		"kdf":               json.RawMessage(u.KDF),
		"wrapped_master_pw": u.WrappedMasterPW,
		"wrapped_privkey":   u.WrappedPrivkey,
		"pubkey":            u.Pubkey,
		"kem_pubkey":        u.KEMPubkey,
		"server_version":    version,
		"two_factor":        u.twoFactor(),
		"idle_days":         idleDays(u.IdleDays),
		"old_android_apps":  a.oldAndroidApps(u.ID),
		"sig_pubkey":        u.SigPubkey,
		"identity_sig":      u.IdentitySig,
		"sharing":           a.sharingFor(u.ID),
	}
	if a.mapConf != nil {
		b["map"] = a.mapConf
	}
	return b
}

// The typed session answer writes exactly the bytes the map did (writeJSON's encoder), in every state: with and
// without the map, a password hash to strengthen, the passwordless sign-in's keys (also zero and empty), two-step
// sign-in on, sharing keys set.
func TestSessionBundleSameJSON(t *testing.T) {
	e := newEnv(t)
	e.setupAdmin("admin@x.org")
	u, err := e.app.userByEmail("admin@x.org")
	if err != nil {
		t.Fatal(err)
	}
	s := &session{CSRF: "csrf-1", Pub: "pub-1"}
	enc := func(v any) string {
		w := httptest.NewRecorder()
		writeJSON(w, 200, v)
		return w.Body.String()
	}
	check := func(name string, typed *sessionOut, old map[string]any) {
		t.Helper()
		if got, want := enc(typed), enc(old); got != want {
			t.Errorf("%s:\n got %s\nwant %s", name, got, want)
		}
	}
	for _, m := range []*mapConfig{nil, {Light: []string{"https://a/l.json"}, Dark: []string{"https://a/d.json"}}} {
		e.app.mapConf = m
		check("plain", e.app.sessionBundle(u, s), e.app.mapBundle(u, s))

		up, old := e.app.sessionBundle(u, s), e.app.mapBundle(u, s)
		up.KDFUpgrade, old["kdf_upgrade"] = true, true
		check("kdf upgrade", up, old)

		for _, k := range []struct {
			wrapped, cred string
			saltV         int
		}{{"w", "c", 2}, {"", "", 0}} {
			pl, old := e.app.sessionBundle(u, s), e.app.mapBundle(u, s)
			pl.WrappedMasterPRF, pl.PRFSaltV, pl.CredID = &k.wrapped, &k.saltV, &k.cred
			old["wrapped_master_prf"], old["prf_salt_v"], old["cred_id"] = k.wrapped, k.saltV, k.cred
			check("passwordless", pl, old)
		}
	}
	u2 := *u
	u2.TOTPSecret, u2.NSFW, u2.SigPubkey, u2.IdentitySig, u2.KEMPubkey, u2.IdleDays = "x", true, "sig<&>", "id", "kem", 7
	check("other user state", e.app.sessionBundle(&u2, s), e.app.mapBundle(&u2, s))
	if !bytes.Contains([]byte(enc(e.app.sessionBundle(u, s))), []byte(`"csrf":"csrf-1"`)) {
		t.Fatal("not the session's answer")
	}
}
