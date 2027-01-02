package main

// Unlocking a backup's master key: with the password (as the app stretches it) or the 24 recovery words. The file
// format itself is internal/cfcrypto, which shares no code with the app, so a backup stays readable even when the app,
// its server and its container are gone.

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"

	"cipherfilm-tools/internal/cfcrypto"

	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

// passwordKEK stretches the password exactly like the app and returns the key that wraps the master key.
func passwordKEK(password string, p cfcrypto.KDFParams) ([]byte, error) {
	if p.Alg != "argon2id13" || p.V != 1 {
		return nil, errors.New("unsupported password-hashing parameters in this backup")
	}
	salt, err := cfcrypto.B64.DecodeString(p.Salt)
	if err != nil || len(salt) != 16 {
		return nil, errors.New("bad salt in the backup")
	}
	if p.Ops < 1 || p.Ops > 10 || p.Mem < 8*1024 || p.Mem > 1<<30 { // the app itself only accepts ops 2-10 and 32 MiB-1 GiB
		return nil, errors.New("implausible password-hashing parameters in this backup")
	}
	root := argon2.IDKey([]byte(norm.NFKC.String(password)), salt, uint32(p.Ops), uint32(p.Mem/1024), 1, 32)
	return cfcrypto.Derive(root, "KEKWRAP1", 2), nil
}

func recoveryWrapKey(recoveryKey []byte) []byte { return cfcrypto.Derive(recoveryKey, "RECWRAP1", 2) }

func unb64(s string) ([]byte, error) { return cfcrypto.B64.DecodeString(s) }

// ---- recovery key words ----

func wordsToKey(input string) ([]byte, error) {
	words := strings.Fields(strings.ToLower(input))
	if len(words) != 24 {
		return nil, errors.New("a recovery key has 24 words")
	}
	index := map[string]int{}
	for i, w := range wordlist {
		index[w] = i
	}
	data := make([]byte, 33)
	for i, w := range words {
		v, ok := index[w]
		if !ok {
			return nil, fmt.Errorf("unknown word: %s", w)
		}
		for b := 0; b < 11; b++ {
			if (v>>(10-b))&1 == 1 {
				bit := i*11 + b
				data[bit>>3] |= 1 << (7 - (bit & 7))
			}
		}
	}
	sum := sha256.Sum256(data[:32])
	if sum[0] != data[32] {
		return nil, errors.New("checksum mismatch: check the words for typos")
	}
	return data[:32], nil
}
