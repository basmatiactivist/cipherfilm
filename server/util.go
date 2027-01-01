package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/mail"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode"
)

var b64 = base64.RawURLEncoding

func randBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

func randToken() string { return b64.EncodeToString(randBytes(32)) }
func randID() string    { return hex.EncodeToString(randBytes(16)) }

func sha256hex(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func hmacSum(key []byte, msg string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(msg))
	return m.Sum(nil)
}

func ctEqual(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

func normEmail(e string) (string, bool) {
	e = strings.ToLower(strings.TrimSpace(e))
	if len(e) > 254 || len(e) < 3 {
		return "", false
	}
	// no control characters: net/mail lets C1 controls (U+0080..U+009F) through, and an address is printed raw by the
	// server commands in an operator's terminal (cipherfilm list-users), where they could rewrite what it shows
	for _, c := range e {
		if !unicode.IsPrint(c) {
			return "", false
		}
	}
	a, err := mail.ParseAddress(e)
	if err != nil || a.Address != e {
		return "", false
	}
	return e, true
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

// noContent answers 204: done, nothing to say.
func noContent(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// serverError answers 500 "server error" and logs once where it happened and why. The reason is logged with e-mail
// addresses and every long token (keys, hashes, ids, base64) cut out, so the log holds no secret and names no one.
func serverError(w http.ResponseWriter, err error) {
	where := "?"
	if _, file, line, ok := runtime.Caller(1); ok {
		where = filepath.Base(file) + ":" + strconv.Itoa(line)
	}
	log.Printf("server error at %s: %s", where, logSafe(err))
	fail(w, http.StatusInternalServerError, "server error")
}

// scanned reports whether a QueryRow's Scan read a row, for the reads whose caller keeps its defaults without one.
// No row (sql.ErrNoRows) is simply false; any other error is false too and is logged, with where it happened, so a
// failing database doesn't go unnoticed behind a default.
func scanned(err error) bool {
	if err == nil {
		return true
	}
	if !errors.Is(err, sql.ErrNoRows) {
		where := "?"
		if _, file, line, ok := runtime.Caller(1); ok {
			where = filepath.Base(file) + ":" + strconv.Itoa(line)
		}
		log.Printf("database read failed at %s, default kept: %s", where, logSafe(err))
	}
	return false
}

var (
	logEmailRe = regexp.MustCompile(`[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+`)
	logTokenRe = regexp.MustCompile(`[A-Za-z0-9+/_=-]{20,}`)
)

// logSafe is an error's text fit for the log: e-mail addresses and long tokens replaced, at most 300 bytes.
func logSafe(err error) string {
	if err == nil {
		return "(no error value)"
	}
	s := logEmailRe.ReplaceAllString(err.Error(), "<e-mail>")
	s = logTokenRe.ReplaceAllString(s, "<…>")
	if len(s) > 300 {
		s = s[:300] + "…"
	}
	return strings.ToValidUTF8(s, "?")
}

// readJSON enforces a small body cap and rejects unknown fields.
// A body that trickles in slower than jsonReadTime is cut off, so slow clients cannot hold handlers open.
func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	return readJSONIn(w, r, v, 64<<10, jsonReadTime)
}

// readJSONMax is readJSON with a larger body cap (and twice the time), for the requests that carry many rows, a
// roster or a sealed blob.
func readJSONMax(w http.ResponseWriter, r *http.Request, v any, max int64) bool {
	return readJSONIn(w, r, v, max, 2*jsonReadTime)
}

// readJSONIn decodes a body of at most max bytes, read within d, into v, with no unknown fields; false after
// answering 400.
func readJSONIn(w http.ResponseWriter, r *http.Request, v any, max int64, d time.Duration) bool {
	bodyDeadline(w, d)
	r.Body = http.MaxBytesReader(w, r.Body, max)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		fail(w, http.StatusBadRequest, "invalid request")
		return false
	}
	return true
}

var (
	jsonReadTime   = 30 * time.Second
	uploadReadTime = 15 * time.Minute // one encrypted part (about 4.2 MB) on a slow mobile connection
)

// bodyDeadline limits how long reading this request's body may take. The server sets no overall read timeout
// because uploads need far longer than everything else.
func bodyDeadline(w http.ResponseWriter, d time.Duration) {
	http.NewResponseController(w).SetReadDeadline(time.Now().Add(d)) // unsupported (tests): no limit
}

// rowsAffected is safe to call when the statement failed: res may be nil then, and a nil Result must not be dereferenced.
func rowsAffected(res sql.Result, err error) int64 {
	if err != nil || res == nil {
		return 0
	}
	n, _ := res.RowsAffected()
	return n
}
