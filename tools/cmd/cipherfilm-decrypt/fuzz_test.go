package main

import (
	"bytes"
	"strings"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// Everything a backup folder holds is untrusted: the parsers below must reject any bytes cleanly, never panic,
// and only ever accept what they were built to accept. `go test` runs the seeds; `go test -fuzz=Name` explores. The
// file format's own parsers are fuzzed in internal/cfcrypto.

// sealFor wraps plain like the app, with a fixed nonce.
func sealFor(t testing.TB, plain, key []byte, label, owner string) []byte {
	return cfcrypto.SealWithNonce(plain, key, label, owner, bytes.Repeat([]byte{1}, 24))
}

func FuzzWordsToKey(f *testing.F) {
	f.Add(strings.Repeat("abandon ", 23) + "art")
	f.Add("health opinion luxury act student tool property sing taxi sleep hamster envelope law loyal boost grocery this giraffe mansion reflect outdoor fly lobster hunt")
	f.Add("")
	f.Add(strings.Repeat("zzz ", 24))
	f.Fuzz(func(t *testing.T, input string) {
		k, err := wordsToKey(input)
		if err == nil && len(k) != 32 {
			t.Fatalf("key of %d bytes", len(k))
		}
	})
}
