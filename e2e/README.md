# End-to-end tests

`make e2e` starts a throwaway stack from `compose.e2e.yaml` (the app image behind Caddy with a locally issued HTTPS
certificate, plus Playwright), runs the whole suite, then checks that no plaintext reached the server's disk. It needs
only Docker, never touches the dev stack and is the same command GitHub CI runs on every push. `make e2e-down` removes
it. `make bench` runs the upload benchmark on that stack afterwards (`BROWSER=firefox` or `webkit` to switch engines),
`make loadbench` the first-thumbnails and lightbox-paging benchmark, and `make migration-test` moves the stack to a
second one with the backup and restore scripts (docs/MIGRATION.md); CI runs that one too.

The suite creates its own accounts. **Their passwords are random per checkout** and are kept in
`e2e/.e2e-passwords.json` (created on the first run, git-ignored); `creds.ts` hands them to the specs. Nothing in the
repository is a usable credential. 

| Account | What it holds after a full run |
|---|---|
| `admin@example.org` | The admin area; an empty library |
| `bob@example.org` | An empty library; used for sign-in, password change, devices and recovery |
| `carol@example.org` | JPEG, HEIC and a video placeholder |
| `dave@example.org` | Photos, albums and 400 deliberately unreadable test items |
| `erin@example.org` | A playable WebM, a broken video, long and emoji file names |
| `fern@example.org` | Three photos, one in an album, archived and unarchived, moved into the locked folder and out again (`zarchive.spec.ts`) |
| `frank@example.org` | One photo and a rotated recovery key |
| `grace@example.org` | Two-step sign-in, turned on and then off again by the admin (`zzzzzzzztwostep.spec.ts`) |
| `heidi@example.org` | Two-step sign-in with a passkey (Chromium's virtual authenticator), turned off again by removing the last passkey (`zzzzzzzzzpasskey.spec.ts`) |
| `judy@example.org` | A sign-in passkey that signs in and unlocks without the password (PRF, Chromium's virtual authenticator), added and removed again (`zzzzzzzzzzsigninpasskey.spec.ts`) |
| `ivy@example.org` | Twelve photos with dates and places, six days at home and three in Rome; the suggested trip saved as an album, and the 2024 recap (`zgtrips.spec.ts`) |
| `liv@example.org` | Photos uploaded, trashed and restored on one of two signed-in sessions, for live updates (`zlive.spec.ts`, `zltabs.spec.ts`) |
| `sam@example.org` | Owns the shared album "Summer" (`zzzzzzzzzzzsharing.spec.ts`) |
| `sid@example.org` | Two photos shared by link: a link without a password (revoked), one with a password (locked by wrong tries), one that expired (`zzzzzzzzzzzsharelinks.spec.ts`) |
| `cleo@example.org` | One photo; a share link opened in cleo's signed-in browser left it alone |
| `tess@example.org` | Was a member of "Summer" and was removed; their photos stayed in their library |
| `uma@example.org` | A view-only member of "Summer" |
| `dora@example.org` | Made through single sign-on with the test identity provider of `zzzzzzzzzzzzsso.spec.ts` (linked to it); an empty library |

Every `make e2e` run resets its stack. Never point the suite at an instance that holds real data.
