# Download and install Cipherfilm

Everything is on the **[latest release](https://github.com/basmatiactivist/cipherfilm/releases/latest)**. The file
names carry the version (`X.Y.Z` below). Every release has a `SHA256SUMS` file to check your download:

```bash
shasum -a 256 -c SHA256SUMS --ignore-missing      # macOS and Linux
```

`SHA256SUMS` comes from the same place as the files, so it shows a download is complete, not who made it. Files
built by the release workflow also carry a signed build provenance; with the GitHub CLI:
`gh attestation verify cipherfilm-android-X.Y.Z.apk --repo basmatiactivist/cipherfilm`.

You need a **server** first; the apps connect to it. The Android app is also on Google Play (below).

## Server (Docker)

One folder, one file. You need a machine with Docker (Linux or macOS, amd64 or arm64) and HTTPS in front: any
reverse proxy (Caddy, nginx, Traefik, a Cloudflare Tunnel, Tailscale Serve, …).

```bash
mkdir cipherfilm && cd cipherfilm
curl -fsSLO https://raw.githubusercontent.com/basmatiactivist/cipherfilm/master/compose.yaml
echo "PUBLIC_HOSTS=photos.example.com" > .env      # the name your proxy serves
docker compose up -d
docker compose logs app | grep "FIRST-TIME SETUP"
```

Point your proxy at `http://127.0.0.1:8080` ([what it must do](SELF-HOSTING.md#deploy)). Open
`https://photos.example.com`, paste the token from the last line and create the first account.
**Update:** `docker compose pull && docker compose up -d` in the same folder.

The image is `ghcr.io/basmatiactivist/cipherfilm:2`: it follows every 2.x release, so `docker compose pull` always
gets the newest. To pin one version, set `CIPHERFILM_IMAGE=ghcr.io/basmatiactivist/cipherfilm:X.Y.Z` in `.env`.
Backups, settings and building from source:
[SELF-HOSTING.md](SELF-HOSTING.md).

## Web app

Nothing to install: open your server's address in a current browser on a computer, phone or tablet. This is also how
to use Cipherfilm on iPhone and iPad; there is no iOS app yet.

## Android

For Android 7 or newer on a 64-bit ARM phone (nearly every recent phone). Three ways: the APK by hand,
the APK through Obtainium (updates on their own), or Google Play.

File: `cipherfilm-android-X.Y.Z.apk`.

1. Open the latest release on the phone and download the APK.
2. Open the downloaded file. Android asks whether your browser or file manager may install apps; allow it.
3. Install, open Cipherfilm and enter your server's address.

**Signing in with a code from the web:** if you are signed in in the browser, open Account › Connect a phone there,
then tap **Scan code from the web** on the app's sign-in screen and scan the code there (the phone's own camera app
doesn't open it: that way no other app on the phone can read it). Check
that both screens show the same 6-digit code and press **Allow** in the browser, with your password. The app is then
signed in and unlocked without typing the password. The code works for 2 minutes and once. The app asks for the
camera only for this.

Account (in the app) shows the app's and the server's version, sets fingerprint unlock and when the app locks itself
(immediately, or after 1, 5 or 15 minutes away; optionally also when the screen turns off), and has Delete account.

**Security notifications:** when your account is signed in somewhere else (or two-step sign-in is turned off for it),
the phone shows a notification, also with Cipherfilm closed. There is no push service: the app asks your server about
every 15 minutes in the background, when Android lets it run (it keeps doing so after the app is swiped away from the
recent apps and after a restart; not after **Force stop**, until the app is opened again). Each one comes once, and
it never shows on the lock screen: the device and the time appear once the phone is unlocked. Allow notifications when the app asks (or under Account ›
Devices); Account › Security notifications turns them off. Shared albums send notices the same way (someone wants to
share an album with you, someone joined or left one, you were removed), which name neither the person nor the album:
open the app to see more. Phones with strict battery rules can hold the check back
for hours: on OPPO, OnePlus and realme (ColorOS) allow Cipherfilm **Auto launch** and, under **Battery**, **Allow
background activity**; on Xiaomi set **Battery saver** to **No restrictions**.

**Updates:** download the APK of the newer release and install it over the app.

### With Obtainium (updates on their own)

[Obtainium](https://obtainium.imranr.dev/) installs apps straight from their GitHub releases and keeps them up to date,
without an app store.

1. Install Obtainium (from its website, F-Droid or GitHub).
2. In Obtainium, tap **Add app** and enter `https://github.com/basmatiactivist/cipherfilm`, or open
   [obtainium://add/https://github.com/basmatiactivist/cipherfilm](obtainium://add/https://github.com/basmatiactivist/cipherfilm)
   on the phone.
3. Tap **Install**. Obtainium checks for new releases and offers each update.

### Google Play

Install Cipherfilm from [Google Play](https://play.google.com/store/apps/details?id=app.cipherfilm). Every release
also goes to Play, after Google's review, and Play installs the updates.

### Google Play or the APK?

The same app, with three differences Google Play's rules require:

| | Google Play | APK (GitHub, Obtainium) |
|---|---|---|
| Explicit search | not offered: search always leaves explicit photos out, and the admin area has no switch to allow it | offered where the server's admin allows it (docs/SEARCH.md) |
| Automatic backup | in short background runs that continue in the next one; a video too large for one waits for **Back up now** (the app says so), which runs until it is done | runs until it is done, also in the background |
| Battery optimisation | opens Android's list, you pick Cipherfilm | asks directly |
| Updates | through Google Play | through Obtainium, or a new APK by hand |

Photos are backed up the same way by both. The backup and upload progress notification doesn't show on the lock screen, so file names never appear there. For large videos and long uploads the APK is more convenient: it runs until
everything is up, also with the app closed, while the Play build needs a tap on Back up now for a video too large for
one background run. Both are signed with the same key (Google Play signs with it too), so you can switch between them
without uninstalling: each installs as an update over the other.

### Checking the signature

Every APK is signed with the same key. To check it, compare the certificate's SHA-256 (Obtainium shows it, or use
[AppVerifier](https://github.com/soupslurpr/AppVerifier)) with
`87:D9:E9:AB:85:5B:03:E7:D7:D3:15:2F:5A:76:A4:D8:AF:B5:D3:8E:FC:A3:B9:93:2A:D9:3F:1B:A1:7C:67:12`.

## Mac

The Mac app is discontinued and gets no more updates. On a Mac, use the web app in any current browser,
and the command-line tools below for big imports and exports.

## Tools (optional)

| File | What for |
| --- | --- |
| `cipherfilm-<os>-<arch>` | The command-line tool: imports a big folder encrypted, and exports your library from the server as plain files ([TOOLS.md](TOOLS.md)). macOS, Linux and Windows. |
| `cipherfilm-decrypt-<os>-<arch>` | Restores your originals from the server's data folder or a backup, without the app ([TOOLS.md](TOOLS.md#getting-your-photos-back-without-a-server)). macOS, Linux and Windows. |

On macOS, a downloaded tool is blocked the first time. Make it executable and allow it once:

```bash
chmod +x cipherfilm-decrypt-darwin-arm64
xattr -d com.apple.quarantine cipherfilm-decrypt-darwin-arm64
```
