# Contributing

Issues and pull requests are welcome. Please keep changes small and focused.

## Run the tests

```bash
make test         # design tokens check, Go server tests, web build and unit tests, decrypt tool and command-line tool tests (needs Docker), restore script checks (no Docker)
make e2e          # full browser suite in a throwaway Docker stack, then the plaintext leak check (see e2e/README.md)
make migration-test   # after make e2e: backup, restore into a new stack, sign in, decrypt offline (docs/MIGRATION.md)
make test-server-race # Go tests of the server and both tools with the race detector, as CI runs them
make govulncheck  # known vulnerabilities the Go code reaches (fetches the Go vulnerability database)
make fuzz         # every Go fuzz target for FUZZTIME each (default 30s); CI fuzzes weekly (docs/RELEASING.md)
```

The Android app (it shares `web/src/crypto`, so web's packages come first):
`(cd web && npm ci) && cd mobile && npm ci && npx tsc --noEmit && npm test`; the APK is built in CI (`android.yml`).

CI runs all of these on every pull request and every push to `master`, including the browser suite (a change to
Markdown files and `docs/` alone skips the builds and tests; a push to another branch runs only the identity check,
the pull request the rest). `master` changes only through pull requests that pass these checks. Separately, a weekly canary
(`.github/workflows/canary.yml`) tests the latest release against the newest Go, Node, Playwright and Android
and opens an issue when something breaks ([docs/RELEASING.md](docs/RELEASING.md#weekly-canary)).

## Ground rules

- **No custom cryptography.** Only libsodium primitives, composed as described in [docs/CRYPTO.md](docs/CRYPTO.md). Changes to the
  format need a version byte and a migration story, and the offline tool `cipherfilm-decrypt` (`tools/cmd/cipherfilm-decrypt`) must keep reading the format.
- **Plaintext never leaves the browser.** Do not log names, keys or metadata on the server.
- **Security-relevant changes come with a regression test** and an update to [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) if a claim changes.
- Keep the strict Content-Security-Policy: no inline scripts, no third-party origins.
- Follow [DESIGN.md](DESIGN.md) for visual changes.
- Never commit credentials. Test passwords are generated at run time (`e2e/creds.ts`).
- Commit under your GitHub noreply address if you don't want your e-mail public: a pushed address can't be
  removed again. `git config core.hooksPath .githooks` makes git refuse commits and pushes that carry a real
  address (`scripts/check-identity.sh`); CI checks every commit and tag that lands in this repository.

By contributing you agree that your contribution is licensed under the AGPL-3.0, like the rest of the project.
