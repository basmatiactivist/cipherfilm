package main

import (
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/sha3"
	"crypto/subtle"
	"encoding/hex"
	"errors"

	"golang.org/x/crypto/chacha20poly1305"
)

// Sealed blobs, version 3 (docs/CRYPTO.md section 3): sealed to the account's X-Wing key pair (X25519 combined with
// ML-KEM-768, libsodium's crypto_kem_xwing), which every holder of the master key derives from it:
//
//	wrapped = 0x03 || ct(1120) || nonce(24) || XChaCha20-Poly1305(plaintext, ad = label, KDF(ss, "SEALEDV3", 1))
//
// The plaintext of an item key is the same as in version 2: item key(32) || item id(16).
const (
	xwingCTLen    = 1088 + 32 // ML-KEM-768 ciphertext || X25519 ephemeral public key
	xwingPKLen    = 1184 + 32 // ML-KEM-768 encapsulation key || X25519 public key
	sealedV3Head  = 1 + xwingCTLen + 24
	sealedV3KeyLn = sealedV3Head + 48 + 16 // 1209
)

// xwingKey is an X-Wing decapsulation key, expanded from its 32-byte seed.
type xwingKey struct {
	dk  *mlkem.DecapsulationKey768
	xk  *ecdh.PrivateKey
	pkX []byte
}

// kemSeed is the account's X-Wing seed: KDF(master, "KEMSEED1", 1).
func kemSeed(master []byte) []byte { return kdfDerive(master, "KEMSEED1", 1) }

func newXWingKey(seed []byte) (*xwingKey, error) {
	if len(seed) != 32 {
		return nil, errors.New("bad X-Wing seed")
	}
	exp := make([]byte, 96)
	h := sha3.NewSHAKE256()
	h.Write(seed)
	h.Read(exp)
	dk, err := mlkem.NewDecapsulationKey768(exp[:64])
	if err != nil {
		return nil, err
	}
	xk, err := ecdh.X25519().NewPrivateKey(exp[64:96])
	if err != nil {
		return nil, err
	}
	return &xwingKey{dk: dk, xk: xk, pkX: xk.PublicKey().Bytes()}, nil
}

// publicKey is the X-Wing encapsulation key (1216 bytes).
func (k *xwingKey) publicKey() []byte {
	return append(k.dk.EncapsulationKey().Bytes(), k.pkX...)
}

// decapsulate is X-Wing's Decaps: SHA3-256(ssM || ssX || ctX || pkX || XWingLabel).
func (k *xwingKey) decapsulate(ct []byte) ([]byte, error) {
	if len(ct) != xwingCTLen {
		return nil, errors.New("bad X-Wing ciphertext")
	}
	ssM, err := k.dk.Decapsulate(ct[:1088])
	if err != nil {
		return nil, err
	}
	ctX, err := ecdh.X25519().NewPublicKey(ct[1088:])
	if err != nil {
		return nil, err
	}
	ssX, err := k.xk.ECDH(ctX) // fails on an all-zero shared secret
	if err != nil {
		return nil, err
	}
	h := sha3.New256()
	h.Write(ssM)
	h.Write(ssX)
	h.Write(ct[1088:])
	h.Write(k.pkX)
	h.Write([]byte{0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c})
	return h.Sum(nil), nil
}

// openSealedV3 opens a version-3 blob with the given label ("sealed/item" or "sealed/index").
func openSealedV3(blob []byte, k *xwingKey, label string) ([]byte, error) {
	if len(blob) < sealedV3Head+16 || blob[0] != 3 {
		return nil, errors.New("unrecognised blob")
	}
	ss, err := k.decapsulate(blob[1 : 1+xwingCTLen])
	if err != nil {
		return nil, errors.New("authentication failed")
	}
	aead, err := chacha20poly1305.NewX(kdfDerive(ss, "SEALEDV3", 1))
	if err != nil {
		return nil, err
	}
	pt, err := aead.Open(nil, blob[1+xwingCTLen:sealedV3Head], blob[sealedV3Head:], []byte(label))
	if err != nil {
		return nil, errors.New("authentication failed")
	}
	return pt, nil
}

// openSealedV3ItemKey opens a version-3 item key; its plaintext must be the key followed by this item's id.
func openSealedV3ItemKey(blob, master []byte, itemID string) ([]byte, error) {
	id, err := hex.DecodeString(itemID)
	if len(blob) != sealedV3KeyLn || blob[0] != 3 || err != nil || len(id) != 16 || len(master) != 32 {
		return nil, errors.New("unrecognised blob")
	}
	k, err := newXWingKey(kemSeed(master))
	if err != nil {
		return nil, err
	}
	pt, err := openSealedV3(blob, k, "sealed/item")
	if err != nil {
		return nil, err
	}
	if len(pt) != 48 || subtle.ConstantTimeCompare(pt[32:], id) != 1 {
		return nil, errors.New("authentication failed")
	}
	return pt[:32], nil
}
