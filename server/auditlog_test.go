package main

import (
	"fmt"
	"testing"
)

// However many entries people write about their own devices, the next administrative entry keeps the earlier
// administrative ones: each part of the log keeps its own newest rows, counted in rows, not ids.
func TestOwnEntriesNeverTrimTheAdminPart(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.acceptInvite(e.invite(admin, "bob@x.org"))
	e.invite(admin, "carla@x.org")
	for i := 0; i < auditKeep+20; i++ { // from several accounts: one alone keeps at most auditPerActor
		who := fmt.Sprintf("u%d@x.org", i%10)
		e.app.audit(who, "signed out a device", who, "phone")
	}
	e.invite(admin, "eve@x.org")
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE actor='admin@x.org' AND action='invited'`).Scan(&n)
	if n != 3 {
		t.Fatalf("admin invites kept after the own entries: %d, want 3", n)
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE ` + selfService).Scan(&n)
	if n != auditKeep {
		t.Fatalf("own entries kept: %d, want %d", n, auditKeep)
	}
	// the admin part is trimmed by its own count
	for i := 0; i < auditKeep+5; i++ {
		e.app.audit("admin@x.org", "changed a setting", "", "")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE NOT ` + selfService).Scan(&n)
	if n != auditKeep {
		t.Fatalf("admin entries kept: %d, want %d", n, auditKeep)
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE ` + selfService).Scan(&n)
	if n != auditKeep {
		t.Fatalf("own entries after admin burst: %d, want %d", n, auditKeep)
	}
}

// Every entry people write about their own sign-in counts as their own, also a new recovery key, so a burst of them
// never trims the administrative part.
func TestOwnSignInChangesAreKeptApart(t *testing.T) {
	e := newEnv(t)
	for _, action := range []string{"signed out a device", "signed out other devices", "signed out unused devices",
		"turned on two-step sign-in", "turned off two-step sign-in", "made new recovery codes", "made a new recovery key",
		"added a passkey", "removed a passkey", "added an authenticator app", "removed the authenticator app",
		"added a sign-in passkey", "removed a sign-in passkey", "recovered the account",
		"strengthened the password hash", "changed their sharing key"} {
		e.app.db.Exec(`DELETE FROM audit_log`)
		e.app.audit("bob@x.org", action, "bob@x.org", "")
		var n int
		e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE ` + ownSignIn).Scan(&n)
		if n != 1 {
			t.Fatalf("%q is not kept with the own entries", action)
		}
	}
}

// Sharing entries (making and revoking links, inviting, leaving) are a part of their own: any account can repeat them
// without limit, so however many it writes they never push out the sign-in changes of other accounts, nor the
// administrators' entries, from the log or from what administrators are shown.
func TestSharingEntriesNeverTrimSignInChanges(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin("admin@x.org")
	e.app.audit("bob@x.org", "turned off two-step sign-in", "bob@x.org", "")
	for i := 0; i < 2*auditKeep; i++ {
		who := fmt.Sprintf("s%d@x.org", i%10)
		e.app.audit(who, "made a share link", "", "")
		e.app.audit(who, "revoked a share link", "", "")
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE actor='bob@x.org' AND action='turned off two-step sign-in'`).Scan(&n)
	if n != 1 {
		t.Fatal("a sign-in change was pushed out by sharing entries")
	}
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE ` + ownSharing).Scan(&n)
	if n != auditKeep {
		t.Fatalf("sharing entries kept: %d, want %d", n, auditKeep)
	}
	_, out := admin.do("GET", "/api/admin/audit", nil, false)
	seen := false
	for _, x := range out["entries"].([]any) {
		if x.(map[string]any)["action"] == "turned off two-step sign-in" {
			seen = true
		}
	}
	if !seen {
		t.Fatal("the sign-in change is not shown to administrators")
	}
}

// One account keeps at most auditPerActor rows in a part people write themselves, so it alone can't push the other
// accounts' entries out of that part.
func TestOneAccountCantFillItsPart(t *testing.T) {
	e := newEnv(t)
	e.app.audit("bob@x.org", "made a new recovery key", "bob@x.org", "")
	e.app.audit("bob@x.org", "shared an album with", "carla@x.org", "")
	for i := 0; i < 2*auditKeep; i++ {
		e.app.audit("eve@x.org", "signed out a device", "eve@x.org", "")
		e.app.audit("eve@x.org", "strengthened the password hash", "eve@x.org", "")
		e.app.audit("eve@x.org", "made a share link", "", "")
	}
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE actor='bob@x.org'`).Scan(&n)
	if n != 2 {
		t.Fatalf("bob's entries left: %d, want 2", n)
	}
	for _, cond := range []string{ownSignIn, ownSharing} {
		e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE actor='eve@x.org' AND ` + cond).Scan(&n)
		if n != auditPerActor {
			t.Fatalf("one account kept %d, want %d", n, auditPerActor)
		}
	}
}
