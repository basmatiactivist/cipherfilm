package main

import (
	"errors"

	"cipherfilm-tools/internal/cfcrypto"

	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

// Signing in to a server: the password's keys (web/src/crypto/kdf.ts, account.ts). The file format itself is in
// internal/cfcrypto.

// Lowest accepted Argon2id settings; variables only so unit tests can run quickly.
var minOps, minMem = 2, 32 << 20

// deriveFromPassword is kdf.ts deriveFromPassword: Argon2id(32 B) of the NFKC password, split into the login proof and
// the key that wraps the master key.
func deriveFromPassword(password string, p cfcrypto.KDFParams) (authKey, kek []byte, err error) {
	if p.Alg != "argon2id13" || p.V != 1 {
		return nil, nil, errors.New("the server uses password-hashing parameters this tool does not know")
	}
	salt, err := cfcrypto.B64.DecodeString(p.Salt)
	if err != nil || len(salt) != 16 {
		return nil, nil, errors.New("the server sent a bad salt")
	}
	// the same bounds as the server, the web app and the Android app: a server can't talk the tool into cheap hashing
	// whose result (the login proof) it could then guess passwords against
	if p.Ops < minOps || p.Ops > 10 || p.Mem < minMem || p.Mem > 1<<30 {
		return nil, nil, errors.New("the server sent implausible password-hashing parameters")
	}
	root := argon2.IDKey([]byte(norm.NFKC.String(password)), salt, uint32(p.Ops), uint32(p.Mem/1024), 1, 32)
	authKey, kek = cfcrypto.Derive(root, "AUTHKEY1", 1), cfcrypto.Derive(root, "KEKWRAP1", 2)
	clear(root)
	return authKey, kek, nil
}

func unlockMasterKey(email string, kek, wrappedMasterPW []byte) ([]byte, error) {
	return cfcrypto.Open(wrappedMasterPW, kek, "wrap/master/pw", cfcrypto.NormEmail(email))
}
