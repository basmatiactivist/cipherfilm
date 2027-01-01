package main

import (
	"bytes"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http/httptest"
	"strings"
	"testing"
)

// serverError answers the same 500 as before and logs where and why, without e-mail addresses or tokens.
func TestServerErrorLogsSafely(t *testing.T) {
	var buf bytes.Buffer
	old := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(old)
	w := httptest.NewRecorder()
	secret := strings.Repeat("Ab3_", 11) // 44 base64 characters, a key's length
	serverError(w, errors.New("UNIQUE constraint failed for someone@example.org with "+secret+" and an id 0123456789abcdef0123456789abcdef"))
	if w.Code != 500 || strings.TrimSpace(w.Body.String()) != `{"error":"server error"}` {
		t.Fatalf("answer %d %q", w.Code, w.Body.String())
	}
	got := buf.String()
	if strings.Contains(got, "someone") || strings.Contains(got, "example.org") || strings.Contains(got, secret) || strings.Contains(got, "0123456789abcdef") {
		t.Fatalf("the log holds a secret: %q", got)
	}
	if !strings.Contains(got, "logsafe_test.go:") || !strings.Contains(got, "UNIQUE constraint failed") {
		t.Fatalf("the log doesn't say where and why: %q", got)
	}
	buf.Reset()
	serverError(httptest.NewRecorder(), nil)
	if !strings.Contains(buf.String(), "(no error value)") {
		t.Fatalf("nil error: %q", buf.String())
	}
	if s := logSafe(errors.New(strings.Repeat("x ", 400))); len(s) > 310 {
		t.Fatalf("not capped: %d bytes", len(s))
	}
}

// scanned: a row read is true, no row is false and quiet, any other error is false and logged safely.
func TestScannedLogsOnlyRealErrors(t *testing.T) {
	var buf bytes.Buffer
	old := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(old)
	if !scanned(nil) || scanned(sql.ErrNoRows) || scanned(fmt.Errorf("wrapped: %w", sql.ErrNoRows)) {
		t.Fatal("nil or no row")
	}
	if buf.Len() != 0 {
		t.Fatalf("no row was logged: %q", buf.String())
	}
	if scanned(errors.New("disk I/O error for a@x.org")) {
		t.Fatal("an error read as a row")
	}
	if got := buf.String(); !strings.Contains(got, "logsafe_test.go:") || !strings.Contains(got, "disk I/O error") || strings.Contains(got, "a@x.org") {
		t.Fatalf("log: %q", got)
	}
}
