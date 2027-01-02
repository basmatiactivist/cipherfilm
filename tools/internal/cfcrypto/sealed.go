package cfcrypto

import (
	"crypto/subtle"
	"encoding/hex"
	"errors"

	"golang.org/x/crypto/curve25519"
	naclbox "golang.org/x/crypto/nacl/box"
)

// Item keys made by the phone's background backup are sealed to the account's public key instead of wrapped under
// the master key (web/src/crypto/item.ts): version(2) || crypto_box_seal(item key || item id as 16 bytes).
const SealedItemKeyLen = 1 + 48 + 48

// IsSealed reports whether an item key is sealed to one of the account's public keys (version 2 or 3) rather than
// wrapped under the master key.
func IsSealed(wrapped []byte) bool { return len(wrapped) > 0 && (wrapped[0] == 2 || wrapped[0] == 3) }

// KeyRing opens every kind of item key (versions 1, 2 and 3). The X25519 key pair (version 2) comes from
// wrapped_privkey, opened with the master key; the public half is computed from the private one. The X-Wing key pair
// (version 3) is derived from the master key.
type KeyRing struct {
	master, pk, sk []byte
}

func NewKeyRing(master []byte, wrappedPrivkey, email string) *KeyRing {
	k := &KeyRing{master: master}
	if blob, err := B64.DecodeString(wrappedPrivkey); err == nil && wrappedPrivkey != "" {
		if sk, err := Open(blob, master, "wrap/privkey", NormEmail(email)); err == nil && len(sk) == 32 {
			if pk, err := curve25519.X25519(sk, curve25519.Basepoint); err == nil {
				k.pk, k.sk = pk, sk
			}
		}
	}
	return k
}

func (k *KeyRing) ItemKey(wrapped []byte, itemID string) ([]byte, error) {
	if len(wrapped) > 0 && wrapped[0] == 3 { // sealed to the X-Wing key pair, derived from the master key (xwing.go)
		return OpenSealedV3ItemKey(wrapped, k.master, itemID)
	}
	if len(wrapped) > 0 && wrapped[0] == 2 {
		if k.sk == nil {
			return nil, errors.New("the account key pair could not be opened")
		}
		return OpenSealedItemKey(wrapped, k.pk, k.sk, itemID)
	}
	return UnwrapItemKey(wrapped, k.master, itemID)
}

func OpenSealedItemKey(blob, pk, sk []byte, itemID string) ([]byte, error) {
	id, err := hex.DecodeString(itemID)
	if len(blob) != SealedItemKeyLen || blob[0] != 2 || err != nil || len(id) != 16 {
		return nil, errors.New("unrecognised blob")
	}
	var pub, priv [32]byte
	copy(pub[:], pk)
	copy(priv[:], sk)
	pt, ok := naclbox.OpenAnonymous(nil, blob[1:], &pub, &priv)
	if !ok || len(pt) != 48 || subtle.ConstantTimeCompare(pt[32:], id) != 1 {
		return nil, errors.New("authentication failed")
	}
	return pt[:32], nil
}
