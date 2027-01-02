# Search and people (computed by Android; used on the web too)

Cipherfilm can find photos by what is in them ("beach", "birthday cake") and group the faces in them into people
you can name. All of it runs on the phone. The server stores the results encrypted, so it never learns what a photo
shows or who is in it, and another device of the same person doesn't have to compute them again.

Search by place ("zurich", "japan") needs none of this: it works from the photos' encrypted coordinates and the place
names bundled with the apps, on the device, whether search or the map is on or not (docs/MAP.md).

Search is off until the person turns it on (the app asks once after unlocking; Account › Search and people changes it
any time). Turning it off removes the models from the phone; "Delete everything" also removes the index and the people
list from the server.

## Models

Open models, downloaded by the phone once (about 650 MB with faces, 10 MB more for text in photos; on Android by default
only on Wi-Fi), after the person agreed
in a question that says what, how big, where from (the site is named in the privacy policy, not in the app) and what
that site learns (docs/MODELS.md "Asked first"), directly
from Hugging Face, where they are published, at URLs pinned to a commit. Each file's URL, SHA-256 and size are in
`server/models.json`, the one list the server and every app use; the app checks size and SHA-256 before it opens a
file. A dropped or stalled download continues with HTTP Range. Hugging Face sees the phone's IP address, nothing about
the photos (docs/MODELS.md). Older apps that still ask `GET /api/models/{name}` get the same file, passed through by
the server.

| File | Model | What for | License | Size |
|---|---|---|---|---|
| `clip-b32-vision.onnx` | LAION's OpenCLIP ViT-B/32 (`laion2b_s34b_b79k`), image encoder, fp32 (Immich's export, [immich-app/ViT-B-32__laion2b-s34b-b79k](https://huggingface.co/immich-app/ViT-B-32__laion2b-s34b-b79k)) | what is in a photo | MIT | 351.6 MB |
| `clip-b32-text.onnx` | the same model's text encoder, fp32 | what the search words mean | MIT | 254.2 MB |
| `clip-b32-tokenizer.json` | CLIP BPE tokenizer (from the same export) | words to tokens | MIT | 3.6 MB |
| `yunet-2023mar.onnx` | OpenCV YuNet ([opencv/face_detection_yunet](https://huggingface.co/opencv/face_detection_yunet)) | where faces are, with five landmarks | MIT | 0.2 MB |
| `sface-2021dec.onnx` | OpenCV SFace ([opencv/face_recognition_sface](https://huggingface.co/opencv/face_recognition_sface)) | a 128-number description of each face | Apache 2.0 | 38.7 MB |
| `ocr-det-v3.onnx` | PaddleOCR PP-OCRv3 mobile text detector (ONNX export, [monkt/paddleocr-onnx](https://huggingface.co/monkt/paddleocr-onnx)) | where text is in a photo | Apache 2.0 | 2.4 MB |
| `ocr-rec-latin-v5.onnx` | PaddleOCR PP-OCRv5 mobile recogniser for Latin script (same export) | the letters in each line | Apache 2.0 | 7.9 MB |
| `ocr-latin-dict.txt` | its 502 characters | ids to letters | Apache 2.0 | 1.6 KB |

What a device downloads: the indexing device all of it (609 MB, 648 MB with faces, 10.3 MB more with text in photos); a device that only searches
(another one indexes) the text model and the tokenizer (258 MB); the web app the same 258 MB.

- Image: input `image`, float32 `[1,3,224,224]`: RGB, shortest side to 224 (bicubic or a good downscale), centre crop,
  `/255`, then per channel `(x - mean) / std` with mean `[0.48145466, 0.4578275, 0.40821073]` and std
  `[0.26862954, 0.26130258, 0.27577711]`.
- Text: input `text`, **int32** `[1,77]`, ids padded with 0 (padding doesn't change the output). Search words are
  English.
- Outputs: `embedding` `[1,512]`, already L2-normalised. Stored as fp16.
- Index entry tag `m`: `laionb32+yunet23+sface21/1` (with faces) or `laionb32/1` (without): the family `laionb32`.
- Text search ranks every photo with an entry, best match first. Only the close matches are results (and counted);
  the photos ranked below them show under "More similar photos", best first, page by page as you scroll (the first
  200, then more). See "Close matches" below. Filters (people, places, dates, favorites, videos, screenshots; see
  "Combined search") narrow the ranked list instead of being separate results. Explicit content is left out unless chosen (below).
- LAION-2B, the training data, tagged explicit images instead of removing them, so the model knows those concepts;
  that is what the filter below uses. Immich ships the same model for its smart search. LAION-5B was withdrawn in
  December 2023 after abusive material was found in it and re-released cleaned in 2024; this checkpoint was trained
  before that. Its weights remain openly distributed (docs/MODELS.md).

## Close matches

The image model gives every photo a score for the words (the cosine of its image vector and the words' text vector),
so a search used to list the whole library ("131 results" for "city"). Now only the photos that score close to what
the words describe are results: the count says only these ("12 results"), and the rest wait under a collapsed "More
similar photos" (a tap or click shows them). When nothing is a close match, the apps say "No close matches" and show
the most similar photos at once. Filters (people, places, dates, favorites, videos, screenshots), names and text in
photos stay exact: the cut is only for what the image model ranks, worked out among the photos the filters let through
("dog Anna" is cut by Anna's best dog photo, not the library's). Explicit content and the locked folder are left out
before, as always.

- **The rule** (`web/src/search/matches.ts`, shared by the web and Android apps; numbers and test cases in
  `web/src/search/matches.json`, run by both): a photo matches when its score is at least **max(0.21, best − 0.05)**. When none does but the best reaches
  **0.20**, the best **3** within 0.05 of the best do (a weak but plausible best match isn't hidden).
- **Why these numbers.** ViT-B/32 cosines between a photo and words are small and bunched: for a single word, real
  matches score about 0.21–0.32 and everything else about 0.08–0.20 (the bunch differs per word: "screenshot" scores
  0.18–0.23 on photos of rocks and mountains, "birthday cake" at most 0.16). A cut relative to the best alone keeps
  half the library for a word nothing matches; an absolute one alone keeps too much for broad words ("sea", "rocks").
  The minimum of 0.21 is where real matches start; the gap of 0.05 keeps a clear winner alone ("northern lights":
  0.315, then 0.154) and several near ones together ("beach": 0.270 to 0.229).
- **Measured** with `scripts/content-cut.py` (the Python reference, onnxruntime 1.31.1, the files of
  `server/models.json`) on the 18 real photos in the Play screenshots (`docs/play/graphics/screenshots/raw`, each tile
  cut out: Paris at dusk, Rio, coasts, beaches, snowy mountains, a ski slope, northern lights, a palm tree…) and 37
  search words. With these numbers: "northern lights", "castle", "palm tree", "kites", "boat", "clouds" find exactly
  their one photo; "beach" the six beach and coast photos; "skiing" the ski slope and the snow village; "city" Paris,
  the harbour town and the snow village (not Rio, 0.207; "a photo of a city" finds Rio first). "dog", "cat", "car",
  "food", "people", "baby", "document", "flowers", "birthday cake" (none of them in these photos): no close matches,
  best 0.08–0.19. Misses: "church" (the harbour town's church, 0.198), "sunset" leaves Paris at dusk out; extra:
  "screenshot" finds four landscapes (0.21–0.23), "dog on a beach" the boat and the umbrellas on the beach (no dog).
  Judged by hand over all 37 words (which photos really show each; with the text-in-photos test picture,
  `web/src/search/ocr-fixture.jpg`, added), the cut keeps 37 of 53 right photos and 16 others; a minimum of 0.20
  keeps 39 and 39 others, 0.22 keeps 35 and 11 others; the gap matters less (0.04: 36 and 15, 0.06: 38 and 18).
  The ranking is what it was; the cut only decides where the results end.
- A flat colour gradient (`e2e/fixtures/sample.png`) scores 0.18–0.25 for almost every word: pictures with nothing in
  them crowd the top of CLIP's rankings. Blank or abstract pictures may therefore show up for words they don't show.
- Like the explicit-content thresholds, **the owner should check these numbers on real photos** before a release
  (`scripts/content-cut.py <models> <photos>…` prints the scores and what the cut keeps), and change them in
  `matches.json`.
- The web e2e test (`e2e/zzzzzzzzcontent.spec.ts`) checks the cut in the browser with the image vectors of three of
  these photos (`e2e/fixtures/clip-images.json`, made by `scripts/content-cut.py --fixture`).

ONNX Runtime for Android ships a usage-telemetry client that starts with the app and reports to Microsoft; the app's
manifest removes it (`mobile/modules/cf-native/android/src/main/AndroidManifest.xml`) and telemetry is switched off
in code too. Cipherfilm talks only to its own server, and to Hugging Face for the models.

## One model

Until 2.6.x, search used Apple's MobileCLIP S2 for everyone and LAION's ViT-B/32 only for explicit search. MobileCLIP
S2's weights are under Apple's research-only license (`apple-amlr`, docs/MODELS.md), so no build uses it any more: the
LAION model, which explicit search already used, is everyone's model now, in every build (Google Play, GitHub, web),
with one index per account. Explicit content is filtered instead (below).

- **Files:** LAION's two files are the same as before under neutral names (`clip-b32-*` instead of `nsfw-laion-b32-*`).
  A device that has them under the old names moves them (no new download; checked by SHA-256 as always) and deletes
  MobileCLIP's files. The tokenizer is now the one in Immich's export (the same ids). Asked first, as for any download
  (docs/MODELS.md): files already on the device count as agreed, MobileCLIP's yes doesn't cover the new files.
- **Accounts that used explicit search** already have the LAION index (`laionb32`): it stays, nothing is indexed again.
- **Accounts with only MobileCLIP's index** (`mcs2`): the indexing device (any build, also a phone from Google Play)
  makes the new entries. It reads MobileCLIP's entries once for their faces and puts those into the new entries, so
  only the image model runs per photo and the people document's names stay with their faces (it names them
  `<item>:<n>`). The server drops an item's MobileCLIP entry when the new one is stored; once every photo has the new
  entry, the indexing device deletes what is left (`DELETE /api/index?model=mcs2`). Until a photo has its new entry,
  updated devices don't find it by content (MobileCLIP's vectors don't compare with LAION's); people and places work
  meanwhile.
- **Server:** index writes take only `laionb32` entries. An older app that still sends MobileCLIP's (or untagged ones,
  from before 1.9.0) gets 409 `not_indexer`, so it stops indexing instead of running its model on every photo, and if
  it was the indexing device it no longer is: the next updated device that indexes takes over. `GET /api/index?model=mcs2`
  still returns MobileCLIP's entries (with the untagged ones) until they are gone; `?model=laionb32` returns only
  LAION's. `DELETE /api/index?model=laionb32` is refused (409): older apps asked it when explicit search was turned off,
  and LAION's entries are everyone's index now. MobileCLIP's files are not passed through any more; the LAION files
  are, to everyone, also under their old names.
- **Older apps** still on MobileCLIP find fewer and fewer photos by content as the index moves to the new model, and
  none once it has: they need the update. Older apps with explicit search on keep working (same model, same index).

## Explicit content

Search leaves out photos that look explicit and finds nothing for explicit search words ("No results", no lecture),
unless an admin allowed **explicit search** for the person and they chose it. People, places, albums, the timeline,
a photo's details, similar photos and duplicates are not filtered: it is the person's own library; only search is.

- **Allowed** per person by an admin (Admin › Users, "Allow explicit search"; `users.nsfw`, `PATCH
  /api/admin/users/{id}` with `{"nsfw": true}`, or `allow-explicit` on the server). Off for everyone, admins included,
  until an admin turns it on; `GET /api/me` returns it as `user.nsfw`.
- **Chosen** by the person in Search and people ("Explicit search"), for the account: `"explicit": true` in the
  encrypted people document (`user_blobs` "people", docs/CRYPTO.md), so all their devices follow. Turning it on or off
  changes only what search shows: nothing is downloaded, indexed again or deleted. Custom reviews (docs/MEMORIES.md)
  are searches and follow the same choice; the Android app from Google Play also leaves out a review whose search or
  name is an explicit search word.
- **Never in the Android app from Google Play** (built with `CF_STORE=play`, `mobile/src/store.ts`): it doesn't offer
  the switch and always filters, whatever the account chose; its admin area (Account › Administration) doesn't show
  "Allow explicit search" either (`explicitSearchOffered()`), and the people list names no explicit permission. The APK
  from GitHub and the web app offer it.

How it works: a fixed set of short texts ("concepts") was turned into vectors once with the model's text encoder
(`scripts/explicit-filter.py`, which writes `server/explicit-filter.json`, read by the web and Android apps when they
are built). 12
describe explicit photos ("a photo of a naked person", …), 40 what else a photo can be ("a photo of a person", "a
photo of people at the beach", "a screenshot", "a landscape photo", …), and 61 single words for search (17 explicit,
44 everyday ones that sound alike: "swimsuit", "bath", "statue", …). No device runs the text model for it.

- **A photo's score** is the cosine of its image vector to the closest explicit photo concept minus that to the closest
  neutral one. At or above `image.threshold` (0.01) it is left out of filtered search. Comparing with neutral concepts,
  not only with explicit ones, is what keeps ordinary photos of people out: they are closer to "a photo of a person"
  than to any explicit concept.
- **Search words** are scored the same way over all concepts (their text vector, which the device computes anyway);
  at or above `query.threshold` (0.03) the search finds nothing.
- The score is worked out on the device when an entry is opened, from the vector that is in it (Android: the native
  index, `SearchIndex.kt`; web: the search worker), and kept in memory only. Nothing is
  stored for it, in the entry or anywhere else, and nothing is sent: the server learns nothing, entries made before
  the filter existed (the LAION index of explicit search) are filtered without indexing again, and a later release can
  change the concepts or thresholds the same way.

**Checked so far, and what is left:** the repository's pictures (app screenshots, icons, the e2e fixtures, flat colours,
noise) score at most -0.006; skin-coloured blob shapes up to +0.028 (left out, harmless). Of 92 everyday search words,
4 find nothing ("naked eye", "sex education book", "sex pistols", "adult"); of 30 explicit ones, 23 are blocked (those
that get through, such as "nude beach" or German "titten", still don't show photos the image side left out). Run
`python3 scripts/explicit-filter.py <models> --check <images>` for the numbers. Explicit photos can't be part of the
repository: **the thresholds must be checked by the owner on real photos before a release**, and changed in
`scripts/explicit-filter.py` (the one place; the script writes both copies).

## One device indexes (1.9.0)

Computing the index is the expensive part, and two devices doing it at once did the work twice and, with two models,
undid each other. So per account **one device indexes**; every other device only reads the entries
(`GET /api/index?model=<family>`) and downloads only the text model and the tokenizer, to turn search words into a
vector.

- The indexing device is a session (`users.indexer`, the session's public id). `GET /api/me` returns
  `session_id` (this device) and `indexer` (the indexing device's id, `""` when there is none or its session ended).
- The first device that writes an entry becomes the indexer. Any other device's `PUT /api/items/{id}/index` gets
  **409 with `"code": "not_indexer"`**: it stops indexing and only reads from then on.
- `PUT /api/me/indexer` makes this device the indexer (the person chose it: "Index here" on Android), `DELETE /api/me/indexer` gives it up (search turned off here). When the indexer signs out,
  is signed out or expires, the next device that indexes takes over.
- The app shows it in its search settings: "This phone indexes your photos" or "Indexed by <device>" on Android.
  The device lists (web and Android, Account › Devices) mark the indexing
  device ("indexes your photos for search").
- Taking over downloads the image (and face) models again: a device that only reads deleted them, and the yes to
  download them with them (docs/MODELS.md). So "Index here" asks first; the role moves
  after the yes. A device that becomes the indexer any other way (the indexer signed out or gave it up) waits in "Waiting for
  your OK to download the models" until the person answers.
- **When the indexing device stops.** It may wait for its own OK to download the models after an update, or be gone
  without signing out; then nobody indexes new photos. The role is not handed over automatically: the server can't tell an indexer that stopped from one that waits for power, Wi-Fi or the
  person's OK, nor (the items' kinds are encrypted) photos that can't be indexed from ones not indexed yet; handing
  it over by itself would make every device download several hundred MB of models it then may not use. A session
  that expires (unused for its lifetime) or is signed out under Account › Devices frees the role as before.

## Devices

`GET /api/me/sessions` lists the account's signed-in devices: `id` (a random public id, not the cookie), `device`,
`created_at`, `last_seen` (updated at most once a minute), `current`, `indexer`, `unused` (another device not used
for longer than the account allows), and the account's `idle_days`. `DELETE /api/me/sessions/{id}`
signs one out (not this one: that is sign-out), `POST /api/me/sessions/end-others` all others; both are in the audit
log. A signed-out device gets 401 at its next request and forgets the library as at sign-out.

Unused devices are signed out: "Sign out devices not used for" 7, 14 or 30 days (30 by default; `PUT
/api/me/device-idle` with `{"days": n}`, `users.device_idle_days`). A device unused for longer is signed out as if
from another device when it next connects, so it deletes what it keeps of the library. "Sign out unused devices now"
(`POST /api/me/sessions/end-unused`, in the audit log) ends them at once, never this one, and answers how many.

The device name is what the app sends as `X-CF-Device` at sign-in (Android: "<maker> <model> (Android app)", never the name given to the
phone in its settings), otherwise a guess from the browser's User-Agent ("Firefox on
macOS"); it is only a label. Account › Devices on the web and Android shows the
list. A new sign-in also leaves a notice for the devices signed in before it (`GET /api/me/notices`,
`POST /api/me/notices/{id}/dismiss`, live topic `notices`; server/notices.go); the apps list notices behind a bell
next to the account button (web) or Account (Android), with a count of unread ones.

## Pipeline (`mobile/modules/cf-native/android/src/main/java/app/cipherfilm/cfnative/Vision.kt`)

- **Image vector:** the decrypted preview (2048 px) is scaled so its short side is 224 px, centre-cropped to
  224 × 224, RGB normalised with CLIP's mean and std (above), through the image encoder; L2-normalised 512 numbers.
- **Faces:** the image letterboxed into 640 × 640 (BGR, 0..255) through YuNet; candidates with
  `sqrt(cls·obj) ≥ 0.82`, non-maximum suppression at IoU 0.3. Each face is turned upright with a least-squares
  similarity transform from its five landmarks onto ArcFace's 112 × 112 reference points and described by SFace
  (RGB, 0..255); L2-normalised 128 numbers.
- **Text:** CLIP's byte-level BPE (`mobile/src/search/tokenizer.ts`, checked against Hugging Face's tokenizer),
  77 tokens, through the text encoder.
- **Search:** cosine similarity of the text vector against all image vectors, in native memory. The query is taken
  apart first ("Combined search" below): its filters narrow the results, the words left go to the model.
- **People:** faces with a detector score ≥ 0.86 and at least 4 % of the image are grouped greedily against each
  group's running mean (cosine ≥ 0.5), then groups whose means are within 0.55 are joined. A group shows as a person
  from three photos on. Names and decisions ("same person as…", "not this person", hidden) are anchors: groups holding
  a person's named faces are joined under them, faces taken out never return to them. A face given to a person
  (an anchor) stays with them even where the grouping put it with someone else, so "move to" and naming a single
  face in a photo's details work (Android, and the web below).

## On the web

The web client never looks at a photo: it reads the entries the Android app stored. After unlocking it fetches
them (`GET /api/index`, page by page, again at most once a minute), opens them with the account's private key in the
browser and keeps the image vectors and the faces (box, score, vector) in memory. They are grouped in a Web Worker with a port of the
same algorithm (`web/src/people/faces.ts`, tested on the same case as Android's `SearchIndex.kt`), so every device shows the same people.
The people document is read and saved with the same version check and retry as the apps. Face pictures are cropped
from the decrypted thumbnail or preview in the browser.

- A photo's details list every face in it, with the person's name (a link to their photos) or "Add name". A name
  someone already has joins the face, or its group, to them.
- People: named people, then groups not named yet (from three photos); a person's page shows their photos, with
  Rename and Select all (as on an album's page) for the usual selection actions.
- **Search by what is in a photo:** after the person agreed (the first search, or Account › Search, asks; per
  browser, `web/src/search/consent.ts`), the browser downloads the model's text encoder and the tokenizer (258 MB) once from
  Hugging Face (`web/src/search/content.worker.ts`; ONNX Runtime Web in a worker, checked against the same SHA-256,
  kept in the browser's cache), turns the words into a vector and ranks the stored image vectors, as the apps do,
  with the explicit-content filter (the worker scores each vector as it comes in, `web/src/search/explicit.ts`, the
  same code as on Android). Account › Search shows how many photos can be found and, for people an admin allowed it,
  the "Explicit search" switch for the account. A text model cached by an earlier version under its old name
  (`nsfw-laion-b32-text.onnx`) is moved to the new one; MobileCLIP's files are deleted from the cache.
  It also says when the model was downloaded and turns search off in this browser, deleting the model and the yes.
  Sign-out deletes the cached models and the yes.
- Without index entries the People item is not shown, and a photo's details, an empty search and Account › Search say
  to turn on search in the Android app.
- Everything (vectors, faces, groups, names, crops) is dropped at sign-out and when the tab is closed or reloaded.

## What is stored, and how

| What | Where | Encryption |
|---|---|---|
| Index entry per item: model tag, image vector (float16), faces (box, score, float16 vector), text read in the photo (fixed 1022 bytes), the unlocked device's tag (Vouched faces) | server, `item_index` | sealed to the account's X-Wing key (version 3, label `sealed/index`, docs/CRYPTO.md §3): `0x03 ‖ ct ‖ nonce ‖ AEAD(item id (16 bytes) ‖ pad₅₁₂(JSON))`; version 2 (`0x02 ‖ crypto_box_seal`) is only read, refused for new writes and sealed again by the indexing phone |
| People: names, anchor faces, taken-out faces, hidden | server, `user_blobs` "people" | XChaCha20-Poly1305 under `kdf(master, "PEOPLEST")`, AD `blob/people \0 user id`, padded to 1024 bytes |
| Custom reviews: saved searches, names, what each showed (docs/MEMORIES.md) | server, `user_blobs` "reviews" | XChaCha20-Poly1305 under `kdf(master, "REVIEWST")`, AD `blob/reviews \0 user id`, padded to steps of 4096 bytes |
| Favorites | server, `items.favorite` | plain flag, like album membership |
| The server's index entries (ciphertext) | phone cache | as on the server; removed at sign-out |
| The opened index (vectors and faces), so search works seconds after unlocking | phone cache, `cf-ct/<user id>/index-<family>.bin` | XChaCha20-Poly1305 under `kdf(master, "IDXCOPY1", 1)`, bound to the account and model family; removed at sign-out |
| Decrypted vectors | phone, native memory; web: faces only, browser memory | none; removed at every lock (web: at sign-out, reload or tab close) |

Entries are sealed to the public key (like the background backup's item keys) so the phone can index in the
background without the master key. The item id inside the sealed box ties an entry to its item; the server cannot move
one to another photo. As with sealed item keys, anyone holding the public key (also a malicious server) could insert
made-up entries, which could make a photo show up in a search where it doesn't belong; it can't read any.

### Vouched faces

Search may be misled by such an entry; what is shared may not. A partner share limited to chosen people (docs/SHARING.md
§19) adds photos by their faces, so those faces must be the owner's devices' own:

- An unlocked device (it has the master key) puts a tag in every entry whose image vector and faces it computed itself:
  `a = BLAKE2b-256(key = kdf(master, "IDXAUTH1", 1), "cipherfilm/index-auth/v1" ‖ 0 ‖ item id (16 bytes) ‖
  JSON([m, clip, faces as [box, score, emb]]))`, base64url, inside the sealed JSON (`@crypto/search`
  `vouchIndexEntry`, `indexEntryVouched`). The text read in the photo (`o`, `t`) isn't covered: only search uses it.
  Nobody without the master key can make a tag, and the server can't even see one (the entry is sealed).
- Entries without a good tag (the background indexer's, which has no master key; those of apps before this; anything
  inserted) still open and are searched as before, but their faces don't count for the partner share.
- A device never tags what it only received: faces taken over from a MobileCLIP entry, or an entry it re-seals or whose
  text it reads, keep whatever tag they had (an entry with a good tag keeps it when its text is added). The phone that
  indexes, while unlocked, computes again from the photo the image vector and faces of every entry with faces that
  isn't vouched (after everything else, like the text of older photos), keeps the text as it was, and stores the entry
  tagged, with every old face's place kept (the people document names faces by their place; new faces go after). When
  an old face isn't found again, or the picture can't be used, nothing is written: renumbered faces would give the
  people document's names and "not this person" to other faces, so the entry stays unvouched and is tried again at the
  next unlock (that photo holds the partner share's people-based changes until then).
- For the partner share the faces are grouped again with only the vouched items (`SearchIndex.cluster` / `FaceIndex.cluster`
  with `only`), and while any photo of the library has faces only in an entry that isn't vouched, the device can't tell
  who is in the library: the catch-up then adds nothing and takes nothing out for the people (as when the faces aren't
  ready). Android: `people.ts photosOfPeople`; web: `people.ts vouchedPeopleItems`. The Android copy of the opened
  index notes per item whether its entry is vouched and has faces (`v: 3`); a copy from before opens every entry once.

## When it runs

- **While the app is open and unlocked:** opens the encrypted copy of the index on the phone first (search works at
  once), then downloads the models if needed (only with the person's yes for those files; otherwise search waits for
  it, phase `consent`), fetches the entries other devices made,
  then indexes every photo and video in the library that has none (from the decrypted preview, two at a time).
- **In the background** (the backup's WorkManager task, about every 15 minutes when Android allows; by default only
  while charging): photos on the phone that are in the library but not indexed yet are indexed from the phone's
  files (matched by name and size only to items this phone uploaded or made with the master key, as for Free up
  space below). A photo the backup just uploaded is indexed from the phone's own file right away when the run is a plain
  WorkManager run; a run that holds the upload service (`TransferService`, a `dataSync` foreground service for
  transfers only, as Google Play requires) only notes it, and the next background run indexes it. Photos that exist
  only on the server need the master key and wait for the app.
- Indexing never runs in a foreground service: only the model download does (a transfer). With the app closed, the
  app's own indexing of server-only photos pauses until it is opened again.
- Android may delay background work. Allowing Cipherfilm to run in the background (battery optimisation) makes it
  reliable on most phones; some makers (Samsung, Xiaomi, Huawei) need "Unrestricted" in the app's battery settings.

## Combined search

One search box takes filters and content together: "dog beach May 2025 Anna Rome" or "Hund Strand 2025 Anna Rom" is
the photos of Anna, taken in Rome in May 2025 (or in 2025), ranked by how well they show a dog on a beach. The query is
taken apart on the device by one parser, `web/src/search/parse.ts`, used by the web and the Android app (`@websearch`);
`web/src/search/parse-cases.json` holds the cases it is tested with.

- **People:** the name of a named person, whole ("Anna Müller") or one word of it ("anna", "müller"); two people with
  that word: either. Accents and case don't matter ("muller").
- **Dates** (English and German): years ("2025"), months ("May", "Mai", "dez."), both ("May 2025", "2025 May"),
  ranges ("2019–2021", "2019 bis 2021", "between 2019 and 2021", "May to July 2025"), "since"/"seit", "after"/"nach",
  "before"/"vor", "until"/"bis" a year, Christmas/Weihnachten (20–27 December, of a year or any), "last year",
  "this year" ("letztes Jahr", "dieses Jahr"), and dates typed as numbers (2023-12-24, 24.12.2023, 2023-12).
- **Places:** one to three words that name a town, region or country where photos in the library were taken (the
  place names bundled with the apps, docs/MAP.md): "rome", "new york", "switzerland". A place without photos is a word
  like any other. Country codes are not places ("de", "it" are words).
- **Kinds:** favorites ("favorites", "Lieblingsfotos"), videos ("videos", "Filme"), screenshots.
- A word like "in", "with", "aus" or "von" right before a filter belongs to it ("dog in Rome"); "photos", "Bilder"
  and the like are dropped.
- **Everything left** is what to look for: in file names and cameras (on the web also album names and the names of
  the people and places in a photo; on Android also a place named loosely, "zuri"), in the text read in the photos (below)
  and by what the photos show. The image model knows English, so about 170 common German words are given to it in
  English ("Hund" → "dog", "Strand" → "beach", `web/src/search/glossary-de.json`).
- All filters must hold. Results: photos whose names (above) have the words first, then photos whose text has them,
  then the model's ranking (cut at the close matches, above).
- **Chips:** each filter shows as a chip under the search box ("Anna Müller", "May 2025", "Rome") with a button that
  removes its words from the query.

## Text in photos

The indexing device (Android; docs above) also reads the text in each photo: signs, menus, documents,
screenshots. Latin script only (English, German, French, Italian, Spanish and about 30 more); other scripts aren't
read. The open models are PaddleOCR's (Apache 2.0, docs/MODELS.md), 10.3 MB, downloaded only after the person agreed
in the same question as the other search models; only the indexing device downloads them. Turning "Text in photos"
off in the search settings deletes them; declining them never stops search by content or faces.

- **Steps** (`scripts/ocr-reference.py` is the reference; Android `Ocr.kt`): the same decoded
  picture the image model gets (the preview, up to 2048 px; for a video, its one frame) is scaled so its longest side is
  at most 960 px and through the detector; connected text regions (probability > 0.3, mean ≥ 0.6) are grown a little,
  cut out, scaled to 48 px high and read by the recogniser (greedy CTC); lines with a mean confidence below 0.5 are
  dropped, at most 40 lines. Standing text is turned first. Rotated or curved text is read less well.
- **Stored:** in the photo's sealed index entry, as `t`, with `o` naming the text model
  (`ppocr3det+ppocr5latin/1`). The text is cleaned (quotes, slashes, backslashes and control characters become
  spaces) and padded with spaces to exactly 1022 bytes, cut at a word if longer (about the first 1000 characters).
  An entry with `o` has the same size whatever the photo says or whether it has text at all (it still grows with the
  number of faces, as before), so the padded entry
  (still 512-byte steps, as before) tells the server nothing about the text. The model tag `m` and `v` are
  unchanged: the server sees nothing new, and older apps open these entries as before (they ignore the two fields).
- **Older photos:** entries without `o` are read again in the background, a few at a time, after new photos are
  indexed: only the text is read, the image vector and faces are kept, and the entry is sealed and stored again. Until
  then those photos aren't found by their text.
- **Searching:** every app, the web included, matches the words left in the query against each photo's text after
  opening the entries: each word must start a word of the text, accents and case ignored ("zurich" finds "Zürich",
  "bake" finds "Bakery"); "the", "and", "der", "und" and the like needn't be there. The web never downloads the text
  model. A photo's details show the text that matched (web) or the text found.
- **Speed** (measured per photo, detector and recogniser, warm, 2 threads; 2026-11-16): Android 257–300 ms for the
  test picture (3 lines, decoding included) in the arm64 emulator on an Apple silicon computer; not measured on a phone yet (expect a few hundred ms
  on a mid-range one). At most 40 lines are read per photo. The image model takes longer than that per photo, so
  reading text adds a modest share to indexing; older photos are read only after new ones are indexed.
- **Limits:** Latin script only; small, rotated or curved text and handwriting are read poorly or not at all; matching
  is by word starts, without spelling tolerance; about the first 1000 characters of a photo are kept.

## Free up space

Account › Free up space lists photos and videos on the phone whose name and size match a finished item in the library
(not in the trash) that this phone uploaded itself or that was made with the account's master key (the Upload button,
the web, the upload tool): an item sealed only to the public key could have been added by someone else, so it never counts
(docs/THREAT_MODEL.md, Server inserts items). Photos this phone backed up before 2.7.0 are not offered for that
reason. Optionally only older ones and only some folders. They go to Android's own trash
(`MediaStore.createTrashRequest`, restorable for 30 days) after the system's confirmation dialog.

**The suggestion after a backup.** The originals a backup leaves in the phone's gallery are the biggest trace of
the photos on the phone, and Cipherfilm doesn't protect them. So when a backup run, or an upload from the phone (a
share, Upload in Photos), ends with files confirmed on the server and still on the phone, Photos and the Backup
screen show a quiet card: how many, the one-line reason, and Free up space, Not now and Don't ask again. It is never
a dialog or a notification. Not now puts it away for a week, and it comes back after that only if more were
backed up meanwhile; opening Free up space (from the card or Account) also starts the week and the count again.
Don't ask again is a switch at the bottom of Free up space ("Suggest after a backup"). The card only leads to Free up
space, which decides on the server's list as it is then what may be removed (above); the card's number is a count
of what was uploaded since, nothing more. What the phone keeps for it (`free-space-offer.json` in the app's private
files) is that count, the account's id and two times, no names; a sign-out deletes all of it except Don't ask again.
After an upload that can still remove its files ("Remove from phone"), the same reason is given where that button
is: on the upload screen, and since 2.19 also in the dialog shown when an upload finishes (`mobile/src/UploadDone.tsx`).

## Duplicates and similar photos

Web (account menu) and Android (Account) list photos that are there more than once or look nearly the same, so the
extra ones can go to the trash (restorable for 30 days). Everything is worked out on the device from what it has
already decrypted; nothing new is stored or sent, apart from the usual trash request for what the person chose.

- **Exact duplicates:** the same file. Newer uploads carry the original's SHA-256 in their encrypted metadata
  (`sha256`, docs/CRYPTO.md): equal hashes are the same file whatever the names, and different hashes never are. Older
  items have none; for them the same size in bytes and the same capture time (to the millisecond) count whatever the
  name ("IMG_1.jpg" and "IMG_1 (1).jpg", the same photo uploaded from two devices), as long as the pixel size agrees
  (either way round) where both know it; the same name, size and capture time count as before. An older item joins a
  group only if it matches every member without a hash, so groups are never chained together. Videos and other files
  count too.
- **Similar photos:** photos whose image vectors (the search index above)
  have a cosine of at least 0.92 and that were taken at most 5 minutes apart: bursts and near-identical series. Every
  photo in a group is that close to every other one (complete linkage), so a slow series is never chained into one
  big group. Photos are sorted by capture time and each is compared only with the next 24 within the window, so a
  library of 50,000 needs well under a million comparisons. Only one copy of an exact duplicate takes part. Photos
  without an entry yet are left out; with search off, only exact duplicates.
- **What was checked:** the screen always says it: how many photos and videos were checked for exact copies, and for
  similar photos whether search is off (with the way to turn it on: Account › Search and people on Android; on the
  web, which can't index, the Android app), how many of the photos are indexed ("X of Y"), or that all were
  compared. With search off or only part indexed it says "No exact copies found", never "No duplicates found".
- **Which to keep:** one the person's own devices made (its key wrapped with the master key, or on Android this
  phone's own upload) before one whose key is only sealed to the public key, which anyone holding that key could have
  added with any details; then the highest resolution, then the largest file, then one with a location, then the
  earliest upload. All others in a group are chosen for the trash; the person can change that. Items that couldn't be verified
  and the trash are never included.

The grouping is one module shared by both apps (`web/src/cleanup/duplicates.ts`, `@cleanup` on Android). The web app
scores the pairs in its search worker; on Android the native index scores them (`indexScores`), so the vectors never
leave native memory.

Hugging Face is a trademark of Hugging Face, Inc. Cipherfilm is not affiliated with or endorsed by Hugging Face.
