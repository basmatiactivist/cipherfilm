package main

import (
	"crypto/ed25519"
	"crypto/mldsa"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"regexp"

	"cipherfilm-tools/internal/cfcrypto"

	"github.com/dchest/blake2b"
)

// The account's hybrid signature, Ed25519 + ML-DSA-44 (docs/SHARING.md section 2.2). Go only verifies; signing
// happens on the devices, which derive the key from the master key.
//
//	sig_pubkey = 0x01 || edPk(32) || mlPk(1312)
//	M          = label || 0x00 || payload
//	sig        = 0x01 || Ed25519(M)(64) || ML-DSA-44(M, context "cipherfilm")(2420)
//
// A signature counts only when both halves verify against one sig_pubkey.
const (
	sigVersion   = 1
	sigEdPKLen   = ed25519.PublicKeySize       // 32
	sigMLPKLen   = mldsa.MLDSA44PublicKeySize  // 1312
	sigEdLen     = ed25519.SignatureSize       // 64
	sigMLLen     = mldsa.MLDSA44SignatureSize  // 2420
	sigPubkeyLen = 1 + sigEdPKLen + sigMLPKLen // 1345
	sigLen       = 1 + sigEdLen + sigMLLen     // 2485
	sigContext   = "cipherfilm"                // ML-DSA's own context string
	sigLabelID   = "cipherfilm/identity/v1"
	sigLabelRost = "cipherfilm/roster/v1"
)

var sigLabelRe = regexp.MustCompile(`^[\x21-\x7e]+$`)

// verifySig reports whether sig is a valid hybrid signature of (label, payload) by sigPubkey.
func verifySig(sigPubkey []byte, label string, payload, sig []byte) bool {
	if len(sigPubkey) != sigPubkeyLen || sigPubkey[0] != sigVersion || len(sig) != sigLen || sig[0] != sigVersion {
		return false
	}
	if !sigLabelRe.MatchString(label) {
		return false
	}
	m := make([]byte, 0, len(label)+1+len(payload))
	m = append(append(append(m, label...), 0), payload...)
	edOK := ed25519.Verify(ed25519.PublicKey(sigPubkey[1:1+sigEdPKLen]), m, sig[1:1+sigEdLen])
	pk, err := mldsa.NewPublicKey(mldsa.MLDSA44(), sigPubkey[1+sigEdPKLen:])
	if err != nil {
		return false
	}
	mlOK := mldsa.Verify(pk, m, sig[1+sigEdLen:], &mldsa.Options{Context: sigContext}) == nil
	return edOK && mlOK
}

// sigFingerprint is the account's fingerprint: BLAKE2b-256("cipherfilm/fp/v1" || sig_pubkey).
func sigFingerprint(sigPubkey []byte) ([]byte, error) {
	if len(sigPubkey) != sigPubkeyLen {
		return nil, errors.New("bad signing key")
	}
	h := blake2b.New256()
	h.Write([]byte("cipherfilm/fp/v1"))
	h.Write(sigPubkey)
	return h.Sum(nil), nil
}

var serverIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// identityPayload is what an identity statement signs (docs/SHARING.md section 2.3):
// id16(user_id) || u16(len(email)) || email (normalised, UTF-8) || sig_pubkey(1345) || pubkey(32) || kem_pubkey(1216).
func identityPayload(userID, email string, sigPubkey, pubkey, kemPubkey []byte) ([]byte, error) {
	if !serverIDRe.MatchString(userID) {
		return nil, errors.New("bad user id")
	}
	e := cfcrypto.NormEmail(email)
	if len(e) == 0 || len(e) > 0xffff {
		return nil, errors.New("bad e-mail")
	}
	if len(sigPubkey) != sigPubkeyLen || len(pubkey) != 32 || len(kemPubkey) != cfcrypto.XWingPKLen {
		return nil, errors.New("bad public key")
	}
	out, _ := hex.DecodeString(userID) // checked above
	out = binary.BigEndian.AppendUint16(out, uint16(len(e)))
	out = append(out, e...)
	out = append(out, sigPubkey...)
	out = append(out, pubkey...)
	return append(out, kemPubkey...), nil
}
