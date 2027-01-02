# Tools

Two command-line programs, and a ready-made setup for running Cipherfilm on your own Mac:

- `cipherfilm` (in `tools/cmd/cipherfilm`) works with a running server and your account: `import` uploads a folder,
  `export` downloads your library into a folder. Both encrypt and decrypt on your computer, in exactly the web app's
  format.
- `cipherfilm-decrypt` (in `tools/cmd/cipherfilm-decrypt`) needs no server at all: it restores your photos from the server's data
  folder or a backup.

Every release has both for macOS (`darwin-arm64` for Apple silicon, `darwin-amd64` for Intel), Linux (`linux-amd64`,
`linux-arm64`) and Windows (`windows-amd64.exe`), with a `SHA256SUMS` file. Or build them with `make upload-tool`
(into `dist/cli`) and `make decrypt-tool`. Both live in one Go module, `tools/`, and share the file format's code
(`tools/internal/cfcrypto`) and the names they give files (`tools/internal/layout`); each binary holds only what it
uses.

## Signing in

`cipherfilm import` and `cipherfilm export` sign in like the apps:

- `--server https://photos.example.com --email you@example.org`. Only `https://` addresses; the certificate is
  checked. For a server with its own certificate authority add `--ca-file ca.pem`; there is no switch that turns the
  check off. Redirects are not followed, so the password proof only ever goes to `--server`. Only TLS 1.3: with
  Go's default settings the tool offers the post-quantum hybrid key exchange X25519MLKEM768 first, which current
  Caddy, Cloudflare and Tailscale Serve take, so a recorded session can't be opened by a future quantum computer. A
  server or proxy that speaks only TLS 1.2 is refused.
- The password is asked for (nothing is shown), or read from a file with `--password-file`. It is never taken from
  the command line. (`import` still reads `CIPHERFILM_PASSWORD` for older scripts; `export` does not.)
- With two-step sign-in on, it asks for the code from your authenticator app; a recovery code works too. Passkeys
  need a browser or the phone, so an account whose only second step is a passkey has to type a recovery code (which
  is then used up), or add an authenticator app under Account › Two-step sign-in first.
- The session shows as "cipherfilm CLI" under Account › Devices, and it signs out at the end, also after Ctrl-C.

## Import: upload a large folder

For a big library the browser is not ideal: the tab has to stay open, and one dropped connection costs time.

```bash
./cipherfilm-darwin-arm64 import --server https://photos.example.com --email you@example.org ~/Pictures/Export
```

- It takes every JPEG, PNG, WebP, HEIC, GIF, DNG, MP4, MOV and M4V in the folder and its subfolders, and skips hidden
  files. Capture date, size, camera and position come from the files.
- Thumbnails: on a Mac with macOS's own `sips` and QuickLook. On Linux and Windows JPEG, PNG, GIF and WebP get
  thumbnails without anything else; HEIC and DNG need ImageMagick (`magick`), videos need `ffmpeg`. Without them the
  file is uploaded all the same, without a thumbnail, as the web app does with files the browser can't show.
- Files already in your library (same name, size and capture time) are skipped; `--allow-duplicates` uploads them anyway.
- Three files and three parts per file go up at the same time (`--parallel`, `--segments`). Failed requests are
  retried for several minutes, and an expired session is renewed on its own.
- Stopped? Run the same command again: finished files are skipped and half-finished ones continue from the last part
  the server has. Its notes live in `~/Library/Application Support/cipherfilm-upload` (`~/.config/cipherfilm-upload`
  on Linux, `%AppData%\cipherfilm-upload` on Windows), readable only by you, and hold item keys only in encrypted form.
  Thumbnails are made in a private temporary folder that is deleted at the end.
- A full storage limit stops the run with a message; files larger than 8 GB are skipped.

## Export: your library in a folder

```bash
./cipherfilm-darwin-arm64 export --server https://photos.example.com --email you@example.org --out ~/Pictures/Cipherfilm
```

- Originals come back unchanged under `Library/<year>/<year-month>/`, file dates set to the capture date, and your
  albums as folders of links under `Albums/` (hard links where a disk allows no symbolic ones). Names and layout are
  the same as `cipherfilm-decrypt`'s; two files with the same name in a month get the start of their id added.
- `--include-trash` adds what is in the trash, under `Trash/`. The locked folder is exported with the rest, as by
  `cipherfilm-decrypt`, and the summary says how many of its items there were; `--skip-locked` leaves them out.
  Archived items go to `Library/` too. `--no-albums` skips the album folders.
- `--shared` also exports the albums and libraries other people share with you, read-only, under `Shared/` (see
  "Shared albums and share links" below).
- Run it again later: only new items are downloaded (the list of what is there is in `.cipherfilm-export/` inside the
  folder), and a download that stopped continues at its last whole part (only under the same item key: parts from
  another key for the same item are downloaded again). A file you deleted from the folder is
  written again.
- Nothing in the folder is ever overwritten or deleted. Items you delete in the app stay in the export; a date you
  change in the app does not move a file that was already exported; a renamed album gets a new folder.
- Every file is checked as it is decrypted: each part against your keys, the whole against the checksum in its
  metadata. A file goes into place only when all of it passed. Anything that doesn't authenticate is not written and
  is listed by item id at the end (exit code 1); everything else is exported.
- A folder belongs to one account on one server; exporting another account into it is refused.

What a hostile server can and can't do to an export: it can leave items out, or hand out an older version of an item's
metadata (`cipherfilm-decrypt` doesn't check that either). It can't make the tool write outside
`--out`, write through a link placed in the folder, use more than a few hundred MB of memory, or accept content that
doesn't authenticate under your keys. One exception is built into the format (docs/CRYPTO.md §3): items from the
phone's background backup carry keys sealed to your account's public key, and anyone with that key, the server
included, could add an item of that kind. The apps show such items too.

`make upload-test` runs the unit tests (also the hostile-server cases), `make cli-e2e` imports and exports end to end
against a throwaway local server (Docker only), `make upload-e2e` tests the import on a Mac with real HEIC and video.

## Motion photos and Live Photos

How the apps store them is in docs/MOTION.md; the tools follow it:

- `cipherfilm import` looks in every JPEG and HEIC for an appended video (Google's and Samsung's motion photos). One
  that checks out as an MP4 is taken out and uploaded as its own video item, `<photo name>.mp4`, linked to the photo;
  the photo itself is uploaded unchanged, video and all. An Apple Live Photo's photo and MOV, both in the folder, are
  uploaded as two linked items: matched by Apple's content identifier, else by the same base name in the same folder
  with capture times at most 1 second apart (a video longer than 15 seconds never counts). If the video can't be
  uploaded, the photo is uploaded without the link (a failed MOV is listed and retried on the next run). A run that
  stops halfway continues without sending either part twice.
- `cipherfilm export` writes a Live Photo's MOV next to its photo under the photo's name (`IMG_1234.HEIC`,
  `IMG_1234.MOV`), as an iPhone exports them. A motion photo's extracted video is not written: it is inside the photo's
  file. A video whose photo isn't in the export, or doesn't name it, is exported like any other.
  `--shared` does the same in each shared album or library; where a share gives out only a motion photo's preview,
  its extracted video is written next to it (`PXL_1.MP.jpg`, `PXL_1.MP.mp4`), as nothing else holds it.
- `cipherfilm-decrypt` restores every item, the extracted videos too, and puts a Live Photo's MOV next to its photo
  under the photo's name like the export.

## Shared albums and share links

By default both tools export what is **your own**, as before sharing existed (docs/SHARING.md §7.4):

- Your photos, wherever they are shared: in `Library/` as always. An album of yours that you share is an album folder
  under `Albums/` with **your** photos in it; photos other people added to it are theirs and are not exported.
- Albums and libraries other people share with you are exported only with `cipherfilm export --shared` (below).
  Photos you shared by link only (a selection) are in `Library/` anyway.
- `cipherfilm import` adds to your library only, never to a shared album. Add the photos to a shared album in the app
  afterwards.
- The database of a backup holds the sharing tables too (`shares`, `share_items`, `share_links` and others);
  `cipherfilm-decrypt` reads around them, and restoring a backup restores them with the rest.

The `cipherfilm` tool carries the sharing formats (`tools/cmd/cipherfilm/share.go`, used by `export --shared`): it opens a
grant, a shared album's key, its photos' keys and name, a link's keys and its owner copy (the 73-byte and the 105-byte
form), and checks a roster and its hybrid signature (Ed25519 and ML-DSA-44), byte for byte against the web's test
vectors (`tools/decrypt/testdata/sharing.json`), the partner share of a shared library (kind 3, always view only, no
links) included.

### Exporting what others share with you (`--shared`)

```bash
./cipherfilm-darwin-arm64 export --server https://photos.example.com --email you@example.org --out ~/Pictures/Cipherfilm --shared
```

After your own library, every album and library other people share with you (that you accepted) goes into a folder
of its own under `Shared/`: `Shared/<album name>/`, a shared library as `Shared/<owner's e-mail> library/`. It is a
copy to read: the tool never adds, removes or changes anything in a share.

- A share is exported only when it checks out as the apps check it (docs/SHARING.md §2.7): the owner's identity
  statement and signed roster verify, the roster names you with your own key, and the owner's key is the one your
  account pinned (its encrypted contacts list, §2.6, which your apps keep: an owner you never accepted a share from
  in an app is refused, and so is a key other than the pinned one or one removed since; a changed key is reported, as
  the apps ask you to Verify encryption again). The roster is never older than the newest your apps or this export
  folder saw. A contacts list that doesn't open, is older than one this folder saw, or is missing (an account with
  shares always has one) stops the shared export. This folder also keeps its own copy of the owners' keys and the
  rosters' numbers in `.cipherfilm-export/shared.json`, as a further check. Every photo must open under the share's key.
- Originals where the share hands them out; where it doesn't (a photo with a place shared without places, a video
  shared as a still), the preview, as `<name>.jpg`. Dates and places are the share's copy of the details, never more.
- Your own photos in a share are skipped: they are in `Library/` already.
- Run it again: only new photos are downloaded (`.cipherfilm-export/shared-done.jsonl`). A renamed album keeps the
  folder it was first exported into; photos that left a share stay in the export, as for your library.
- Not exported: photos other people added to **your own** shared albums, and `cipherfilm-decrypt` has no `--shared`
  (a backup holds no member's keys).

## Getting your photos back without a server

If the server or its container is gone, your data is still enough. `cipherfilm-decrypt` is a separate, self-contained
program (no network, no Docker, none of the app's or the server's code) that restores the original files straight from
the data folder.

**Download it now and keep the binary next to your data and your backups.** You can build it again at any time with Go
1.27 or newer: `cd tools && go build ./cmd/cipherfilm-decrypt` (gives `cipherfilm-decrypt`, for this computer).

```bash
./cipherfilm-decrypt-darwin-arm64 --list DATA_FOLDER                                  # accounts in it, needs no password
./cipherfilm-decrypt-darwin-arm64 --email you@example.org --out ~/Pictures/restored DATA_FOLDER
```

`DATA_FOLDER` can be any of these; **no backup step is needed**:
- the live data folder of an instance (it holds `app.db`, `app.db-wal` and `blobs/`), for example `deploy/mac-local` setups keep it in `data/`;
- a copy of the whole Docker volume;
- an extracted backup (`tar -xf cipherfilm-....tar -C restore-me`, then `restore-me`), which holds `backup/app.db` and `blobs/`.

If a folder holds both a live database and an older snapshot in `backup/`, the newer one is used.

- It asks for your password (nothing is shown). Lost it? Add `--recovery` and type your 24-word recovery key.
- Originals come back unchanged under `Library/<year>/<year-month>/`, deleted items under `Trash/`, and your albums as
  folders of links under `Albums/`. File dates are set to the capture date. Archived items and the locked folder's
  come back under `Library/` with the rest.
- `--verify` checks that everything decrypts without writing any files. Damaged or altered files are reported by name,
  and everything else is still restored.
- It reads the data but never changes it. The database is copied to a temporary folder first. If the app is running and
  someone uploads at that moment, the very last upload can be missing; stop the app first for a complete picture.
- A hostile folder cannot make it write outside `--out`, but a tampered database can still hide or move items: it
  decrypts what the keys authenticate and nothing else. `--out` must lie outside the data folder (a folder inside it
  is refused, also by way of a link), no folder link inside `--out` is followed, and nothing already in `--out` is
  replaced: a name that is taken gets the item id's start added. A name in the Windows 8.3 short form (such as
  `IMG_00~1.JPG`), which could stand for another restored file on Windows or on a FAT drive, gets it too.

## Run it on your Mac (OrbStack)

`deploy/mac-local/` is a ready-made setup for one instance on your own Mac at `https://fotocrypt.orb.local`, reachable
only from that Mac: a `compose.yaml` (hardened, data in a `data/` folder next to it), a `fotocrypt.sh` helper
(`start`, `stop`, `restart`, `status`, `logs`, `open`, `token`, `backup`, `restore`, `update`, `list`, `export`) and a
German `LIES-MICH.md`. Create a folder, copy the three files in, make the folders `backups/`, `image/` and `tools/`
next to them, put the release's decrypt tool into `tools/` as `fotocrypt-decrypt-mac-arm64` (Apple silicon) or
`fotocrypt-decrypt-mac-intel` (for `list` and `export`), build the image once (`docker build -t fotocrypt:local .` in
the project) and run `./fotocrypt.sh start`. `./fotocrypt.sh token` writes the first-account token from the container
log into `SETUP-TOKEN.txt`.
Moving to a server later is a backup, a copy and `scripts/restore.sh`: step by step in [docs/MIGRATION.md](MIGRATION.md).
