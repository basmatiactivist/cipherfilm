package main

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// testdata/rotate.json: a password change with a new recovery key, made by the app's own TypeScript crypto
// (web/src/crypto/rotate.test.ts). A backup made after the change holds the new wraps: the new password and the new
// recovery words open it, to the same master key as before; the old recovery words open only the old wrap (a backup
// made before the change).
type rotation struct {
	Email                    string             `json:"email"`
	MasterKey                string             `json:"master_key"`
	OldRecoveryWords         string             `json:"old_recovery_words"`
	OldWrappedMasterRecovery string             `json:"old_wrapped_master_recovery"`
	NewPassword              string             `json:"new_password"`
	NewKDF                   cfcrypto.KDFParams `json:"new_kdf"`
	NewWrappedMasterPW       string             `json:"new_wrapped_master_pw"`
	NewRecoveryWords         string             `json:"new_recovery_words"`
	NewWrappedMasterRecovery string             `json:"new_wrapped_master_recovery"`
}

func TestRecoveryKeyAfterAPasswordChange(t *testing.T) {
	raw, err := os.ReadFile("../../decrypt/testdata/rotate.json")
	if err != nil {
		t.Fatal(err)
	}
	var v rotation
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	want := mustB64(v.MasterKey)
	owner := cfcrypto.NormEmail(v.Email)
	viaWords := func(words, wrapped string) ([]byte, error) {
		rk, err := wordsToKey(words)
		if err != nil {
			t.Fatalf("words: %v", err)
		}
		return cfcrypto.Open(mustB64(wrapped), recoveryWrapKey(rk), "wrap/master/recovery", owner)
	}
	kek, err := passwordKEK(v.NewPassword, v.NewKDF)
	if err != nil {
		t.Fatal(err)
	}
	if m, err := cfcrypto.Open(mustB64(v.NewWrappedMasterPW), kek, "wrap/master/pw", owner); err != nil || !bytes.Equal(m, want) {
		t.Fatalf("new password: %v", err)
	}
	if m, err := viaWords(v.NewRecoveryWords, v.NewWrappedMasterRecovery); err != nil || !bytes.Equal(m, want) {
		t.Fatalf("new recovery key: %v", err)
	}
	if m, err := viaWords(v.OldRecoveryWords, v.OldWrappedMasterRecovery); err != nil || !bytes.Equal(m, want) {
		t.Fatalf("old recovery key on the old wrap: %v", err)
	}
	if _, err := viaWords(v.OldRecoveryWords, v.NewWrappedMasterRecovery); err == nil {
		t.Fatal("the old recovery key opens the new wrap")
	}
}
