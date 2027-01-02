# Motion photos and Live Photos

A photo that moves for a moment when it opens: Android "Motion Photos" (a JPEG or HEIC with a short MP4 appended) and
Apple "Live Photos" (a HEIC or JPEG and a short MOV taken together). Everything is found and taken apart on the device;
the server stores the moving part as one more encrypted item like any other and learns nothing new about either.

## The two kinds

**Embedded (Android, Google and Samsung cameras).** The video is appended to the photo's own file. It is found by:

- XMP `GCamera:MicroVideo="1"` with `GCamera:MicroVideoOffset="N"` (older Google cameras): the video is the last `N`
  bytes of the file;
- XMP `Camera:MotionPhoto="1"` (or `GCamera:MotionPhoto`) with a `Container:Directory`: the `Container:Item` with
  `Item:Semantic="MotionPhoto"` gives `Item:Length`; the video starts that many bytes, plus the lengths of any items
  listed after it, before the end of the file;
- Samsung's trailer: the video follows the ASCII marker `MotionPhoto_Data` and ends where Samsung's `SEFT` block
  starts.

Whatever points at it, the bytes found must parse as an MP4 or QuickTime file: an `ftyp` box with a video brand (not
a HEIF brand such as `heic` or `mif1`), then a walk of well-formed boxes that holds a `moov` box. Anything else is no
motion photo. A file with motion markers but no offset that checks out is searched from the end for such a box chain
(web/src/motion/motion.ts). The search is bounded: at most 64 `ftyp` candidates and 200,000 box reads in all, so a
crafted file of many tiny boxes ends as "no motion photo" instead of hanging the viewer or the import.

**Paired (Apple Live Photos).** The photo and the MOV are separate files. They are paired at upload when they are
chosen or found together (one web upload, one `cipherfilm import`, one share to the Android app, one run of the
Android backup) and:

- both carry the same Apple content identifier (the photo in Apple's MakerNote, tag `0x0011`; the MOV in its
  QuickTime metadata, key `com.apple.quicktime.content.identifier`), or, failing that,
- they have the same base name (`IMG_1234.HEIC` and `IMG_1234.MOV`, case ignored), neither has an identifier that
  differs from the other's, both have a capture date and the two are at most 1 second apart.

A video longer than 15 seconds is never a Live Photo's MOV. Each photo pairs with at most one video and the other way
round (web/src/motion/pair.ts).

## How it is stored

The moving part is **its own item**: the extracted MP4 for an embedded one (named after the photo, `.mp4`), the MOV
itself for a paired one. It is uploaded, encrypted and counted like any video. Two optional fields in the encrypted
metadata (`meta_enc`, docs/CRYPTO.md) link the two:

| item | field | value |
| --- | --- | --- |
| the photo | `motion` | `{ "id": "<the video's item id>", "from": "file" \| "pair" }` |
| the video | `motion_of` | `"<the photo's item id>"` |

`from: "file"`: extracted from the photo's own file (the photo's original still holds it); `"pair"`: a separate file
uploaded with it. The video's metadata is otherwise that of any video (name, type, size, date, its own `gps` if its
file holds a place, `gps_read` when its file was read to the end for one). The photo's `gps_read` follows its video
for `from: "file"`: the photo's original still holds the video, so the photo counts as read for a place only when the
video's own read says it holds none (no `gps`, and `gps_read`); a video found in the photo's file that isn't uploaded
with it (its upload failed, or a retry or a saved copy leaves it out) makes the photo count as not read, and so do
any other bytes in the photo's file besides the image and that video (Samsung's trailer after the video, an MP4 that
isn't found as a motion photo's): with places off the photo then goes without its original (docs/SHARING.md §3.6).

The video is uploaded first, finalized with `motion_of`, then the photo is finalized with `motion`; both item ids
exist from the start of the upload (`POST /api/items`), so neither needs a second write. If the video's upload fails,
the photo is still finalized, without `motion`. The server sees two items, as for any photo and video.

**Linked** means: the photo's `motion.id` names the video, the video's `motion_of` names the photo, both are in the
same list (the library, the trash, or a shared album), the photo is an image and the video a video (as their
metadata says). Only a linked pair counts. A video whose photo is missing, unreadable or doesn't name it back is an
ordinary video, shown like any other, so nothing can disappear by a field alone. So is a pair of which only one is in
the locked folder (moved by an app that didn't know the link, or a move that went through for one of them only): each
stays where it is, so a locked video never goes along unseen with an open photo (into a shared album, the viewer), and
an open video never hides behind a locked photo. Adding a photo to a shared album never takes along a video in the
locked folder.

## What the apps do with a linked pair

- The video is **left out** of the timeline, albums' grids, search, the map, memories, recaps, trips, people and the
  duplicate finder. It is still counted in storage (the server counts it like any item).
- Trash, restore, delete for good, move to the archive or the locked folder: whatever happens to the photo happens to
  its video, in the same request.
- Grid tiles of the photo show a small "Live" badge; the viewer shows it too. On open, the viewer plays the video once,
  muted, over the photo (not when the device asks for reduced motion, and not when "Play motion photos" is off in the
  settings). Web: hover over the photo or the play button plays it again; Android: press and hold.
- Download / save of the photo gives the original file unchanged (for an embedded one, the video is still inside it).
- `cipherfilm export` writes a paired MOV next to its photo under the same base name (`IMG_1234.HEIC`,
  `IMG_1234.MOV`), as an iPhone exports them; an embedded one's extracted MP4 is not written (it is inside the photo).
  `cipherfilm-decrypt` decrypts every item, the video included; its metadata names its photo.

**Older uploads** (before this version) have no `motion` field. The web viewer may still find the video in the
photo's own file: for a JPEG or HEIC of at most two parts (8 MiB) whose original may be fetched it decrypts the
original after the photo has been shown for 0.8 s (with auto-play off: only when Live is chosen) and looks for an MP4
at its end, in memory only, never uploaded or written back; the decrypted video goes at the next lock. Embedded
motion photos uploaded earlier play this way on the web. The Android app doesn't do this yet (its player streams only
encrypted parts from the server). An earlier Live Photo pair stays two items.

## Per platform

- **Web** (web/src/items.ts `uploadMotion`, web/src/library.tsx `add`, web/src/motion/ui.tsx): pairs are found among
  the files of one choice or drop; a MOV waits for its photo's upload and goes up on its own (as an ordinary video) if
  the photo is cancelled or finishes without it. The setting is Account › Motion photos, for this browser.
- **Android** (mobile/src/upload.ts, backup.ts, livePairs.ts, motionParts.ts): the share-to-app upload and the
  background backup both extract and pair; the backup pairs within one batch of a folder (a pair split across two
  batches stays two items) and seals the video like the photo. The extracted video is read straight from the photo's
  file at its offset, so it has no thumbnail, size in pixels or duration (it is never shown on its own in this version).
  The viewer plays the video muted in the native player without controls; touches go through to the photo. The setting
  is in Account, on this phone.
- **`cipherfilm import`** (tools/cmd/cipherfilm/motion.go): pairs within one run, by name only within one folder (by content
  identifier across folders). It sets no `gps_read` on any video, so with places off such a video stays out of shares.

## Sharing

When a photo with a linked video is added to a shared album or a link, its video goes along, as its own row, with its
own `orig` (docs/SHARING.md §3.6), never asked about and never with a place the person didn't include:

- the photo's date or place was changed or removed (`orig.capture_ts`, `orig.gps`): the video stays out (its file
  still holds the old values, as the photo's does);
- otherwise the video goes with `orig = 1` when places are included, or when its own metadata has no `gps` and says
  its file was read for one (`gps_read`); else it stays out. So with places off, a photo shared without its original
  still moves for members when its video holds no place.

The shared copy of the photo's metadata keeps `motion`, the video's keeps `motion_of` (both on the allow-list,
web/src/crypto/share.ts). A video that stays out isn't in the share at all, so members see the photo still. Removing
the photo from an album removes the video too; a later change of the photo's place or date that lowers its `orig`
takes the video out as well.

A partner share (a shared library, docs/SHARING.md §19.3) follows the same rule: the owner's catch-up pass adds the
video right after its photo where it may go along, and takes it out with its photo or once it may no longer go along.

## Older apps

An app before this version doesn't know the fields and shows the video as an ordinary video next to its photo, in the
library and in shared albums (and an older `cipherfilm export` writes it as a file). Nothing breaks and nothing is
lost; deleting or trashing there touches only what was picked. The web app is always served by the server, so only
older Android apps and command-line tools see this.

## Not done

- No re-encoding: a video the browser or phone can't play (HEVC in some browsers) shows only the photo.
- If a photo fails at its very last step after its video was finalized, the video stays as an ordinary video.
- Storage: an embedded motion photo's video is stored twice (inside the original, kept byte for byte, and as its own
  item), typically 1 to 3 MB more per photo.
- An older Live Photo pair is not linked afterwards; an older embedded one is played from its file (above), not
  extracted into an item.
