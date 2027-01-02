package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// testdata/prf.json was written by the app's TypeScript crypto (web/src/crypto/prf.test.ts): a passkey's copy of the
// master key (docs/CRYPTO.md, passkey unlock). Opening it here proves this independent KDF and AEAD agree with it.
func TestPasskeyUnlockVector(t *testing.T) {
	b, err := os.ReadFile("../../decrypt/testdata/prf.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Email, Salt, PRF string
		CredID           string `json:"cred_id"`
		WrapKey          string `json:"wrap_key"`
		MasterKey        string `json:"master_key"`
		Wrapped          string `json:"wrapped_master_prf"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if h := sha256.Sum256([]byte("cipherfilm prf unlock v1")); hex.EncodeToString(h[:]) != v.Salt {
		t.Fatal("salt")
	}
	prf, err := unb64(v.PRF)
	if err != nil {
		t.Fatal(err)
	}
	key := cfcrypto.Derive(prf, "PRFWRAP1", 1)
	if hex.EncodeToString(key) != v.WrapKey {
		t.Fatalf("wrap key %x", key)
	}
	blob, err := unb64(v.Wrapped)
	if err != nil {
		t.Fatal(err)
	}
	owner := cfcrypto.NormEmail(v.Email) + "\x00" + v.CredID
	m, err := cfcrypto.Open(blob, key, "wrap/master/prf", owner)
	if err != nil || hex.EncodeToString(m) != v.MasterKey {
		t.Fatalf("open: %v", err)
	}
	if _, err := cfcrypto.Open(blob, key, "wrap/master/prf", owner+"x"); err == nil {
		t.Fatal("opened for another passkey")
	}
	if _, err := cfcrypto.Open(blob, key, "wrap/master/pw", owner); err == nil {
		t.Fatal("opened in another slot")
	}
}
