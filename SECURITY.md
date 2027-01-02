# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's private reporting:
<https://github.com/basmatiactivist/cipherfilm/security/advisories/new> ("Security" tab, "Report a vulnerability").
If you can't use GitHub, write to <contact@cipherfilm.app>. Include what you found, how to reproduce it (a local test is ideal) and what you
think the impact is. Expect an answer within a few days; this is a small project maintained in spare time.

## What this project does and does not promise

- Photos, file names, capture dates, EXIF and album names are encrypted on the device (in the browser or the app). The server stores ciphertext and
  learns what is listed in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) (sizes, counts, times, e-mail addresses, album structure,
  and what administrators see in the activity log and the storage overview). Shared albums and share links keep
  photos encrypted too; the server learns who shares with whom, how many photos and when, and that an e-mail has an
  account (see [docs/SHARING.md](docs/SHARING.md) for the limits).
- Passwords are stored with Argon2id on top of the client's own Argon2id; weaker stored settings are raised at the
  next sign-in. Changing the password on the web and on Android also gives a new recovery key.
- **A web app cannot protect you from whoever controls the server**: that party can deliver modified JavaScript. See the
  threat model.
- Two-step sign-in (a code from an authenticator app or a passkey, with one-time recovery codes) is optional and off
  by default. It protects the sign-in, not the encryption: the password still derives the keys. Whoever runs the
  server could make codes, since it must know the secret to check them (see the threat model).

## Reviews

The code is reviewed again and again by AI agents working from the source, and every confirmed finding is fixed with a
regression test. This is **not** an independent human audit and not a guarantee that no issues remain.

## Supported versions

Only the latest release (and the default branch it is tagged from). Fixes ship as a new release; older releases
get no backports. The server, the web app and the Android app are released together with one version
number; keep them on the same version where you can.
