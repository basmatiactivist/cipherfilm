# Editing

Simple, non-destructive editing: turn a photo by quarter turns, crop it (free or in a common shape), and change when and
where a photo or video was taken. Available in the web app (lightbox › Edit, key `E`) and the Android app (viewer ›
Edit). Several selected photos can also be made into a new collage or animation (below).

## The original is never changed

The encrypted original on the server stays exactly as uploaded. What was done is stored in the item's encrypted
metadata (`meta_enc`), which only the person's devices can read, and goes up through the same
`PUT /api/items/{id}/meta` as every other metadata change; the other devices pick it up with the change list.

| field | what it holds |
|---|---|
| `edit` | `{ rot, crop: { x, y, w, h }, v }`: turned clockwise by `rot` (0, 90, 180, 270), then cropped to the fraction `crop` (0..1) of the turned picture; `v` names the thumbnail and preview made for it |
| `orig` | `{ capture_ts?, gps? }`: the date, and the place (`null` if there was none), before the person first changed them |
| `capture_ts`, `gps` | changed in place, so every app (also older ones) sorts the timeline and draws the map with the new values |

"Revert to original" puts `capture_ts` and `gps` back from `orig`, drops `edit` and `orig`, and makes the thumbnail
and preview from the original again. Every field is optional; older apps ignore what they don't know (checked for the
web and Android decoders and `cipherfilm-decrypt`). Whatever a device reads is checked again (`normEdit`, `normOrig`):
a nonsense edit becomes "no edit", never an unreadable item.

The rules (turning a crop with the picture, the crop in the original's pixels, the crop shapes, dragging the crop
frame) are pure functions in `web/src/edit/edit.ts`, shared with the Android app (`@edit/edit`), with unit tests.

## New pictures for a turned or cropped photo

After a turn or crop the device that edits downloads and decrypts the original, draws the edited picture from it and
stores a new encrypted thumbnail (640 px) and preview (2048 px) under the item's key, through
`PUT /api/items/{id}/replace/thumb` and `/replace/preview` (only the owner's finished items that are not in the trash;
the same size limits as at upload; the difference counts toward the storage limit). The pictures go up before the
metadata, so a device that sees the new edit finds them. Each device caches pictures by item and `edit.v`, so a new
version is fetched once and old ones are never shown for it.

The viewers show the edit: the web lightbox and the Android viewer show the preview (made with the edit).

On Android the original is decrypted for this into the app's private outbox folder (as for sharing), removed right
after, and with the outbox at every lock (and by the native clean-up job if the app is killed).

## Dates and places

The date and time are typed in this device's time zone (as cameras write EXIF dates). The place is picked by name from
the place file inside the apps (towns of 1,000 people and more; nothing is sent anywhere to search), or, when the map
is turned on, by tapping or clicking the map; it can also be removed. A changed date moves the item in the timeline,
a changed place moves it on the map and in place search, here and on the other devices. A photo or video whose place
the person removed or set is left alone by the apps that add missing locations afterwards (web and Android
`relocate`; older app versions don't know this and may add a removed location back from the file).

### The date an upload gets

Before anyone changes it, an item's date (`capture_ts`) is worked out on the device at upload, by one order on the
web and on Android (`web/src/places/captureDate.ts`, Android through `mobile/src/captureDate.ts`):

1. the file's own date: EXIF `DateTimeOriginal`, then `CreateDate`, then `DateTime`, each with its `OffsetTime*`
   when the file has one (without, in the device's time zone); for a video QuickTime's
   `com.apple.quicktime.creationdate`, then the `mvhd` creation time. Zero dates, 1904 and a 1970 written as 0
   count as none;
2. on Android, the phone's media library: `DATE_TAKEN`;
3. when the file was saved on the device: `DATE_MODIFIED` on Android (or a shared document's last change), the
   dropped or picked file's `lastModified` on the web;
4. on Android, `DATE_ADDED`;
5. only then the time of the upload.

Files saved from social and messaging apps, screenshots and edited exports often have no
date of their own; with 2–4 they land on the day they were saved, not the day they were uploaded. The device's dates
count only up to a day after the upload. `lastModified` in the metadata is, on Android, the upload time.

Android apps before this rule gave such files the upload time. Once per unlock, Android looks at what this phone
uploaded itself (`ownUploads.ts`, as for places) whose date is exactly its upload time (`capture_ts` equal to
`lastModified`) and whose date the person didn't change, and, if the file is still on the phone and anything in the
order above knows an earlier date, writes that date into the item's encrypted metadata like any change
(`mobile/src/redate.ts`, at most 300 items per run, each looked at once). A date that came from the file is never
touched.

## Downloads, shares and exports

- **Web:** an edited photo downloads as edited ("name (edited).jpg", drawn at full size in the browser); the original
  is in the details ("Download original", `Shift+D`). ZIP downloads of several items contain the originals.
- **Android:** Share and Save give the edited photo, also for a selection; the details have "Share original" and "Save
  original".
- **A photo whose date or place changed** (not turned or cropped) leaves web and Android the same way, with the date and
  place as last set: a JPEG keeps its own pixels (not drawn again, same name) with its metadata replaced: every Exif,
  XMP, IPTC and comment block goes, one Exif block with the date, the place (none if removed) and its orientation is
  written, and nothing after the picture's end is kept (a motion photo's video). Another format (HEIC, PNG) is drawn
  anew as a JPEG, as an edited copy. "Download original", "Share original" and "Save original" give the file as
  uploaded. Videos keep their place in the file (it is not rewritten).
- **A stale photo** (older metadata than seen before, docs/CRYPTO.md "Metadata version") never leaves as its original
  by default and carries no place: a JPEG keeps its own pixels as above, unless the metadata it has records a turn or
  crop, which is then drawn anew (a copy of its own pixels would hand out what the crop cut away).
- **`cipherfilm-decrypt` and `cipherfilm export`** (docs/TOOLS.md) export the originals as uploaded (filed under the
  date as last set); the edit is not applied.

An edited copy is a new JPEG: its EXIF holds only the date and place as last set (and orientation "upright"); nothing
else of the original's EXIF (camera, serial numbers) is copied.

## Archive and locked folder

Two folders besides the library, on every app (web, Android). The rules are pure functions in
`web/src/edit/folders.ts`, shared with the Android app (`@edit/folders`), with tests.

| folder | where the item shows |
|---|---|
| library | everywhere (as before) |
| archive | the Archive view, search, albums, people, the map, favorites; **not** the timeline or On this day |
| locked | only the locked folder: not the timeline, albums, search, people, the map, On this day, favorites, duplicates, Free up space or the trash |

**Stored encrypted.** The folder is a field of the item's encrypted metadata, `archived: true` or `locked: true`
(only `true` counts; locked wins if both were ever written), written like any other change: the next metadata version
through `PUT /api/items/{id}/meta`, every other field kept. Moving back to the library removes the field. The server
sees only that the item's metadata changed, not which folder it went to (what it can work out from which items are
fetched: docs/THREAT_MODEL.md, Archive and locked folder). Favorites, by
contrast, are a plain flag on the server (server/index.go); the folders deliberately don't follow that.

**Split right after decrypting.** Each app splits the decrypted list once: every view outside the locked folder reads
the list without locked items, so none of them can show one by mistake. An unreadable item can't say where it is and
stays with the library ("couldn't be verified", as before). A stale item (docs/CRYPTO.md, "Metadata version") is not
moved: writing over an older copy would undo a change.

**The locked folder's check.** Every time the folder opens, also while the app is unlocked: the web asks for the
password (checked in the browser by opening the master key with it, as unlocking does; nothing is sent); Android asks
for the fingerprint or the phone's screen lock, and for the password where neither is set up. The folder closes when it is left, when the web tab is hidden, when the app goes to the
background (Android) and when the app locks. This is a gate in the app, not a second key: the item keys and metadata
are opened with the library's master key as before, so anyone who has the unlocked app in hand and gets past the
check sees the folder.

**Nothing on disk.** The locked folder's thumbnails and previews are never written to a cache on disk (the web's
Cache Storage, the Android cache folder and native thumbnail cache), and copies stored before an item
was moved in are deleted when it moves. Decrypted pictures are kept in memory only while the folder is open. Sharing,
saving and downloading out of the folder go through the usual paths (the Android outbox, the web download), with their usual clean-up. The decrypted metadata of every item, locked or not, stays in memory while the app
is unlocked, as before: an app has to read it to know an item is locked.

**Albums.** Moving an item into the locked folder doesn't change any album: album views just don't show or count it,
and moving it out shows it there again. (Taking it out of the albums would lose where it was, and the album list would
tell the server which items changed.) The same holds for a shared album: a photo moved into the locked folder stays in
the share, so its members still see it, but the web and Android apps leave it out of the album's screen and its viewer
for the account that moved it.

**Deleting from the locked folder** is for good, after a question: the item goes to the trash and out of it at once,
since the trash doesn't show locked items. A locked item trashed by an app that doesn't know the folder is listed in
the locked folder ("in the trash"), to restore or delete.

**Search.** Locked items never show in search results; an index may still hold entries for them (made before the move
or by an app that doesn't know the folder), which are never shown.

**Platform notes.** On Android the native
thumbnail pipeline is never given a locked item's key; one moved into the folder during a session keeps its key in
that pipeline's memory until the next lock (nothing asks for it, and its cached files are deleted). On Android the
actions are under More in the selection bar and ⋮ in the viewer; the web has them under More in the selection bar and
in the right-click menu.

**Older apps.** App versions from before the folders ignore the field and show archived and locked items in the
library as usual. Update every app before relying on the locked folder. `cipherfilm-decrypt` doesn't know the folders
either and exports archived and locked items like any other; `cipherfilm export` exports them too, and leaves the
locked folder out with `--skip-locked`.

## Collages and animations

Made from a selection, on the web (selection bar › More › Make a collage / Make an animation; in the locked folder
"Make…") and on Android (selection › More; in the locked folder "Make"), entirely on the device. The result is a new
item; the photos it was made from stay exactly as they are.

- **Collage:** 2–9 photos in one picture. Layouts: a grid (2 side by side, 3 in a row, 2×2, 3×2, 3×3; 5, 7 and 8 in
  balanced rows), two stacked, one big photo on top or on the left with the others beside it. Square, portrait (3:4)
  or landscape (4:3); thin paper-coloured gaps (`#faf7f2`, as in DESIGN.md, in light and dark mode alike) or none. Each
  photo covers its cell; drag it to move it inside the cell, pinch (or scroll, or the zoom control) to zoom up to 4×,
  hold it and drag it onto another cell to swap the two. A JPEG, 3000 px on its longer side.
- **Animation:** 2–30 photos as a short video that loops, each photo shown for 0.25, 0.5 (the default), 1 or 2
  seconds, in an order the person can change (earlier, later, reverse). Each photo covers the frame, centred; the shape
  is the one most of the photos have unless chosen. 1088×1088, 960×1280 or 1280×960 pixels.

Only readable photos qualify: no videos, nothing in the trash, nothing that couldn't be verified, no stale item, no
photo of someone else's shared album. Edited photos go in as edited. The rules (layouts, the crop inside a cell, frame
timing, the new metadata, which photos qualify) are pure functions in `web/src/edit/create.ts`, shared with the
Android app (`@edit/create`), with unit tests.

**Drawing.** The web draws a collage from the originals (decrypted in the browser, one at a time, turned and cropped as
edited; the preview stands in for a photo the browser can't decode), an animation from the 2048 px previews. Android
draws both from the previews, decrypted into memory and handed to the native module (`Create.kt`) as bytes; only the
finished collage or video is written to a file, in the outbox, and deleted right after its upload (and with the outbox
at every lock). While it uploads (as while an edit reads its decrypted original) the folder is held: the clean-ups that
run while the app is open skip it, and a lease file renewed every minute keeps the native sweep off it; a lease counts
for at most a day, and a crashed run's folder goes like any other (`mobile/src/outboxLease.ts`, `Outbox.kt`). Nothing is sent anywhere until the result goes up encrypted.

**Video format.** H.264 in an MP4, every frame a key frame (each one is a new photo anyway), no audio, no location or
other metadata. Chosen because every app and browser that plays videos plays it, and both platforms can encode it
without a new library:

- **Web:** WebCodecs' `VideoEncoder` (current Chrome, Edge, Safari and Firefox) encodes the frames as fast as it can,
  with the exact time each one shows, and a small MP4 writer (`web/src/edit/mp4.ts`, about a hundred lines, with
  tests) puts them into a file. A browser without it records the frames played onto a canvas in real time with
  `MediaRecorder` (as long as the animation lasts) and keeps whatever it records (WebM, or MP4 in some browsers).
  A GIF fallback isn't needed: every browser the web app supports has one of the two.
- **Android:** `MediaCodec` (the phone's own H.264 encoder, fed YUV pictures with explicit times) and `MediaMuxer`.

**Uploaded like any file**, with a new item key and encrypted metadata (on the web without a resume note: a failed
upload is thrown away and can be made again). The metadata is the file's own (name, size, type, dimensions, hash) with:

| field | value |
|---|---|
| `name` | "Collage 2026-12-27.jpg" or "Animation 2026-12-27.mp4": the day it was made |
| `capture_ts` | the newest source photo's date, so it sorts next to them |
| `gps` | only when every source has a place within 1 km of the newest one's, and "Keep the place" is on (it is offered only then, on by default); otherwise none |
| `gps_read` | `true`: the file was made here and holds no place |
| `created` | `{ kind: "collage" \| "animation", from: [source item ids] }`, in the order placed (at most 30) |
| `locked` | `true` when any source is in the locked folder: what is made from the locked folder stays in it |

`created` is optional: older apps, `cipherfilm-decrypt` and `cipherfilm export` ignore it (checked for the web and
Android decoders and the Go tools); whatever a device reads is checked (`normCreated`) and dropped if it isn't one.
The web lightbox and the Android viewer play an animation (`created.kind` "animation") in a loop, the web silently
and by itself. No server change: the server sees a new upload, as for any file.

## Limits

- Collages on the web are drawn from originals up to 200 MB (larger ones from their preview); Android's collages and
  both platforms' animations come from the 2048 px previews, so a cell much larger than that, or zoomed far in, is
  softer than the original.
- Photos up to 200 MB are edited (they are decoded whole); on Android at most 8192 px on the longer side, so a larger
  edited copy is scaled down. Videos get only a new date and place.
- Faces found before a photo was turned or cropped are cut from the new thumbnail at their old place, so a face's
  small round picture in People can be off for such a photo until it is indexed again.
- The server sees that, and roughly when, an item's metadata, thumbnail or preview was replaced, not what changed
  (docs/THREAT_MODEL.md).
