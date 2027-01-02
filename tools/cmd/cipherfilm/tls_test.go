package main

import (
	"crypto/tls"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The tool speaks TLS 1.3 only, with Go's default key exchanges: against a current server the hybrid post-quantum
// X25519MLKEM768 is chosen, and a server that offers only TLS 1.2 is refused.
func TestTLSIsPostQuantumAndTLS13Only(t *testing.T) {
	got := make(chan *tls.ConnectionState, 1)
	start := func(maxVersion uint16) (*httptest.Server, string) {
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case got <- r.TLS:
			default:
			}
			w.Write([]byte("{}"))
		}))
		srv.TLS = &tls.Config{MaxVersion: maxVersion}
		srv.StartTLS()
		t.Cleanup(srv.Close)
		ca := filepath.Join(t.TempDir(), "ca.pem")
		if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o600); err != nil {
			t.Fatal(err)
		}
		return srv, ca
	}

	srv, ca := start(0)
	c, err := newClient(srv.URL, "a@example.org", ca, 1)
	if err != nil {
		t.Fatal(err)
	}
	tc := c.http.Transport.(*http.Transport).TLSClientConfig
	if tc.MinVersion != tls.VersionTLS13 || tc.CurvePreferences != nil {
		t.Fatalf("TLS config: min %x, curves %v", tc.MinVersion, tc.CurvePreferences)
	}
	resp, err := c.http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	st := <-got
	if st.Version != tls.VersionTLS13 || st.CurveID != tls.X25519MLKEM768 {
		t.Fatalf("negotiated version %x, key exchange %v", st.Version, st.CurveID)
	}

	old, ca12 := start(tls.VersionTLS12)
	c12, err := newClient(old.URL, "a@example.org", ca12, 1)
	if err != nil {
		t.Fatal(err)
	}
	if resp, err := c12.http.Get(old.URL); err == nil {
		resp.Body.Close()
		t.Fatal("a TLS 1.2 server was accepted")
	}
}
