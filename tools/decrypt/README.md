# Test vectors

The byte-exact test vectors of the file format and of sharing, written by the web app's own crypto code
(`web/src/crypto/vectors.gen.test.ts`) and by libsodium (`xwing-gen.c`). The web app, the Android app, the server and
both command-line tools check against them.

The offline decrypt tool itself is in `../cmd/cipherfilm-decrypt` (its format code in `../internal/cfcrypto`). To
build it: `cd tools && go build ./cmd/cipherfilm-decrypt` (Go 1.27 or newer). See docs/TOOLS.md.
