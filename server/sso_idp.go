package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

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
