package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"cipherfilm-tools/internal/cfcrypto"
)

// errQuota stops the whole run: nothing more fits.
var errQuota = errors.New("your storage on the server is full (the server refused more data). Free up space or ask the admin for a larger limit, then run this again")

// errSignIn stops the whole run: the session ended and could not be renewed.
var errSignIn = errors.New("the session ended and signing in again failed")

type httpError struct {
	Status int
	Msg    string
	Code   string // the server's machine-readable "code", e.g. two_factor_required
	body   []byte // the whole answer (bounded), for the two-step sign-in
}

// permanentError is not retried: the server answered, but with something this tool refuses.
type permanentError struct{ error }

func (e permanentError) Unwrap() error { return e.error }

// capped receives a binary answer of at most max bytes; a longer one is refused without being read further.
type capped struct {
	max int64
	b   []byte
}

// deviceName is what the server's device list shows for this tool's sessions.
const deviceName = "cipherfilm CLI"

func (e *httpError) Error() string {
	if e.Msg != "" {
		return fmt.Sprintf("server: %s (HTTP %d)", e.Msg, e.Status)
	}
	return fmt.Sprintf("server answered HTTP %d", e.Status)
}

type client struct {
	base  *url.URL
	http  *http.Client
	email string

	// sign-in: the login proof derived from the password stays in memory, so an expired session can be renewed
	// without asking again (the password itself is dropped once it has been stretched)
	authProof      string
	wrappedPrivkey string // to open item keys sealed by the phone's background backup (duplicate check)
	userID         string
	// askCode asks for the second step of a two-step sign-in (kind "totp" or "recovery"); nil: there is nobody to ask
	askCode func(kind string) (string, error)
	mu      sync.Mutex
	csrf    string
	gen     int64 // bumped on every sign-in

	sent atomic.Int64 // bytes of request bodies written, for the progress line
	// tests shorten the waits
	backoff func(attempt int) time.Duration
}

func newClient(server, email, caFile string, conns int) (*client, error) {
	u, err := url.Parse(strings.TrimRight(server, "/"))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("--server must be an address like https://photos.example.com")
	}
	if u.Scheme != "https" {
		return nil, fmt.Errorf("--server must start with https:// (the server only keeps sessions over HTTPS)")
	}
	// TLS 1.3 only: every post-quantum key exchange needs it, and with Go's default curve preferences the tool offers
	// X25519MLKEM768 first (docs/TOOLS.md). A server or proxy that can't do TLS 1.3 is refused rather than spoken to
	// with a key exchange a future quantum computer could break on a recorded session.
	tc := &tls.Config{MinVersion: tls.VersionTLS13}
	if caFile != "" {
		pem, err := os.ReadFile(caFile)
		if err != nil {
			return nil, err
		}
		pool, err := x509.SystemCertPool()
		if err != nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("%s holds no PEM certificate", caFile)
		}
		tc.RootCAs = pool
	}
	jar, _ := cookiejar.New(nil)
	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		TLSClientConfig:       tc,
		TLSHandshakeTimeout:   30 * time.Second,
		ResponseHeaderTimeout: 3 * time.Minute, // the server writes and syncs a part before it answers
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConns:          conns + 4,
		MaxIdleConnsPerHost:   conns + 4,
		// HTTP/1.1 on purpose: each part gets its own TCP connection with its own congestion window, which keeps a
		// long, high-latency line fuller than many streams sharing one HTTP/2 connection
		TLSNextProto:      map[string]func(string, *tls.Conn) http.RoundTripper{},
		ForceAttemptHTTP2: false,
		WriteBufferSize:   256 << 10,
	}
	// redirects are not followed: a request body (the login proof among them) goes to --server and nowhere else
	noRedirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &client{base: u, http: &http.Client{Transport: tr, Jar: jar, CheckRedirect: noRedirect}, email: email, backoff: defaultBackoff}, nil
}

func defaultBackoff(attempt int) time.Duration {
	d := time.Second << min(attempt, 6) // 1 s, 2 s, 4 s … up to about a minute
	return min(d, 60*time.Second)
}

const maxAttempts = 12 // with the backoff above: keeps trying for about eight minutes

// countingReader counts body bytes as the transport sends them.
type countingReader struct {
	r *bytes.Reader
	c *client
	n int64
}

func (cr *countingReader) Read(p []byte) (int, error) {
	n, err := cr.r.Read(p)
	cr.n += int64(n)
	cr.c.sent.Add(int64(n))
	return n, err
}

// do sends one request, retrying network errors, 5xx, 408 and 429 with backoff, and signing in again on a 401.
// body is JSON-encoded unless it is []byte (sent as application/octet-stream). out, if not nil, receives the JSON answer.
func (c *client) do(ctx context.Context, method, path string, body any, out any) error {
	var raw []byte
	ctype := ""
	switch b := body.(type) {
	case nil:
	case []byte:
		raw, ctype = b, "application/octet-stream"
	default:
		j, err := json.Marshal(b)
		if err != nil {
			return err
		}
		raw, ctype = j, "application/json"
	}
	signedInAgain := false
	var last error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(c.backoff(attempt - 1)):
			}
		}
		c.mu.Lock()
		csrf, gen := c.csrf, c.gen
		c.mu.Unlock()
		status, he, err := c.once(ctx, method, path, raw, ctype, csrf, out)
		var perm permanentError
		switch {
		case ctx.Err() != nil:
			return ctx.Err()
		case errors.As(err, &perm):
			return err
		case err != nil:
			last = err // network: try again
			continue
		case status < 300:
			return nil
		case status == 401 && !signedInAgain && !strings.HasPrefix(path, "/api/auth/"):
			signedInAgain = true
			if err := c.relogin(ctx, gen); err != nil {
				return err
			}
			attempt-- // a fresh session is not a failed attempt
			continue
		case status == 413:
			return errQuota
		case status >= 500 || status == 408 || (status == 429 && !strings.HasPrefix(path, "/api/auth/")):
			last = he
			continue
		default:
			return he
		}
	}
	return last
}

func (c *client) once(ctx context.Context, method, path string, raw []byte, ctype, csrf string, out any) (int, *httpError, error) {
	// one part may take a while on a slow line, but a connection that stopped moving must not hang the run
	ctx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()
	var rd io.Reader
	var cr *countingReader
	if raw != nil {
		cr = &countingReader{r: bytes.NewReader(raw), c: c}
		rd = cr
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base.String()+path, rd)
	if err != nil {
		return 0, nil, err
	}
	if raw != nil {
		req.ContentLength = int64(len(raw))
		req.Header.Set("Content-Type", ctype)
		req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(raw)), nil }
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "cipherfilm/"+version)
	req.Header.Set("X-CF-Device", deviceName)
	if csrf != "" && method != http.MethodGet {
		req.Header.Set("X-CSRF-Token", csrf)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		if cr != nil {
			c.sent.Add(-cr.n) // it will be sent again
		}
		return 0, nil, err
	}
	defer resp.Body.Close()
	limit := int64(64 << 20)
	cp, isCapped := out.(*capped)
	if isCapped && resp.StatusCode < 300 {
		limit = cp.max
		if resp.ContentLength > limit {
			return 0, nil, permanentError{fmt.Errorf("the server sent %d bytes where at most %d belong", resp.ContentLength, limit)}
		}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		if cr != nil {
			c.sent.Add(-cr.n)
		}
		return 0, nil, err
	}
	if int64(len(data)) > limit {
		return 0, nil, permanentError{errors.New("the server sent a larger answer than expected")}
	}
	if resp.StatusCode >= 300 {
		if cr != nil {
			c.sent.Add(-cr.n)
		}
		var e struct {
			Error string `json:"error"`
			Code  string `json:"code"`
		}
		json.Unmarshal(data, &e)
		return resp.StatusCode, &httpError{Status: resp.StatusCode, Msg: clean(e.Error), Code: e.Code, body: data[:min(len(data), 64<<10)]}, nil
	}
	switch o := out.(type) {
	case nil:
	case *capped:
		o.b = data
	case *[]byte:
		*o = data
	default:
		if err := json.Unmarshal(data, out); err != nil {
			return 0, nil, permanentError{fmt.Errorf("unexpected answer from the server: %v", err)}
		}
	}
	return resp.StatusCode, nil, nil
}

type sessionBundle struct {
	User struct {
		ID    string `json:"id"`
		Email string `json:"email"`
	} `json:"user"`
	CSRF            string `json:"csrf"`
	WrappedMasterPW string `json:"wrapped_master_pw"`
	WrappedPrivkey  string `json:"wrapped_privkey"`
}

// login stretches the password with the account's parameters, signs in and unlocks the master key.
func (c *client) login(ctx context.Context, password string) (master []byte, userID string, err error) {
	var kdf cfcrypto.KDFParams
	if err := c.do(ctx, "GET", "/api/auth/params?email="+url.QueryEscape(cfcrypto.NormEmail(c.email)), nil, &kdf); err != nil {
		return nil, "", err
	}
	authKey, kek, err := deriveFromPassword(password, kdf)
	if err != nil {
		return nil, "", err
	}
	c.authProof = cfcrypto.B64.EncodeToString(authKey)
	clear(authKey)
	var s sessionBundle
	if err := c.signIn(ctx, &s); err != nil {
		return nil, "", err
	}
	wrapped, err := cfcrypto.B64.DecodeString(s.WrappedMasterPW)
	if err != nil {
		return nil, "", errors.New("the server sent a bad key")
	}
	master, err = unlockMasterKey(c.email, kek, wrapped)
	clear(kek)
	if err != nil {
		return nil, "", errors.New("could not unlock your library with this password")
	}
	c.wrappedPrivkey = s.WrappedPrivkey
	c.userID = s.User.ID
	return master, s.User.ID, nil
}

func (c *client) signIn(ctx context.Context, s *sessionBundle) error {
	err := c.do(ctx, "POST", "/api/auth/login", map[string]string{"email": cfcrypto.NormEmail(c.email), "auth": c.authProof}, s)
	var he *httpError
	if errors.As(err, &he) && he.Status == 401 && he.Code == "two_factor_required" {
		err = c.secondStep(ctx, he.body, s)
	} else if errors.As(err, &he) && he.Status == 401 {
		return errors.New("wrong e-mail or password")
	}
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.csrf = s.CSRF
	c.gen++
	c.mu.Unlock()
	return nil
}

// errPasskeyOnly: the account's only second step is a passkey, which a command line can't answer.
var errPasskeyOnly = errors.New("this account's two-step sign-in uses a passkey, which the command line can't use. " +
	"Add an authenticator app in the web app (Settings › Two-step sign-in), or run this again in a terminal and type one of your recovery codes")

// secondStep finishes a two-step sign-in (docs/CRYPTO.md §5) with a code from an authenticator app or a recovery code.
// Passkeys need a browser or the phone's own dialog: an account that has only those can still use a recovery code.
func (c *client) secondStep(ctx context.Context, pendingAnswer []byte, s *sessionBundle) error {
	var p struct {
		Pending string `json:"pending"`
		TOTP    bool   `json:"totp"`
		Passkey bool   `json:"passkey"`
	}
	if json.Unmarshal(pendingAnswer, &p) != nil || p.Pending == "" || len(p.Pending) > 200 {
		return errors.New("the server asked for a second sign-in step but sent no usable token")
	}
	kind := "totp"
	if !p.TOTP {
		kind = "recovery"
	}
	if c.askCode == nil {
		if kind == "recovery" {
			return errPasskeyOnly
		}
		return errors.New("this account uses two-step sign-in, and there is no terminal to ask for the code")
	}
	for try := 0; try < 3; try++ {
		code, err := c.askCode(kind)
		if err != nil {
			return err
		}
		code = strings.TrimSpace(code)
		if code == "" {
			if kind == "recovery" {
				return errPasskeyOnly
			}
			return errors.New("no code given")
		}
		err = c.do(ctx, "POST", "/api/auth/login/2fa", map[string]string{"pending": p.Pending, "code": code}, s)
		var he *httpError
		switch {
		case err == nil:
			return nil
		case errors.As(err, &he) && he.Code == "wrong_code":
			fmt.Fprintln(os.Stderr, "That code isn't right.")
			continue
		case errors.As(err, &he) && he.Code == "two_factor_expired":
			return errors.New("the sign-in expired (codes must be typed within 5 minutes); run this again")
		default:
			return err
		}
	}
	return errors.New("three wrong codes; run this again")
}

// logout ends this tool's session on the server (it no longer shows in the device list). It has its own short
// deadline, so it also runs after Ctrl-C.
func (c *client) logout() error {
	c.mu.Lock()
	csrf := c.csrf
	c.mu.Unlock()
	if csrf == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	status, he, err := c.once(ctx, "POST", "/api/auth/logout", nil, "", csrf, nil)
	if err != nil {
		return err
	}
	if status >= 300 && status != 401 { // 401: already gone
		return he
	}
	c.mu.Lock()
	c.csrf = ""
	c.mu.Unlock()
	return nil
}

var reloginMu sync.Mutex

// relogin renews the session once, however many requests noticed it had expired at the same time.
func (c *client) relogin(ctx context.Context, sawGen int64) error {
	reloginMu.Lock()
	defer reloginMu.Unlock()
	c.mu.Lock()
	cur := c.gen
	c.mu.Unlock()
	if cur != sawGen {
		return nil // someone else already signed in again
	}
	var s sessionBundle
	if err := c.signIn(ctx, &s); err != nil {
		return fmt.Errorf("%w: %v", errSignIn, err)
	}
	return nil
}
