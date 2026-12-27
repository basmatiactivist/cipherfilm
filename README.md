<p align="center">
  <img src="design/icon/icon-1024.png" width="112" height="112" alt="Cipherfilm icon: a padlock whose body is a photo">
</p>

<h1 align="center">Cipherfilm</h1>

<p align="center">
  <b>Your photo library on your own server, encrypted so that even the server can't look into it.</b>
</p>

<p align="center">
  <a href="https://github.com/basmatiactivist/cipherfilm/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/basmatiactivist/cipherfilm?label=release&color=1f6f6b"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-1f6f6b"></a>
  <img alt="Android and web" src="https://img.shields.io/badge/apps-Android%20%C2%B7%20web-1f6f6b">
  <a href="https://github.com/basmatiactivist/cipherfilm/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/basmatiactivist/cipherfilm/actions/workflows/ci.yml/badge.svg"></a>
</p>

<p align="center">
  <a href="docs/INSTALL.md">Install</a> ·
  <a href="docs/SELF-HOSTING.md">Self-hosting</a> ·
  <a href="docs/CRYPTO.md">How the encryption works</a> ·
  <a href="docs/THREAT_MODEL.md">Threat model</a>
</p>

<p align="center">
  <img src="docs/screenshots/android-timeline.png" width="190" alt="Timeline of photos on Android">
  <img src="docs/screenshots/android-map.png" width="190" alt="Map of Europe with photos shown where they were taken">
  <img src="docs/screenshots/android-search.png" width="190" alt="Searching for Italy finds the photos taken there">
  <img src="docs/screenshots/android-details.png" width="190" alt="A photo's details: Paris, France, with a small map">
</p>

<p align="center">
  <img src="docs/screenshots/web-map.png" width="800" alt="The web app's map: photos from all over Europe">
</p>

## What it is

Cipherfilm is a self-hosted photo and video library for a family and a few friends. Your phone and your
browser encrypt every photo **before** it is uploaded. The server you run stores only ciphertext: it can't see your
pictures, file names, dates, places or album names, and neither can its administrator.

It does what you expect from a photo app: a timeline, albums, favorites, automatic backup from your phone, search by
what's in a picture ("beach", "dog"), by who is in it and by where it was taken ("paris", "italy"), and a map of
your photos. Search, face recognition and place names run on your own devices, and their results are stored encrypted
too.

> **Know this first:** if someone loses *both* their password and their recovery key, their photos are lost.
> Nobody can reset it, not even the admin.

## Features

- **End-to-end encrypted.** Photos, videos, thumbnails, names, capture dates, EXIF and albums are encrypted on the
  device with libsodium (XChaCha20-Poly1305, keys from Argon2id). Originals are kept byte for byte.
- **Automatic backup from Android.** New photos in the folders you choose are encrypted and uploaded in the background.
  The backup never holds your master key: it seals each new photo to your account's public key, so it can add photos
  but never read any.
- **Post-quantum.** What is sealed to a public key (the background backup, the search index and the Android app's
  passkey step through the browser) uses X-Wing, X25519 together with ML-KEM-768, so a copy of the server's data kept
  until quantum computers exist can't open it. Nothing kept is sealed with X25519 alone any more (the server refuses
  it), and what an earlier version sealed that way is sealed again; only the one-time, five-minute check that a device
  holds the account's key, before it publishes a key, still uses X25519 (nothing a recording could reveal later).
  Everything else is symmetric encryption (XChaCha20-Poly1305, Argon2id), which quantum computers don't break
  ([docs/CRYPTO.md](docs/CRYPTO.md) §3, [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)).
- **Shared albums and links, post-quantum.** Share an album with people on your server by e-mail: they can view, or
  view and add their own photos, after accepting the invitation. Or share an album or a few photos by link with
  people who have no account, with an optional expiry and password; the key is only in the link, so the server can't
  open them. Places stay private unless you include them (a photo with a place then goes without its original). Keys
  go to members sealed with X-Wing, every change is signed by the album's owner with Ed25519 and ML-DSA-44 together,
  and each person's key is pinned at first contact, with Verify encryption to check it in person (a QR code to scan or a 60-digit number to compare). Removing someone or revoking an
  album link gives the album a new key. Everyone in a shared album can give photos a heart and comment on a photo or
  the album: comments are end-to-end encrypted and signed by their author, so the server can't read, change or forge
  them. Block a person, or report a person, an album or a comment to your server's administrators, who can turn sharing off for the server or for one account. On the web and Android
  ([docs/SHARING.md](docs/SHARING.md)).
- **Share your library with a partner.** Let one to five people on your server see your whole library as you take
  photos, or only from a date, only photos of people you chose, with or without places: view only, kept in step by
  your own devices (new phone backups are added the next time you unlock), never the archive or the locked folder,
  and not counted toward their storage. They see it on its own or in their timeline, marked as yours. Anyone can
  save a copy of a photo or video shared with them into their own library, and `cipherfilm export --shared` exports
  what others share with you, read-only, a folder per album.
- **Search and people, on your device.** Find photos by content, by the text in them and with filters in the same
  query ("dog beach May 2025 Anna Rome"), and group faces into people, with one open CLIP model (LAION's ViT-B/32,
  MIT), open face models and a small open text model (PP-OCR, Apache 2.0) that run locally. A search by content lists
  the close matches, the rest of the ranking under "More similar photos". The models are downloaded once per device,
  only after the app asked you. Search leaves explicit photos out unless an admin allows otherwise
  ([docs/SEARCH.md](docs/SEARCH.md), [docs/MODELS.md](docs/MODELS.md)).
- **Map and places.** See your photos on a map, find them by town, region or country, and see where each was taken.
  Coordinates stay encrypted and are only read on your devices. Place names come from a file inside the apps, so
  naming a place sends nothing anywhere; the map is off until you turn it on, and what its tile server sees is in
  [docs/MAP.md](docs/MAP.md).
- **On this day.** Photos from around today's date in earlier years at the top of your library, picked on the device
  from the encrypted capture dates; with trips, reviews and year recaps in one row of large cards you swipe through.
- **Slideshow.** Play photos and videos full screen from the viewer, an album, a trip, a memory or a selection: a
  crossfade, 3, 5 or 10 seconds a photo, shuffle, videos to their end. On the web, the browser's own Cast or Present
  menu shows it on a TV ([docs/MEMORIES.md](docs/MEMORIES.md)).
- **Trips and year recaps.** Photos taken far from home on consecutive days are suggested as trips under Albums
  ("Rome, May 2026"), and one tap saves a trip as an ordinary encrypted album. Each past year has a recap: how many
  photos and videos, the places and people seen most, its trips and a few photos of every month. All worked out on
  the device from the decrypted dates and places ([docs/MEMORIES.md](docs/MEMORIES.md)).
- **Motion photos and Live Photos.** Android motion photos and iPhone Live Photos (photo and video uploaded together)
  show "Live" and move for a moment when opened, on the web and Android; the moving part is found on the device and
  stored as one more encrypted item, and goes into shares only without places you didn't include
  ([docs/MOTION.md](docs/MOTION.md)).
- **Simple editing.** Turn and crop photos, fix when and where a photo or video was taken, on the web and Android;
  the original is never changed and "Revert to original" brings it back ([docs/EDITING.md](docs/EDITING.md)).
- **Collages and animations.** Make a collage (2–9 photos) or a short looping video (2–30 photos) from a selection,
  on the web and Android, on the device; it is added as a new encrypted photo or video ([docs/EDITING.md](docs/EDITING.md)).
- **Archive and locked folder.** Archive screenshots and receipts out of the timeline (search, albums and the map
  still find them), or move photos and videos into a locked folder that shows them nowhere else and asks for your
  fingerprint or password each time it opens. Which folder a photo is in is encrypted with its other details, so the
  server isn't told; it can guess some of it from which photos a device fetches ([docs/EDITING.md](docs/EDITING.md)).
- **Free up space.** Remove photos from the phone once they are in Cipherfilm (ones this phone backed up, or added with
  the Upload button or the web). After a backup the app suggests it with a quiet card, at most once a week.
- **Duplicates and similar photos.** Find photos uploaded twice and bursts of nearly the same shot, worked out on
  your device, and move the extras to the trash (web and Android).
- **Locks itself.** Fingerprint unlock, automatic lock after a time you choose or when the screen turns off, and
  shake to lock and close. On Android, screenshots and the recent-apps preview are blocked unless you allow them. On
  the web, a reload asks for the password again unless you switch on "Stay unlocked when this tab reloads".
- **Sign in with passkey.** Optional: a passkey you add under Account (web: Account › Passkeys, where each passkey
  says whether it signs in, is the second step of two-step sign-in, or both) signs you in and
  unlocks your photos without the password, on the web and Android. Whoever can use the passkey can open
  the library, so a synced passkey is as safe as the account it syncs with
  ([docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)).
- **Single sign-on.** Optional: sign in with your own identity provider (OpenID Connect, e.g. Keycloak, Authentik,
  Entra ID), which decides by its groups who may use the server and sign up; the password still unlocks the photos, so
  neither the identity provider nor the server can open them ([docs/SSO.md](docs/SSO.md)).
- **Connect a phone with a code.** Signed in on the web, show a QR code under Account and scan it with the Android
  app: after Allow in the browser (with the password) the phone is signed in and unlocked, without typing the
  password; the key travels sealed to the phone, and the server can't swap in its own.
- **Two-step sign-in and your devices.** Optional codes from an authenticator app (added in one tap) or a passkey at
  every new sign-in, with one-time recovery codes; the password is still needed and still unlocks the photos; a list of
  signed-in devices to sign out one or all others, and devices not used for 7, 14 or 30 days (your choice) signed out
  so that they delete what they keep; a notice on your other devices when a new one signs in or two-step
  sign-in changes, collected under a bell with a count of unread ones, also as a notification on Android
  while the app is closed (no push service).
- **New password, new recovery key.** Changing your password (web and Android) always gives you a new recovery key,
  shown before anything is saved; once you save, the old recovery key stops working, and your other devices are
  signed out and told why.
- **Storage and backup overview.** How much your library takes on the server, split into photos, videos, other files,
  thumbnails and search data; under Devices, when each of your devices last uploaded, with a warning when a phone in use
  seems to have stopped backing up. Administrators see it for every account, with the server's free disk space (when another
  account's device was last used only to the day).
- **Made for a small group.** Invite-only, a private library per person, storage limits, an admin area that never
  shows anyone's photos, on the web and in the Android app. Its activity log shows administrators account
  changes, including people's own device sign-outs and two-step sign-in, passkey and recovery-code changes.
- **Light to run.** One Docker container with SQLite; about 35 MB of RAM when idle, fine on a 1–2 vCPU / 2 GB server.
- **Your data stays yours.** Plain backups with one script, and a standalone tool that decrypts everything from the
  data folder without the server ([docs/TOOLS.md](docs/TOOLS.md)).

## Get the apps

| | How | |
|---|---|---|
| **Android** | [Google Play](https://play.google.com/store/apps/details?id=app.cipherfilm), updates through Play with every release | |
| | [Obtainium](https://obtainium.imranr.dev/), installs and updates from the GitHub releases: add `https://github.com/basmatiactivist/cipherfilm` | recommended without Google |
| | APK from the [latest release](https://github.com/basmatiactivist/cipherfilm/releases/latest) | 64-bit ARM phones |
| **Web** | comes with your server, in any current browser | also Mac, iPhone and iPad |

There is no Mac app any more: on a Mac, use the web app, and the command-line tools for big imports and exports
([docs/TOOLS.md](docs/TOOLS.md)).

The Play build differs in three ways Google Play requires (search always leaves explicit photos out, automatic backup in shorter background
runs, battery settings opened instead of asked). **For automatic backup the APK is the better choice:** it keeps
uploading in the background until everything is done, large videos included; on Google Play a video too large for one
background run waits until you tap Back up now. Photos are backed up the same way by both.
[Google Play or the APK?](docs/INSTALL.md#google-play-or-the-apk)

Every app needs a Cipherfilm server, yours or someone else's. Step by step, with the APK's signing certificate:
[docs/INSTALL.md](docs/INSTALL.md).

## Run your own server

You need Docker with Compose and HTTPS in front: any reverse proxy (Caddy, nginx, Traefik, a Cloudflare Tunnel,
Tailscale Serve, …) pointed at `http://127.0.0.1:8080`.

```bash
mkdir cipherfilm && cd cipherfilm
curl -fsSLO https://raw.githubusercontent.com/basmatiactivist/cipherfilm/master/compose.yaml
echo "PUBLIC_HOSTS=photos.example.com" > .env      # the name your proxy serves
docker compose up -d
docker compose logs app | grep "FIRST-TIME SETUP"
```

Open the site, paste the one-time token, create the admin account and save the recovery key. Then invite people from
**Admin → Invite someone**. Updates: `docker compose pull && docker compose up -d` (the image follows every 2.x
release).

Proxy requirements, backups, updates, settings and troubleshooting: **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)**.

## How it works, briefly

```
your device                                          your server
───────────                                          ───────────
password ─Argon2id─► keys ─► master key (in memory)
photo ─► encrypt (XChaCha20-Poly1305, own key) ───► stores ciphertext + wrapped keys
search, faces ─► run locally ─► encrypted index ───► stores it, can't read it
```

Each item has its own key, wrapped by your master key. The server sees who has an account, how many items they have,
their sizes, whether each is a photo, a video or another file, upload times and when each device last uploaded, who
shares albums with whom, and nothing of what they contain. The full design is in
[docs/CRYPTO.md](docs/CRYPTO.md). What the server still learns, and what a web app can't protect you from (whoever
controls the server could deliver modified JavaScript), is in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Honest limits

- Young software, written with the help of AI agents. Several rounds of AI-agent source audits found and fixed issues
  ([SECURITY.md](SECURITY.md)), but there has been **no independent human security review**.
- Sharing has limits ([docs/SHARING.md](docs/SHARING.md) §3.9, [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)):
  removing someone or revoking a link can't take back what they already saw or downloaded. The server learns who
  shares with whom (every administrator sees it in the activity log), how many photos and when, and that an e-mail
  has an account here, and who hearted or commented on which photo, when and roughly how long (never the text); not
  names, photos or places. A key the server swaps at the very first contact is caught only
  if the two of you verify encryption in person (QR code or safety number); a member working together with the server can read the full details and
  originals of what is shared with them. A link page is the app's JavaScript from your server, like everything else.
  Sharing works only between people on the same server, both with this version's apps.
- Two-step sign-in uses authenticator-app codes (TOTP), which the server must be able to
  check: whoever runs the server could make codes (it could also serve altered web code, see the threat model).
  Passkeys of two-step sign-in are only a second step after the password. A sign-in passkey can replace the
  password because it keeps its own copy of the key, opened by the passkey (PRF), so it needs a passkey provider that
  supports PRF. On Android passkeys need Android 14; for a server Google can't reach on the internet (it checks the
  server's assetlinks.json), such as one only in a tailnet or a home network, the app uses the server's passkey page
  in the browser (an app before 2.16 is told to update first).
- No server-side thumbnails or transcoding (the server can't see the content). iPhone HEVC videos don't play in every
  browser.
- Post-quantum only as far as the app goes: HTTPS (TLS) is up to your reverse proxy (the `cipherfilm` command-line
  tool uses TLS 1.3 only and offers a post-quantum key exchange). A copy of the server's data taken before an earlier
  version's X25519-only items were sealed again stays as open to a future quantum computer as it was. The one-time
  check before a device publishes the account's keys is sealed with X25519 alone (a live five-minute proof that keeps
  nothing secret, [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)). Two signatures
  stay classical, because the platforms offer nothing else yet: the Android app's own signature (RSA or EC) and the
  signatures of passkeys. That is accepted: a signature hides nothing a recording could reveal later, so forging one
  would take a quantum computer at the time of the attack ([docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)).
- Not tested at large scale (tens of thousands of photos).

Don't rely on it where losing or leaking the data would be catastrophic, and keep your own backups.

## Documentation

| | |
|---|---|
| [INSTALL.md](docs/INSTALL.md) | downloads for every platform |
| [SELF-HOSTING.md](docs/SELF-HOSTING.md) | deploy, back up, update, configure the server |
| [TAILNET.md](docs/TAILNET.md) | a private setup in your tailnet, with your own name and backups |
| [SERVER-HARDENING.md](docs/SERVER-HARDENING.md) | preparing a fresh VPS before Cipherfilm goes on it |
| [MIGRATION.md](docs/MIGRATION.md) | moving the server to another machine |
| [SERVER-COMMANDS.md](docs/SERVER-COMMANDS.md) | manage accounts from the command line |
| [TOOLS.md](docs/TOOLS.md) | bulk upload and export, decrypt without the app, run it on a Mac |
| [CRYPTO.md](docs/CRYPTO.md) · [THREAT_MODEL.md](docs/THREAT_MODEL.md) | the encryption and what it does and doesn't protect |
| [SEARCH.md](docs/SEARCH.md) · [MODELS.md](docs/MODELS.md) | on-device search and the models it uses |
| [MAP.md](docs/MAP.md) | the map, place names, and using your own map server |
| [EDITING.md](docs/EDITING.md) | turning, cropping, changing a photo's date and place, collages and animations, the archive and the locked folder |
| [MEMORIES.md](docs/MEMORIES.md) | On this day, trips, year recaps, the memories row and the slideshow |
| [SHARING.md](docs/SHARING.md) | shared albums and share links: how they work, keys and signatures, limits |
| [RELEASING.md](docs/RELEASING.md) | how releases are built and signed |

## Reporting problems

Every app has a "Report a problem" entry: Account on Android (under Help and about) and the account menu on the web. It opens
the [issue form](https://github.com/basmatiactivist/cipherfilm/issues/new/choose) on GitHub in your browser. Before that it shows the details it would fill in (app version, system and model, the
server's version) and lets you continue without them. The app sends nothing itself; you see every field on GitHub
before posting. Issues are public, so leave out your server address, e-mails and names. Security problems go
[privately](https://github.com/basmatiactivist/cipherfilm/security/advisories/new) instead (see [SECURITY.md](SECURITY.md)).

## Development

```bash
make up          # build and start at https://cipherfilm.orb.local (OrbStack)
make test        # Go, web and tool tests (in Docker), design tokens and restore script checks
make e2e         # throwaway stack, Playwright browser tests, then a check that no plaintext reached the server
make prod-config # validate the production compose files
```

`server/` Go and SQLite (no CGO) · `web/` Preact, TypeScript, libsodium · `mobile/` Android (Expo, Kotlin) ·
`tools/` upload and decrypt tools · `e2e/` Playwright ·
`deploy/` tailnet and local setups · `docs/` everything else. The original design is in [PLAN.md](PLAN.md).

Contributions are welcome: [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately, as described
in [SECURITY.md](SECURITY.md).

## Trademarks

Hugging Face is a trademark of Hugging Face, Inc. Cipherfilm is not affiliated with or endorsed by Hugging Face. Search models are downloaded from Hugging Face's
servers under their own licenses ([docs/MODELS.md](docs/MODELS.md)).

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a service, you must offer its
source to the users of that service.
