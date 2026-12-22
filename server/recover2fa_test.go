package main

import (
	"testing"
	"time"
)

func (e *env) recoverStart(c *client, b map[string]any) map[string]any {
	e.t.Helper()
	code, out := c.do("POST", "/api/auth/recover/start", map[string]string{"email": "admin@x.org", "recovery_auth": b["recovery_verifier"].(string)}, false)
	if code != 200 {
		e.t.Fatalf("recover start: %d %v", code, out)
	}
	return out
}

func recoverFinishReqOf(ticket any, nb map[string]any, extra ...any) map[string]any {
	return with(map[string]any{"ticket": ticket, "new_auth": nb["auth"], "new_kdf": nb["kdf"], "new_wrapped_master_pw": nb["wrapped_master_pw"],
		"new_wrapped_master_recovery": nb["wrapped_master_recovery"], "new_recovery_verifier": nb["recovery_verifier"]}, extra...)
}

func recoveredEntries(e *env) int {
	var n int
	e.app.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='recovered the account' AND ` + selfService).Scan(&n)
	return n
}

// With two-step sign-in on, the recovery key alone doesn't replace the password and the recovery key: recover/start
// says a second step is needed, recover/finish refuses without one (the ticket stays open), counts wrong ones (five end
// the ticket) and goes through with a right code. A recovery is in the activity log, with the own entries.
func TestRecoveryNeedsTheSecondStep(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	secret, _ := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	c := e.client()
	st := e.recoverStart(c, ab)
	if st["two_factor"] != true || st["totp"] != true || st["passkey"] != false {
		t.Fatalf("start: %v", st)
	}
	nb := bundle()
	before := mustUser(t, e)
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], nb), false); code != 403 || out["code"] != stepUpRequired || out["totp"] != true {
		t.Fatalf("without a second step: %d %v", code, out)
	}
	if u := mustUser(t, e); u.AuthHash != before.AuthHash || u.RecoveryHash != before.RecoveryHash || recoveredEntries(e) != 0 {
		t.Fatal("changed without a second step")
	}
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], nb, "code", "000000"), false); code != 403 || out["code"] != "wrong_code" {
		t.Fatalf("wrong code: %d %v", code, out)
	}
	// the right code, on the same ticket
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], nb, "code", codeAt(t, secret, clk.at)), false); code != 200 {
		t.Fatalf("right code: %d %v", code, out)
	}
	if !verifySecret(mustUser(t, e).AuthHash, nb["auth"].(string)) {
		t.Fatal("not recovered")
	}
	if recoveredEntries(e) != 1 {
		t.Fatal("no activity-log entry for the recovery")
	}

	// pendingTries wrong ones end the ticket, and the codes are counted per account
	st = e.recoverStart(c, nb)
	for i := 0; i < pendingTries; i++ {
		if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle(), "code", "000000"), false); code != 403 || out["code"] != "wrong_code" {
			t.Fatalf("wrong code %d: %d %v", i, code, out)
		}
	}
	clk.tick(30 * time.Second)
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle(), "code", codeAt(t, secret, clk.at)), false); code != 403 || out["code"] != "recovery_expired" {
		t.Fatalf("after %d wrong codes: %d %v", pendingTries, code, out)
	}
	st = e.recoverStart(c, nb)
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle(), "code", codeAt(t, secret, clk.at)), false); code != 429 {
		t.Fatalf("over the account's limit: %d %v", code, out)
	}
	// they are apart from the sign-in's: someone with only the password can't keep the person from recovering
	u := mustUser(t, e)
	if !e.app.totpAcct.allowed("2fa|" + u.ID) {
		t.Fatal("the recovery's codes counted in the sign-in's buckets")
	}
}

// A passkey of two-step sign-in answers the ticket's own challenge; a recovery code works too.
func TestRecoveryTakesAPasskeyOrARecoveryCode(t *testing.T) {
	e := newEnv(t)
	e.pinClock()
	_, ab, k, codes := e.adminWithPasskey()
	c := e.hostClient()
	st := e.recoverStart(c, ab)
	if st["two_factor"] != true || st["totp"] != false || st["passkey"] != true {
		t.Fatalf("start: %v", st)
	}
	if code, out := c.do("POST", "/api/auth/recover/passkey", map[string]any{"ticket": "nope"}, false); code != 403 || out["code"] != "recovery_expired" {
		t.Fatalf("unknown ticket: %d %v", code, out)
	}
	code, ch := c.do("POST", "/api/auth/recover/passkey", map[string]any{"ticket": st["ticket"]}, false)
	if code != 200 {
		t.Fatalf("challenge: %d %v", code, ch)
	}
	answer := k.get(ch["options"].(map[string]any))
	// a challenge is answered once: a code check in between uses it up
	if code, _ := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle(), "code", "000000"), false); code != 403 {
		t.Fatalf("wrong code: %d", code)
	}
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle(), "passkey", answer), false); code != 403 || out["code"] != "wrong_passkey" {
		t.Fatalf("a used-up challenge: %d %v", code, out)
	}
	_, ch = c.do("POST", "/api/auth/recover/passkey", map[string]any{"ticket": st["ticket"]}, false)
	nb := bundle()
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], nb, "passkey", k.get(ch["options"].(map[string]any))), false); code != 200 {
		t.Fatalf("passkey: %d %v", code, out)
	}
	st = e.recoverStart(c, nb)
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle(), "code", codes[0]), false); code != 200 {
		t.Fatalf("recovery code: %d %v", code, out)
	}
	if recoveredEntries(e) != 2 {
		t.Fatalf("%d activity-log entries", recoveredEntries(e))
	}
}

// Without two-step sign-in the recovery key is enough, as before; it is logged all the same.
func TestRecoveryWithoutTwoStepIsLogged(t *testing.T) {
	e := newEnv(t)
	_, ab := e.setupAdmin("admin@x.org")
	c := e.client()
	st := e.recoverStart(c, ab)
	if st["two_factor"] != false {
		t.Fatalf("start: %v", st)
	}
	if code, out := c.do("POST", "/api/auth/recover/finish", recoverFinishReqOf(st["ticket"], bundle()), false); code != 200 {
		t.Fatalf("finish: %d %v", code, out)
	}
	if recoveredEntries(e) != 1 {
		t.Fatal("no activity-log entry for the recovery")
	}
}

func mustUser(t *testing.T, e *env) *user {
	t.Helper()
	u, err := e.app.userByEmail("admin@x.org")
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// A server error while the change is stored costs neither the ticket nor the second step given for it: the same
// request goes through when it is sent again.
func TestRecoveryServerErrorKeepsTheTicket(t *testing.T) {
	e := newEnv(t)
	clk := e.pinClock()
	admin, ab := e.setupAdmin("admin@x.org")
	_, codes := e.enable2FA(admin, ab)
	clk.tick(30 * time.Second)
	c := e.client()
	st := e.recoverStart(c, ab)
	nb := bundle()
	fin := recoverFinishReqOf(st["ticket"], nb, "code", codes[0])
	if _, err := e.app.db.Exec(`CREATE TRIGGER broken BEFORE UPDATE OF recovery_hash ON users BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`); err != nil {
		t.Fatal(err)
	}
	if code, out := c.do("POST", "/api/auth/recover/finish", fin, false); code != 500 {
		t.Fatalf("with the database failing: %d %v", code, out)
	}
	e.app.db.Exec(`DROP TRIGGER broken`)
	if e.app.recoveryCodesLeft(mustUser(t, e).ID) != recoveryN-1 {
		t.Fatal("the recovery code wasn't used")
	}
	// the code is used up, but the ticket remembers it was right
	if code, out := c.do("POST", "/api/auth/recover/finish", fin, false); code != 200 {
		t.Fatalf("sent again: %d %v", code, out)
	}
	if !verifySecret(mustUser(t, e).AuthHash, nb["auth"].(string)) {
		t.Fatal("not recovered")
	}
	if code, _ := c.do("POST", "/api/auth/recover/finish", fin, false); code != 403 {
		t.Fatalf("the ticket was used twice: %d", code)
	}
}
