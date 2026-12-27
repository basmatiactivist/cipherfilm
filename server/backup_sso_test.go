package main

import "testing"

// Single sign-on links and settings, and the documents with an account's sharing choices (contacts, partner), as they
// are in the replaced database: a restore must not bring back a link that was removed, older SSO settings (wider
// groups, no second step), or older sharing settings a device without a version mark would take.
func TestRestoreKeepsLaterSSOAndSharingDocuments(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	e.acceptInvite(e.invite(admin, "carol@x.org"))
	bob, carol := ssoUser(e, "bob@x.org").ID, ssoUser(e, "carol@x.org").ID
	set := func(k, v string) {
		e.app.db.Exec(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
	}
	blob := func(user, name, data string, v int) {
		e.app.db.Exec(`INSERT INTO user_blobs(user_id,name,data_enc,version,updated_at) VALUES (?,?,?,?,1)
			ON CONFLICT(user_id,name) DO UPDATE SET data_enc=excluded.data_enc, version=excluded.version`, user, name, data, v)
	}
	e.app.ssoLink(bob, "https://idp", "u-bob")
	set(settingSSO, `{"enabled":true,"allowed_groups":["everyone"]}`)
	set(settingSSOSecret, "old-sealed")
	blob(bob, "partner", "wide", 1)
	blob(bob, "contacts", "old-pins", 4)
	blob(carol, "people", "names-then", 2)
	if err := runBackup(e.app.dataDir); err != nil {
		t.Fatal(err)
	}
	// since the backup: bob's link removed, carol linked, SSO narrowed, the secret cleared, bob's sharing narrowed
	e.app.db.Exec(`DELETE FROM sso_links WHERE user_id=?`, bob)
	e.app.ssoLink(carol, "https://idp", "u-carol")
	set(settingSSO, `{"enabled":true,"allowed_groups":["photos"],"second_step":false}`)
	e.app.db.Exec(`DELETE FROM settings WHERE key=?`, settingSSOSecret)
	blob(bob, "partner", "narrow", 3)
	blob(bob, "contacts", "new-pins", 6)
	blob(carol, "people", "names-now", 3)

	app2 := restoredApp(t, e)
	var n int
	app2.db.QueryRow(`SELECT COUNT(*) FROM sso_links WHERE user_id=?`, bob).Scan(&n)
	if n != 0 {
		t.Fatal("a removed link came back")
	}
	if iss, sub, _ := app2.ssoLinkOf(carol); iss != "https://idp" || sub != "u-carol" {
		t.Fatalf("a later link was lost: %q %q", iss, sub)
	}
	var conf string
	app2.db.QueryRow(`SELECT value FROM settings WHERE key=?`, settingSSO).Scan(&conf)
	if conf != `{"enabled":true,"allowed_groups":["photos"],"second_step":false}` {
		t.Fatalf("SSO settings after the restore: %s", conf)
	}
	app2.db.QueryRow(`SELECT COUNT(*) FROM settings WHERE key=?`, settingSSOSecret).Scan(&n)
	if n != 0 {
		t.Fatal("a cleared client secret came back")
	}
	read := func(user, name string) (data string, v int) {
		app2.db.QueryRow(`SELECT data_enc,version FROM user_blobs WHERE user_id=? AND name=?`, user, name).Scan(&data, &v)
		return
	}
	if d, v := read(bob, "partner"); d != "narrow" || v != 3 {
		t.Fatalf("partner settings after the restore: %q v%d", d, v)
	}
	if d, v := read(bob, "contacts"); d != "new-pins" || v != 6 {
		t.Fatalf("contacts after the restore: %q v%d", d, v)
	}
	// other documents are the backup's, as before
	if d, _ := read(carol, "people"); d != "names-then" {
		t.Fatalf("people list after the restore: %q", d)
	}
	// the storage count follows the documents carried over
	var used, want int64
	app2.db.QueryRow(`SELECT used_bytes FROM users WHERE id=?`, bob).Scan(&used)
	app2.db.QueryRow(`SELECT `+usedBytesSQL("users.id")+` FROM users WHERE id=?`, bob).Scan(&want)
	if used != want {
		t.Fatalf("used %d, want %d", used, want)
	}
}
