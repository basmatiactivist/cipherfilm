// Package cfcrypto is the Cipherfilm file format (docs/CRYPTO.md) in Go, for the two command-line tools: the KDF,
// wrapped blobs, padding, the segments of a file (libsodium's secretstream), and the item keys sealed to the account's
// key pairs (versions 2 and 3, X-Wing). It is checked against the vectors the web app and libsodium wrote
// (tools/decrypt/testdata).
//
// It uses only Go's standard library and golang.org/x/crypto, all pure Go, and shares no code with the apps, so a
// backup stays readable with cipherfilm-decrypt even when the apps, the server and its container are gone. The tools
// link only what they call: cipherfilm-decrypt carries none of the encrypting side.
package cfcrypto
