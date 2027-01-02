package cfcrypto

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
	XWingCTLen     = 1088 + 32 // ML-KEM-768 ciphertext || X25519 ephemeral public key
	XWingPKLen     = 1184 + 32 // ML-KEM-768 encapsulation key || X25519 public key
	SealedV3Head   = 1 + XWingCTLen + 24
	SealedV3KeyLen = SealedV3Head + 48 + 16 // 1209
)

// XWingKey is an X-Wing decapsulation key, expanded from its 32-byte seed.
type XWingKey struct {
	dk  *mlkem.DecapsulationKey768
	xk  *ecdh.PrivateKey
	pkX []byte
}

// KEMSeed is the account's X-Wing seed: KDF(master, "KEMSEED1", 1).
func KEMSeed(master []byte) []byte { return Derive(master, "KEMSEED1", 1) }

func NewXWingKey(seed []byte) (*XWingKey, error) {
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
	return &XWingKey{dk: dk, xk: xk, pkX: xk.PublicKey().Bytes()}, nil
}

// Decapsulate is X-Wing's Decaps: SHA3-256(ssM || ssX || ctX || pkX || XWingLabel).
func (k *XWingKey) Decapsulate(ct []byte) ([]byte, error) {
	if len(ct) != XWingCTLen {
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

// OpenSealedV3 opens a version-3 blob with the given label ("sealed/item" or "sealed/index").
func OpenSealedV3(blob []byte, k *XWingKey, label string) ([]byte, error) {
	if len(blob) < SealedV3Head+16 || blob[0] != 3 {
		return nil, errors.New("unrecognised blob")
	}
	ss, err := k.Decapsulate(blob[1 : 1+XWingCTLen])
	if err != nil {
		return nil, errors.New("authentication failed")
	}
	aead, err := chacha20poly1305.NewX(Derive(ss, "SEALEDV3", 1))
	if err != nil {
		return nil, err
	}
	pt, err := aead.Open(nil, blob[1+XWingCTLen:SealedV3Head], blob[SealedV3Head:], []byte(label))
	if err != nil {
		return nil, errors.New("authentication failed")
	}
	return pt, nil
}

// OpenSealedV3ItemKey opens a version-3 item key; its plaintext must be the key followed by this item's id.
func OpenSealedV3ItemKey(blob, master []byte, itemID string) ([]byte, error) {
	id, err := hex.DecodeString(itemID)
	if len(blob) != SealedV3KeyLen || blob[0] != 3 || err != nil || len(id) != 16 || len(master) != 32 {
		return nil, errors.New("unrecognised blob")
	}
	k, err := NewXWingKey(KEMSeed(master))
	if err != nil {
		return nil, err
	}
	pt, err := OpenSealedV3(blob, k, "sealed/item")
	if err != nil {
		return nil, err
	}
	if len(pt) != 48 || subtle.ConstantTimeCompare(pt[32:], id) != 1 {
		return nil, errors.New("authentication failed")
	}
	return pt[:32], nil
}

// PublicKey is the X-Wing encapsulation key (1216 bytes).
func (k *XWingKey) PublicKey() []byte {
	return append(k.dk.EncapsulationKey().Bytes(), k.pkX...)
}
