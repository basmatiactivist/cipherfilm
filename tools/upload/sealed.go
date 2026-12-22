package main

import (
	"crypto/subtle"
	"encoding/hex"
	"errors"

	"golang.org/x/crypto/curve25519"
	naclbox "golang.org/x/crypto/nacl/box"
)

// Item keys made by the phone's background backup are sealed to the account's public key instead of wrapped under
// the master key (web/src/crypto/item.ts): version(2) || crypto_box_seal(item key || item id as 16 bytes).
const sealedItemKeyLen = 1 + 48 + 48

// isSealed reports whether an item key is sealed to one of the account's public keys (version 2 or 3) rather than
// wrapped under the master key.
func isSealed(wrapped []byte) bool { return len(wrapped) > 0 && (wrapped[0] == 2 || wrapped[0] == 3) }

// keyRing opens every kind of item key (versions 1, 2 and 3). The X25519 key pair (version 2) comes from
// wrapped_privkey, opened with the master key; the public half is computed from the private one. The X-Wing key pair
// (version 3) is derived from the master key.
type keyRing struct {
	master, pk, sk []byte
}

func newKeyRing(master []byte, wrappedPrivkey, email string) *keyRing {
	k := &keyRing{master: master}
	if blob, err := b64.DecodeString(wrappedPrivkey); err == nil && wrappedPrivkey != "" {
		if sk, err := open(blob, master, "wrap/privkey", normEmail(email)); err == nil && len(sk) == 32 {
			if pk, err := curve25519.X25519(sk, curve25519.Basepoint); err == nil {
				k.pk, k.sk = pk, sk
			}
		}
	}
	return k
}

func (k *keyRing) itemKey(wrapped []byte, itemID string) ([]byte, error) {
	if len(wrapped) > 0 && wrapped[0] == 3 { // sealed to the X-Wing key pair, derived from the master key (xwing.go)
		return openSealedV3ItemKey(wrapped, k.master, itemID)
	}
	if len(wrapped) > 0 && wrapped[0] == 2 {
		if k.sk == nil {
			return nil, errors.New("the account key pair could not be opened")
		}
		return openSealedItemKey(wrapped, k.pk, k.sk, itemID)
	}
	return unwrapItemKey(wrapped, k.master, itemID)
}

func openSealedItemKey(blob, pk, sk []byte, itemID string) ([]byte, error) {
	id, err := hex.DecodeString(itemID)
	if len(blob) != sealedItemKeyLen || blob[0] != 2 || err != nil || len(id) != 16 {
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
