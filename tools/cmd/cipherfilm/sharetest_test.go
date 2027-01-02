package main

import (
	"errors"

	"cipherfilm-tools/internal/cfcrypto"

	"github.com/dchest/blake2b"
	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

// The share-link and owner-copy openers no command of the tools needs, kept here so the tests still check them
// against testdata/sharing.json.

// openShareOwnKey opens the owner's copy of K_S (under the master key).
func openShareOwnKey(blob, master []byte, shareID string, epoch uint32) ([]byte, error) {
	if shareIDs(shareID) != nil {
		return nil, errors.New("bad id")
	}
	return openKey32(blob, master, "wrap/share/own", epochAD(shareID, epoch))
}

func linkLookup(f []byte) []byte { return cfcrypto.Derive(f, "LINKLOOK", 1) }

// linkKey is K_L: KDF(f, "LINKKEY1", 1) without a password; with one, BLAKE2b-256 keyed with that over
// "cipherfilm link password v1" || Argon2id(32, NFC(password), salt, ops, mem).
func linkKey(f []byte, password string, salt []byte, ops, mem uint32) ([]byte, error) {
	if len(f) != 32 {
		return nil, errors.New("bad link secret")
	}
	base := cfcrypto.Derive(f, "LINKKEY1", 1)
	if salt == nil {
		return base, nil
	}
	if len(salt) != 16 || ops < 2 || ops > 10 || mem < 32<<20 || mem > 1<<30 {
		return nil, errors.New("unsupported password-hashing parameters")
	}
	pw := argon2.IDKey([]byte(norm.NFC.String(password)), salt, ops, mem/1024, 1, 32)
	h, err := blake2b.New(&blake2b.Config{Size: 32, Key: base})
	if err != nil {
		return nil, err
	}
	h.Write([]byte("cipherfilm link password v1"))
	h.Write(pw)
	return h.Sum(nil), nil
}

func linkAccess(kl []byte) []byte { return cfcrypto.Derive(kl, "LINKAUTH", 1) }

func openLinkKey(blob, kl []byte, linkID string, epoch uint32) ([]byte, error) {
	if shareIDs(linkID) != nil {
		return nil, errors.New("bad id")
	}
	return openKey32(blob, kl, "wrap/link/key", epochAD(linkID, epoch))
}

// openLinkOwnerCopy opens a link's owner copy and returns f; kl is K_L in the f || K_L form, nil in the first
// (f alone).
func openLinkOwnerCopy(blob, master []byte, linkID string) (f, kl []byte, err error) {
	if shareIDs(linkID) != nil {
		return nil, nil, errors.New("bad id")
	}
	pt, err := cfcrypto.Open(blob, master, "wrap/link/own", linkID)
	if err != nil {
		return nil, nil, err
	}
	switch len(pt) {
	case 32:
		return pt, nil, nil
	case 64:
		return pt[:32], pt[32:], nil
	}
	return nil, nil, errors.New("bad link secret length")
}
