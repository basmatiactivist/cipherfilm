# Cipherfilm for macOS

A native app (Swift, SwiftUI) for Apple silicon Macs with macOS 15 or later. It does what the Android app does and three
things only a computer that is on all day does well: it keeps a decrypted copy of the library in a folder, uploads new
files from folders it watches (and imports WebDAV folders), and does the search and face work for the whole library in the background. Source and
build notes: `mac/README.md`.

## What it does

- **Sign in and unlock** against your own server, like the web app. Which server (and which account) is always shown:
  on the sign-in and unlock screens, under the brand in the sidebar, and in the menu bar. The master key lives in
  memory only; after a restart the session stays and only the password (or Touch ID) is asked for again. **Lock**
  (⌃⌘L, the toolbar, the menu bar) forgets the keys and everything decrypted. "Lock when this Mac sleeps or its screen
  locks" (Settings › General, on by default) does the same on its own. "Stay unlocked while an import or export runs"
  (off by default) lets a long WebDAV import or export finish first: a screen that turns off or locks then locks the
  library once the work is done (not at all if the screen is unlocked before), and the Mac doesn't idle-sleep
  meanwhile; real sleep (the lid, Apple menu › Sleep) still locks at once. Settings › About shows the app's and the server's
  version.
- **Unlock with Touch ID** (Settings › Security, off by default): a P-256 key in the Mac's Secure Enclave, usable only
  after a Touch ID check with the fingerprints enrolled at that moment, locks a copy of the master key (ECDH with a
  one-time key, HKDF-SHA256, ChaCha20-Poly1305 bound to the account). The key never leaves the chip; the account
  folder holds only its wrapped handle and the locked copy (`touchid.json`). Adding a fingerprint makes it unusable
  (the app then asks for the password and turns it off); sign-out deletes it. The password always works.
- **Library:** timeline by capture day in justified rows (the web app's layout), a year scrubber on the right edge and
  "Go to date" (⌘J), favorites, videos, albums, trash with restore and "delete forever". A click opens the
  viewer; a long press starts selecting, and while something is selected a click adds or removes (⌘ and ⇧ work as
  usual, ⌘A selects all, Esc ends it). ⌫ moves the selection to the trash. A person's and an album's page have "Select
  All" for acting on all their photos at once (album, share, save, favorite, trash). The list is decrypted on all
  cores, so a large library opens quickly; the encrypted list is cached, so a restart shows it at once.
- **Archive and locked folder** (menu Photo, or right-click): Archive takes photos and videos out of Photos and On
  this day without deleting them; they stay in search, albums, people, the map and favorites, and the Archive view in
  the sidebar lists them with Unarchive. "Move to Locked Folder" hides them everywhere else. The Locked Folder asks
  every time it opens, also while the library is unlocked: Touch ID where this Mac has a sensor with a finger set up,
  else the account password, checked on this Mac only. Its pictures are never cached on disk and leave memory when
  the folder is left or the app locks; deleting there deletes for good. Which folder an item is in is written inside
  its encrypted metadata (`CipherfilmCore/Folders.swift`, docs/EDITING.md).
- **On this day:** above Photos, a card for each earlier year with photos from within three days of today's date
  (`CipherfilmCore/Memories.swift`, the same rules as the web and Android apps in `web/src/memories/memories.ts`); a
  click opens that year's photos in the viewer. Picked on the Mac from the decrypted dates; Settings › General ›
  Memories turns it off on this Mac.
- **Trips and year recaps:** suggested trips under Albums, saved as an album with "Save as Album"; "Your years" under
  On this day opens a year in review (`CipherfilmCore/Trips.swift` and `Recap.swift`, the same rules as
  `web/src/memories/trips.ts` and `recap.ts`, checked against the same fixture; [MEMORIES.md](MEMORIES.md)). Kept in
  memory only and forgotten at a lock; the same Memories setting turns them off.
- **Map:** photos where they were taken, clustered on a base map, opening on the region with the most photos, with
  "Photos in This Area" listing those in view; a photo's details name its place and, after "Show Map", show a small map
  of its spot. Off until turned on; Settings › General › Map turns it off. What the map server sees: docs/MAP.md.
- **Devices** (Settings › Security): where the account is signed in, with Sign Out for one device and Sign Out All
  Other Devices…; a device signed out this way deletes what it keeps of the library the next time it reaches the
  server. "Sign out devices not used for" 7, 14 or 30 days signs out unused devices the same way; "Sign Out Unused
  Devices Now…" says how many that is and, after asking, ends them at once (never this Mac).
- **Storage and backup** (Settings › Account): what the library takes on the server against the limit, split by kind,
  and when each signed-in device last uploaded, with a warning when a phone seems to have stopped backing up. The
  device list is folded to this Mac, stuck backups and the latest uploaders, with "Show … more devices" for the
  rest. The Mac reports the newest upload it knows from its watched folders once per session, for a device signed in
  before the server recorded upload times.
- **Shortcuts** (menu Photo; they act on the photo in the viewer, else on the selection): ⇧⌘F favorite, ⌃⌘A add to
  album, ⇧⌘N new album with the selection, ⇧⌘S share, ⇧⌘E save originals, ⌘K photos like this one, ⌘J go to date,
  ⌘⌫ move to trash, ⌘U upload, ⌃⌘L lock, ⌘, settings (also at the bottom of the sidebar). Archive and Move to Locked
  Folder are in the same menu, without a shortcut. In the viewer also F, I, ⌫, ← →, Esc.
- **Taking photos out:** drag them into the Finder, Mail or any app, or right-click › Share…. The originals are
  decrypted into a private folder in the app's caches only when asked for, and that folder is emptied at every lock,
  sign-out, start and quit, and 15 minutes after a copy was made. "Save Original…" writes them where you choose.
- **Viewer:** takes the whole window. The preview at once, the original when it has arrived (HEIC, RAW: whatever
  macOS reads); pinch or double click to zoom, drag to pan; ← →, a filmstrip of the neighbours; quick actions for
  favorite (F), album, share (⇧⌘S), save (⇧⌘E), photos like this one and trash (⌫). The info column (I) lists every
  face found in the photo: named people (a click shows all their photos), "Unknown" faces with "Add Name" right there
  (a name someone already has joins them). Videos play while they download: the
  player asks for byte ranges, and the app answers from the 4 MiB segments, decrypted in memory. Nothing decrypted is
  written to disk.
- **Upload:** drop files or folders on the window (also photos dragged out of the Photos app or a browser: they hand
  over only a temporary copy, which is copied into the app's inbox first and deleted once uploaded), or ⌘U. Four files
  go up at a time, read, encrypted and thumbnailed off the main thread. Encrypted on the Mac, exactly in the web format. The
  uploads panel (click the upload line at the bottom of the sidebar) shows every file with its progress or why it
  failed, with Retry, Retry Failed, Pause and Resume. The queue (file paths only) is saved in the account folder: after
  a quit, restart or lock it goes on once the library is unlocked; a file cut off midway starts again (the server
  drops the unfinished one). The same file is never queued twice.
- **Search and people:** one box mixes filters and content, such as "dog beach May 2025 Anna Rome": names, years,
  months and date ranges (English and German), places where photos were taken, "favorites", "videos" and
  "screenshots" become chips that can be removed, and the words left are searched for in file names, cameras, the text
  in photos and what the photos show (`CipherfilmCore/QueryParser.swift`, the port of the web's parser, tested with the
  same cases; docs/SEARCH.md "Combined search"). Only close matches are results; the rest wait under "More similar
  photos". "Text in photos" (Settings › Search & People, its own download of about 10 MB, asked first) lets the
  indexing Mac read the text in photos into their encrypted index entries; older photos are read in the background, a
  few at a time. "Photos like this one"; people with naming, "same person
  as", "not this person", hiding. The same models, preprocessing, index format and people document as Android
  (docs/SEARCH.md), so the phone and the Mac share one index. A person's page shows their faces: click to pick, then
  drag onto another person or use Move to (also "New Person…"). A face given to someone stays with them even where
  the automatic grouping put it with someone else (on the Mac; the phone still follows only the grouping there).
- **Notifications** when an upload, a watched-folder run, the first export or the first full index finishes: how many,
  never names. Settings › Notifications turns them off.
- **Administration** (Settings › Administration, shown to administrators only): the web's
  admin area. People with their usage and last sign-in, invites (copy or share the link, revoke), storage limits and
  the default one, making someone an administrator or a regular user, disabling, enabling and deleting accounts,
  turning off someone's two-step sign-in, the explicit-search permission, the server's state with the off-site backup
  report, storage (the server's total and free disk space and, per account, the same overview as under Account), and
  the activity log. Deleting, disabling, role changes and turning off two-step sign-in ask first. The
  server checks every request (`CipherfilmCore/Admin.swift` sends exactly the web's).

## Two-step sign-in

Settings › Security turns on two-step sign-in with an authenticator app ("Open in Password Manager or Authenticator
App" hands the account to macOS's own password manager or another app registered for `otpauth:`; the key and recovery codes are copied as
concealed and cleared after a minute) or a passkey, lists the passkeys and removes them. A Mac app can only use
passkeys of web names fixed when Apple signs it (Associated Domains), which can't name every self-hosted server, and
the hardware-key provider of AuthenticationServices was not used for the same reason; so passkeys are made and used in
the default browser: the app opens the server's `/passkey` page in a sign-in window (`ASWebAuthenticationSession`) and
takes the answer back. That works with iCloud Keychain, password managers and security keys alike.

Settings › Security also has **Sign In with Passkey**, a list apart from two-step sign-in's passkeys: "Add a sign-in
passkey" (password, and a second step while two-step sign-in is on) makes a passkey that later signs in and unlocks
the library without the password, from "Sign In with Passkey" on the sign-in screen. It runs in the same browser window
and needs a passkey provider with PRF support; the browser asks twice when adding one (create, then confirm). Removing
one needs no proof. How the copy of the key is kept: docs/CRYPTO.md; what it means for whoever can use the passkey:
docs/THREAT_MODEL.md, "Sign-in passkeys".

## Working with the window closed

After the first unlock the app asks whether to stay in the menu bar and open at login (macOS's own login items,
`SMAppService`). With the window closed the Dock icon goes away and a lock icon in the menu bar shows what runs.
Settings › General changes both any time. With "keep running" on, ⌘Q and closing the window leave Cipherfilm in the
menu bar; it ends only with the power button in its menu-bar panel (and when you log out or shut down).

Indexing is resumable: each photo's result is stored on the server as soon as it is made, so after a quit, restart or
lock only the one or two photos that were in progress are looked at again.

What needs what:

| Work | Needs | While locked |
|---|---|---|
| Watched folders | the session (cookie) and the account's public key, pinned when turned on | keeps working |
| WebDAV import | the session, the pinned public key and the WebDAV password (keychain) | stops; goes on at the next unlock |
| Continuous export | the master key (it decrypts) | waits for unlock |
| Search indexing | the master key (it decrypts previews) | waits for unlock; files from watched folders are indexed from the file at upload |
| Security notifications | the session (cookie); notices aren't encrypted | checked every 5 minutes (live updates while unlocked) |

Security notices (a new sign-in to your account elsewhere, two-step sign-in turned off or changed, recovery codes or a
new recovery key made, the password used for a sign-in that wasn't finished) collect behind the bell in the toolbar,
next to Lock. Its badge
marks notices newer than the newest the list has shown on this Mac (remembered per account); opening the list marks
them all read. Each entry says what happened, on which device and when, with a button to what to check (Review
Devices, Two-Step Sign-In); each can be removed, or all at once with Remove All. A sign-in notice removed here is
removed on every device; a change to two-step sign-in or a new recovery key only on this Mac.

While the window isn't in front, a new notice also shows as a macOS notification, each once. The title says only what happened ("New sign-in to
Cipherfilm"); the text names the device and the time, and macOS hides it where it hides previews. A click opens
Settings › Security; Settings › Notifications turns them off. There is no push service: nothing arrives while the app isn't running.

After a restart (or Open at Login) the library is locked until you unlock it once. There is deliberately no
"remember the password"; with Touch ID unlock that is one touch.

## Export

Settings › Export, choose an empty folder (or one this account exported to before; a hidden `.cipherfilm-export` file
marks it). The folder gets a decrypted copy of the library, dated like the photos.

- **Keep up to date** (on by default): the export runs on its own whenever the library is unlocked, also with the
  window closed: new items from any device arrive within a couple of minutes (the library is refreshed every two
  minutes and after every upload), deleted ones leave. Off: nothing happens until **Export Now**.
- **Folders:** by year and month (`<year>/<year-month>/<name>`), or by album (`<album>/<name>`; a photo in several
  albums goes into the first one only, photos in no album into `Not in an album/<year>/<year-month>/`).
- **What:** everything, favorites only, or chosen albums.

No duplicates, by design:

- each item is written once; the app remembers what it wrote and where (`export.json`);
- the same photo uploaded twice (same name and size) becomes one file;
- a file already at the right place with the same name and size (a folder exported to before, a lost list) is adopted,
  not copied again; there are no "name (2)" copies of the same photo. Two different photos with the same name in one
  folder are the only reason for a "(2)";
- changing the folders (by month ⇄ by album, an album change) moves the existing files instead of writing new ones.

How changes are handled, so that the export can never destroy anything you did not delete yourself:

- **Moved to the trash or deleted in the library, or no longer chosen:** the exported copy is moved to the **macOS
  Trash**, where you can put it back, but only if it is still unchanged at its place (same size and modification
  date as written) and no other item shares it. A copy you edited stays. This can be turned off.
- **Restored from the trash:** exported again.
- **Renamed, moved or deleted by you inside the folder:** left as it is. The app does not write it again by itself, so
  reorganising the folder is safe. "Export Missing Files Again" restores what is gone.
- **Nothing in the folder goes back into the library.** The export is one way. To upload, use watched folders
  (pointing one at the export folder would only find duplicates, which are skipped).
- **Names in the library don't change** (no client can rename an item), so there are no renames to follow from that
  side.
- **Signing out** asks whether the exported copies should go to the Trash too (unchanged files only). By default they
  stay: they are your files in your folder.

The exported files are not encrypted. Anyone who can read that folder (or its backups) can see the photos. Put it on
an encrypted volume (FileVault is on by default on modern Macs) if that matters. While the library is locked the
export waits; with Touch ID unlock, one touch after a restart is enough.

## Watched folders

Settings › Import › Watched folders: add folders and choose whether files already in them count ("Only files added from now
on") or are uploaded too. New photos and videos are uploaded seconds after they appear (FSEvents), and every ten
minutes a full pass catches anything missed. A file that is still being written waits for the next pass.

Like the Android backup, this needs no master key: each new item key is sealed to the account's public key (format in
docs/CRYPTO.md §3, version 2), pinned when the feature is turned on after checking it against the private key. So it
works while the library is locked, and it can add photos but not read any. Skipped: files the library already has
(same name and size, refreshed whenever the library is unlocked), files it uploaded before, hidden files, and the
insides of packages (such as a Photos library). A file that fails three times is skipped and listed in Settings.

## Settings

Laid out like the system's own settings windows: a toolbar of panes (General, Account, Security, Search & People,
Import, Export, Notifications, Administration for administrators, About), each a compact form with its labels
right-aligned in a column and the controls and a line of help beside them, at one width; the window takes each pane's
height (the ones with lists scroll past about 560 points). The last pane chosen opens again. Watched folders and WebDAV
folders are both under Import; Touch ID, two-step sign-in and devices under Security; the account, storage and backup
under Account; versions and credits under About. A debug build writes a picture of every pane with
`CF_AUTOTEST=1 CF_SIGNIN_ONLY=1 CF_SETTINGS_SHOTS=1 CF_SNAPSHOTS=<folder>` (see mac/README.md).

## Import from a WebDAV folder

Settings › Import › Add WebDAV Folder…: any WebDAV folder (a network drive, a NAS, a cloud drive that speaks WebDAV) as a
source, with its address, user name and password, imported **once** or **kept importing** (new files every 15 minutes,
hour, 6 hours or day, and at every unlock; "Only files added from now on" counts what is there now as done). Several
folders can be added; Test Connection lists the folder and says how many files it would import. Each folder shows its
progress (files, bytes, speed, the files in progress), can be paused, imported again ("Import Now") and removed;
files that failed three times are listed with the reason and Retry Failed tries them again. Items go straight into the
timeline.

- **Only the folder itself.** One `PROPFIND` with `Depth: 1`; subfolders are counted and left alone, hidden files
  skipped. The types the upload tool takes are imported (JPEG, PNG, WebP, HEIC/HEIF, GIF, DNG, MP4, MOV, M4V); other
  files are listed as skipped.
- **Streamed, not downloaded.** A file is read from the server by HTTP Range requests, 4 MiB at a time, encrypted and
  uploaded segment by segment (one segment being read and at most two on the way per file), so the folder is never
  copied to the Mac. A photo up to 48 MB is read once into memory (it is decoded whole for its thumbnail anyway) and
  encrypted from there. A video's thumbnail, size, duration, date and place come from AVFoundation reading through
  the same Range requests (its moov box, at the start or the end, and one frame; at most 64 MB), the place also from
  the moov box directly like a local file. Only a photo over 48 MB, or any file from a server that sends no parts of
  files, goes through a temporary file in the app's private caches (`~/Library/Caches/app.cipherfilm.mac/webdav/`),
  one folder per file, deleted as soon as it is uploaded or fails; the folder is emptied at every stop. These copies
  together stay within a budget (4 GB, or a tenth of the free space when that is less): past it, large files take
  turns, but one file always may, so a video of any size (up to the server's 8 GB per file) still imports. Before each
  copy at least 2 GB must stay free; otherwise the import stops with "Not enough free space on this Mac" and goes on
  by itself a few minutes later. Streamed files take nothing from the budget, so the usual case runs as before.
- **Fast.** Three files at a time by default (like the upload tool; Settings › Import, 1 to 6), each with its parts
  in flight while the next is read. Measured with `mac/scripts/webdav-e2e.sh` (below).
- **Resumes, never twice.** Each folder keeps a log of the files it imported (name, size, ETag, modification time;
  `webdav/<id>.log` in the account's folder, one line per file, so a folder of any size costs one small write per
  file). A file counts as done while its name and size and its ETag or modification time match; a file replaced by
  another of the same name is imported as a new one. Files the library already has (same name and size, like the
  watched folders) are skipped, except ones the locked folder has: those are read like new files and dropped, and Test
  Connection doesn't count them. A stop (lock, sleep, pause, quit, a server that can't be reached) discards the file in
  progress on the server, and the next pass starts with it.
- **Metadata as for a local file.** Capture time, size, camera and place from EXIF or the video's own metadata;
  without a date of its own, the server's modification time (`getlastmodified`). The original name and size, the
  SHA-256 of the original and thumbnails and previews made the same way as for a file on the Mac.
- **Only while unlocked.** A lock (also the one at sleep), sleep itself and sign-out stop it at once; nothing more is
  read or decrypted after. The new items' keys are sealed to the account's public key, pinned when the first folder
  is added (like the watched folders). Not indexed for search at upload: the indexing device indexes them from their
  previews.
- **Addresses.** `https://` only, with macOS's own certificate check (there is no "trust anyway"). `http://` is
  accepted only for this Mac and private network addresses (10/8, 172.16/12, 192.168/16, 100.64/10 as tailnets use,
  link-local, unique-local IPv6, `.local`, `.lan`, `.home.arpa`, `.internal`, names without a dot), with a warning that
  the password and photos then cross the network unencrypted. No user name or password inside the address; redirects
  only within the same server and scheme.

Security: the password is kept in the login keychain, readable by this app only (Keychain.swift), never logged, and
answered only to the folder's own server's challenge (Basic or Digest), held in the import's memory while it runs. The
WebDAV server sees this Mac list the folder and read files, nothing more (no writes, no cookies, no cache). Since files
the library already has are skipped, the files the Mac never reads tell the WebDAV server which of them are already in
the library; files the locked folder has are read like new ones and then dropped, so it can't tell those. The
Cipherfilm server sees new encrypted items like any upload; the folder's address, user name and file names never
reach it (the names only inside the encrypted metadata). Sign-out, and a sign-out from another device, delete the
account's WebDAV passwords and logs; removing a folder deletes its password and log (what it imported stays).

End-to-end test: `mac/scripts/webdav-e2e.sh` starts a throwaway Cipherfilm (tools/upload/e2e/compose.yaml) and a local
WebDAV server (`rclone serve webdav`) with a few hundred drawn photos, the upload tool's samples, a subfolder, a text
file and a large video with its moov box at the end, imports it with an interruption and a resume, checks dedupe, the
metadata, thumbnails and previews (like the web app), and restores the video with cipherfilm-decrypt; it reports the
peak temporary disk use, the peak memory and the throughput, and deletes everything afterwards. A WebDAV server with
a self-signed certificate is refused.

Measured on an M-series Mac, both servers on the same Mac (so the network is no limit), three files at a time: 300
drawn photos (about 0.4 MB each), the samples and a 569 MB two-minute video, 680 MB in all. After an interruption
after 40 files, the resume imported the other 266 files (666 MB) in 6.3 s, about 106 MB/s or 42 files a second. It
read 0.3% more from the WebDAV server than the files' size (the video probe and metadata reads); the temporary folder
stayed empty (0 MB at its peak), and the test process peaked at 140 MB of memory (126 MB above its start). Over a real
network the speed is that of the slower of the two connections.

Limits: flat folders only; a file interrupted mid-way starts over (its finished parts are not kept on the server);
the server's listing is read whole (a folder of 100,000 files is a few tens of MB of XML); no file-name dates (a
photo without EXIF and a server without modification times gets the time of the import).

## Speed

- **Thumbnails** come in batches: the tiles on screen ask within a few milliseconds of each other and get up to 100
  thumbnails in one request (`POST /api/items/thumbs`; 80 took 37 ms on the test server), decoded off the main
  thread. The newest 400 are fetched ahead as soon as the library opens, whatever folder they are in (locked ones are
  dropped, never kept), and the encrypted thumbnails of the others stay in the cache folder, so a restart shows them
  without the network. Against a server without the batch endpoint the app falls back
  to one request each.
- **Search indexing:** the models take about 65 ms a photo on an M-series Mac. Six photos are in flight at once, since
  downloading the preview is the slow part; people and open search results are worked out again at most every few
  seconds while it runs, not after every photo. It runs on battery too ("Also while on battery" in Settings › Search &
  People turns that off).

## Search on the Mac

Off until turned on (the question after the first unlock, or Settings › Search & People). After the question about the
download (what, how big, where from; docs/MODELS.md "Asked first") the Mac downloads the models once from Hugging Face, at the pinned URLs in `server/models.json` (648 MB with faces, checked against the same sizes and
SHA-256 values as the phone; no cookie or other app header goes along, docs/MODELS.md), fetches the entries
other devices made, and indexes every photo and video that has none, six at a time at low priority, also on battery
(Settings › Search & People can limit it to power). Entries are sealed to the account's public key and stored on the
server, so each photo is analysed once for all devices. The download has no overall time limit (a slow tailnet relay
may bring a few hundred KB/s); a minute without a byte counts as a drop. Each file goes to `<name>.part` first and
a drop, or quitting, resumes it with HTTP Range; drops and stalls are retried with backoff (2 s up to a minute) until
the download is done, never given up. Search & People and the sidebar show the bytes, the speed and the time left, or
why it is waiting ("The connection to the model download site dropped. Trying again in 4 s").

Errors say what happened, not a generic "Can't connect": a request that pauses for a minute is "The server is slow to
answer", a dropped connection, no network, a server that refuses the connection, an unknown name, an untrusted
certificate, or the status the server or a proxy answered ("The server answered 404 (not found; the server may be
older than this app)"). Search adds the step that failed ("Fetching the index from the server: …") and tries again by
itself. JSON requests allow a one-minute pause (it was 20 s): over a relayed tailnet a model download can hold a small
request back that long, which read as "Can't connect to the server" while the server was fine. Every size the app shows (the first-unlock question,
Settings) is worked out from the files missing on this Mac: 648 MB with faces, 609 MB without, 258 MB for a Mac that
only reads (text model and tokenizer); "already on this Mac" when nothing is missing.

The models run with ONNX Runtime on the CPU in fp32, as on the phone. The preprocessing follows `Vision.kt` (JPEG
decoded as stored, centre crop and Pillow's bicubic resize to 224 with CLIP's mean and std for the image model, as in
its Python reference, `mac/scripts/laion-reference.py`; letterbox and BGR for YuNet, the least-squares similarity warp onto ArcFace's points for SFace). Checked
against entries the Android app wrote for the same photos on the test server (with MobileCLIP, before one model):
image vectors agreed with cosine ≥ 0.998 (23 photos and videos), every face is found with the same box (±0.005), and
face vectors agree with cosine 0.95–0.997 (the same person is above 0.5); LAION's image and text vectors match the
Python reference with cosine ≥ 0.9999. `MODEL_TAG` is the same, so neither device redoes the other's work.

**One device indexes** (docs/SEARCH.md, 1.9.0): per account one device computes the entries, the others only read
them. The Mac sends `X-CF-Device: <computer name> (Mac app)` with every request (the device list shows it; ASCII only, other characters of the name are left out) and reads
`session_id` and `indexer` from `/api/me`: it indexes when `indexer` is empty or this session, otherwise it only reads.
A reading Mac keeps just the model's text encoder and the tokenizer (its image and face models are deleted), computes
nothing (also not for files from watched folders), and fetches what the indexing device adds about once a minute. A
write refused with 409 `not_indexer` turns indexing off at once. Settings › Search & People shows "This Mac indexes
your photos" or "Indexed by <device>, last seen …" with "Index on This Mac Instead" (`PUT /api/me/indexer`, then the
image models are downloaded and the library indexed); turning search off gives the role up (`DELETE /api/me/indexer`).
Entries are read for the model's family (`GET /api/index?model=laionb32`) and cached (`index-laionb32.json`).

Search by what is in a photo ranks every photo with an entry, best match first; only the close matches are results (and counted), the rest show under "More similar photos", or at once after "No close matches" when nothing is close (docs/SEARCH.md "Close matches"), 200 at a time (more as the end of the results comes into view).
People, places, dates, favorites, videos and screenshots in the query narrow that ranking; of the words left, a file
name or camera containing them comes first, then photos taken at a place of that name, then photos with those words
in them (text in photos), then what the photos show (`SearchEngine.search`).

**One model, explicit content** (docs/SEARCH.md "One model", "Explicit content"): the Mac indexes and searches with
LAION's ViT-B/32 only. Files explicit search downloaded before (`nsfw-laion-b32-*`) are moved to the new names, and
MobileCLIP's files are deleted, when the model folder is opened. The indexing Mac makes the new entries for photos
that only have MobileCLIP's: it reads those once (`?model=mcs2`, cached as `index-mcs2.json`), puts their faces into
the new entries (only the image model runs, the people document's names stay), and once every photo has its new entry
deletes what is left (`DELETE /api/index?model=mcs2`). Search leaves out photos that look explicit and finds nothing
for explicit words (`Explicit.swift`, the scores kept per row in `SearchIndex.swift`), unless an admin allowed explicit
search (`user.nsfw`) and the person turned it on in Settings › Search & People (`explicit: true` in the encrypted people
document, for all their devices). The switch changes only that: nothing is downloaded, indexed again or deleted. The
Mac checks the choice and the permission about once a minute while idle. Every entry is stored with its model tag in
the clear (`model`); the server takes only the current model's.
Checked against `mac/scripts/laion-reference.py` (ONNX Runtime 1.31.1): text vectors cosine 1.0, image vectors ≥ 0.990
on 8 images of different sizes and shapes (the lowest is the difference between Apple's and Pillow's JPEG decoders;
the same picture decoded by both gives that cosine in Python alone). About 50 ms a photo with faces on an M-series Mac.

## Sign-out

Deletes everything the Mac keeps for the account: settings, the export's, watched folders' and WebDAV import's
bookkeeping, the WebDAV passwords in the keychain, the encrypted cache (item list, thumbnails, previews, index entries) and the session cookie. The search models stay; they
hold nothing of anyone. Exported copies stay unless you choose otherwise (see above).

The same happens when the server ends the session (signed out from another device in Account › Devices, a password
change, recovery or an admin turning the account off, or not used for the 7, 14 or 30 days chosen under Devices):
the first request that gets 401 forgets the account
here, and so does the next start if it happened while the app was closed. Unlocking asks the server first (at most 4
seconds; offline it unlocks as before), so a Mac signed out elsewhere never shows its cached library again, and while
locked it checks every 5 minutes. Exported copies stay.

## Deleting the account

Settings › Account › Delete Account…: after the password the server deletes the account with all its photos, videos,
albums, people and search data and signs out every device; this Mac then forgets everything it keeps for the account,
as at sign-out. Exported copies stay. The only active administrator must make someone else an administrator first.

## Where things are

- `~/Library/Application Support/app.cipherfilm.mac/accounts/<user id>/`: settings, `export.json`, `watch.json`,
  `known.json` (name-and-size fingerprints, BLAKE2b, like Android's), `webdav/<id>.log` (what each WebDAV folder
  imported), `last-upload.json` (the session the last upload time was sent for).
- Login keychain, service `app.cipherfilm.mac.webdav.<user id>`: the WebDAV passwords, one item per folder.
- `~/Library/Caches/app.cipherfilm.mac/webdav/`: a WebDAV file in progress, only for photos over 48 MB or servers
  without Range requests; deleted right away.
- `~/Library/Application Support/app.cipherfilm.mac/models/`: the search models.
- `~/Library/Caches/app.cipherfilm.mac/cf-ct/<user id>/`: the server's ciphertext (opens only with the master key).
- `~/Library/HTTPStorages/app.cipherfilm.mac`: the session cookie.

## Not yet

- Signed and notarised builds: CI builds an unsigned (ad hoc) app until a Developer ID certificate is set up as a
  secret; Gatekeeper asks before opening it.
- Apple silicon only: Microsoft ships ONNX Runtime for macOS on arm64 only.
- Sharing, editing (edits made in the web or Android app are shown), duplicates and similar photos.
