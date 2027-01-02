# CRYPTO.md (draft v1)

All cryptography uses **libsodium** (WASM in the browser: the standard build on the main thread, the sumo build with Argon2 only in the sign-in worker; native libsodium in the Android app). No custom primitives; the only "construction" is composition of libsodium calls described here. The server uses `golang.org/x/crypto/argon2` only to hash the already-derived auth key.

Notation: `||` concat; `KDF(key, ctx, id)` = `crypto_kdf_derive_from_key(32, id, ctx[8], key)`; `AEAD` = `crypto_aead_xchacha20poly1305_ietf` (random 24-byte nonce, prepended); `SS` = `crypto_secretstream_xchacha20poly1305`.

## 1. Key hierarchy

```
password ──Argon2id(salt, params)──► root (32 B) ──KDF(root,"AUTHKEY1",1)──► authKey -> server stores argon2id(authKey)
                                              └──KDF(root,"KEKWRAP1",2)──► KEK     -> wraps masterKey

recoveryKey (32 random B, shown as 24 words)
   ├─► recoveryAuth = KDF(recoveryKey, "RECAUTH1", 1)   -> server stores argon2id(recoveryAuth)
   └─► recoveryKEK  = KDF(recoveryKey, "RECWRAP1", 2)   -> wraps masterKey

passkey PRF secret (32 B per sign-in passkey, PRF over salt = SHA-256("cipherfilm prf unlock v1"))
   └─► prfKEK = KDF(prf, "PRFWRAP1", 1)                -> wraps masterKey, per passkey

masterKey (32 random B)
   ├─► wrapped by KEK            (wrapped_master_pw)
   ├─► wrapped by recoveryKEK    (wrapped_master_recovery)
   ├─► wrapped by prfKEK         (wrapped_master_prf, one per sign-in passkey)
   ├─► wraps X25519 secret key   (wrapped_privkey)
   ├─► signing key (Ed25519 + ML-DSA-44) = from KDF(masterKey, "SIGNED25"/"SIGNMLDS", 1), derived (Sharing, below)
   ├─► wraps each share key K_S of the account's own shares, and each share link's secret (Sharing, below)
   ├─► albumKey / album name key = KDF(masterKey, "ALBUMNAM", 0)
   └─► wraps each itemKey        (wrapped_item_key)

itemKey (32 random B per item)
   ├─► metaKey    = KDF(itemKey, "ITEMMETA", 0)   encrypts metadata JSON (AEAD)
   ├─► thumbKey   = KDF(itemKey, "ITEMTHMB", 0)   encrypts thumbnail
   ├─► prevKey    = KDF(itemKey, "ITEMPREV", 0)   encrypts preview
   └─► segKey[i]  = KDF(itemKey, "ITEMSEGM", i)   one SS stream per 4 MiB segment
```

The recoveryKey is high-entropy, so it is not stretched; its verifier is still hashed server-side so a DB leak does not reveal a usable `recoveryAuth`.

## 2. Password hashing

- Argon2id via `crypto_pwhash` (`ALG_ARGON2ID13`), 32-byte output (then split with `crypto_kdf`), salt 16 random bytes per user.
- Default params: `opslimit=3`, `memlimit=128 MiB` (since 2.18; 64 MiB before), for every new password: sign-up (also through single sign-on and an invitation), a password change, a recovery, and a new share link's password (docs/SHARING.md; a link keeps the settings it was made with). Stored per user as `{alg, ops, mem, salt, v}` (the client refuses KDF settings outside the server's own range, ops 2-10 and 32 MiB-1 GiB, unchanged). The recovery key is 256 random bits and not stretched, so its path has no Argon2. Measured (libsodium 1.0.23, p=1, Apple M5): headless Chromium 161 with libsodium.js (the web's sign-in worker) 3/64 MiB 85 ms, 2/128 MiB 115 ms, **3/128 MiB 177 ms**, 4/128 MiB 243 ms, 2/256 MiB 290 ms, 3/256 MiB 367 ms, 2/512 MiB 505 ms, 2/1 GiB 1.06 s; native libsodium (the C library the Android app runs; arm64 has no vectorised Argon2 in libsodium) about the same, 3/128 MiB 140-175 ms, 3/256 MiB 450 ms. Not measured on a phone (the shared emulator was in use, and an emulator on this Mac says little about a phone): Argon2 is bound by memory bandwidth and one core, where a mid-range phone is about 6-10 times slower than this desktop, a low-end one up to about 15 times, which puts 3/128 MiB at about 1-2 s on a mid-range phone (3 s on a low-end one) in the browser and the app alike, the old 3/64 MiB at half that. 256 MiB would double it again and is more than a low-end phone's browser tab can be sure to get; the time comes from memory, which is what makes guessing costly on GPUs, so the raise is to memory rather than passes. A device that can't get the memory says so ("This device didn't have enough free memory to check the password…", on Android "This phone…", in German too) instead of failing with a code: web/src/crypto/kdf.ts `KdfMemoryError` (libsodium.js throws, and native libsodium returns -1 into CfNativeModule.kt, when the allocation fails), passed out of the sign-in worker (kdf.worker.ts) as only that one flag. Settings below the default are raised at the next sign-in with the password (server/kdfupgrade.go, web and Android): the client, seeing them in `GET /api/auth/params`, derives from the same password a second `authKey`/`KEK` with `{max(ops, 3), max(mem, 128 MiB)}` and a fresh salt (accounts at the 64 MiB of 2.17 and before included), and sends `new_kdf` and `new_auth` with `POST /api/auth/login` itself, so the raise is authorised by exactly the sign-in's proof (the password and, with two-step sign-in on, the second step: it waits with the pending sign-in and goes on only when `POST /api/auth/login/2fa` accepts the code or passkey). The server takes only exactly those settings, and only for an account below the default (so this path can't set settings so costly that a phone with little memory can no longer sign in), and leaves the raise open for the session the sign-in starts (`kdf_upgrade: true` in the answer; 5 minutes, once, in memory). The client opens the master key, wraps it under the new `KEK`, checks the wrap opens, and finishes with `POST /api/auth/kdf-upgrade {new_auth, new_wrapped_master_pw}`: stored only from that session, with the same `new_auth` the sign-in sent (its SHA-256 was kept, so a stolen session cookie alone can't finish it), and only while the account still has the proof hash and settings the sign-in was checked against (a password change or recovery meanwhile wins) and, if the sign-in checked no second step, while two-step sign-in is still off. A server of 2.15.0 or before refuses the unknown fields (400, before it counts the attempt); the clients then send the same sign-in once more without them. The other devices get no notice of their own: the sign-in is shown to them already, the password stays the same, and older apps drop notice kinds they don't know. Then `kdf`, `auth_hash` and `wrapped_master_pw` change together; the master key, the recovery wrap, the private key and the sign-in passkeys' copies stay as they are. The wrap can't come with the sign-in itself: only the sign-in's answer brings the master key. It never fails a sign-in: if it doesn't go through, the next one tries again; a device that is short of memory for the stronger settings, or for both derivations at once (the web runs them side by side), signs in with the account's own settings alone and sends no raise (web/src/crypto/account.ts `loginProofs`). An app of 2.17 or before still offers a raise to 3/64 MiB, which the server no longer takes as exactly the default: that sign-in goes on without it, and the next one from an updated app raises. The calling browser gets a device cookie for the new password hash; the account's other signed-in devices get theirs with their next request, and before they send a password proof they fetch the settings again (`/api/me`), since another device may have raised them. Passkey sign-ins without a password skip it. In the activity log ("strengthened the password hash").
- Server-side: `argon2id(authKey, serverSalt, t=2, m=32 MiB, p=1)`; compared in constant time. Left as it is: `authKey` is a 256-bit key, not a password, so this hash adds no protection against guessing (that is the client's Argon2id) and only keeps a database copy from giving out a usable proof; raising it would only make each sign-in cost the server more memory under load. Unknown e-mails get a deterministic fake salt (`HMAC(serverSecret, email)`) with the default settings (the server's `defaultOps`/`defaultMem`, which `web/src/crypto/kdfdefault.test.ts` checks against the client's) and the same timing path, to resist enumeration; real settings are sent in exactly the same form. `GET /api/auth/params` answers each source 60 times per 15 minutes (a browser with a valid device cookie for the account isn't counted), because an account whose stored settings differ from the default, or whose salt changes with a new password, can still be told from an unknown address by someone who asks often.

## 3. Wrapping format

`wrapped = 0x01 || nonce(24) || AEAD(plaintext=key, ad=ctx || 0x00 || owner, key=wrapper)`

`ctx` is a fixed ASCII label per slot (e.g. `"wrap/master/pw"`) and `owner` is the normalised e-mail for account keys (immutable in v1) or the item id for item keys, so a wrapped blob cannot be replayed in another slot or for another owner. Versioned by the first byte. A passkey's copy of the master key (`"wrap/master/prf"`) has `owner = email || 0x00 || credential id` (the id as base64url without padding, as the server stores it), so the AD is `"wrap/master/prf" || 0x00 || email || 0x00 || credId` and a copy can't be moved to another passkey.

**Item keys from the Android background backup (version 2, read only).** The background has no master key, so up to 2.15.0 it could seal a new item key to the account's X25519 public key instead (since then it seals with version 3 only, below; version 2 is still read, and moved off X25519):

`wrapped = 0x02 || crypto_box_seal(plaintext = itemKey(32) || itemId(16 raw bytes), pk)` (97 bytes)

The item id inside the sealed plaintext binds the key to its item, as the AD does for version 1. The app pins `pk` when backup is turned on, after checking it equals `scalarmult_base(sk)` for the private key it opens with the master key, so a server that later swaps the stored public key cannot redirect new uploads to a key of its own. Readers (web, Android, `cipherfilm-decrypt`, the `cipherfilm` command-line tool) open such keys with the private key from `wrapped_privkey` and compute the public half themselves. Consequence: the backup can add items but read none. The same is true of anyone who holds the public key — including the server — so the server could insert items into a library (it still cannot read any); this is the price of uploading without the master key. Test vector: `tools/decrypt/testdata/vectors.json` (`sealed`).

**Sealed blobs, version 3 (post-quantum).** Version 2 rests on X25519 alone: whoever keeps a copy of the server's data
today could open those blobs once a large quantum computer can compute the private key from the stored public key
("harvest now, decrypt later"). Version 3 seals to a second account key pair, **X-Wing** (`crypto_kem_xwing`,
X25519 combined with ML-KEM-768; a blob stays closed while either of the two holds):

```
kemSeed            = KDF(masterKey, "KEMSEED1", 1)
(kemPk, kemSk)     = crypto_kem_xwing_seed_keypair(kemSeed)        kemPk 1216 B, kemSk 32 B
(ct, ss)           = crypto_kem_xwing_enc(kemPk)                   ct 1120 B, ss 32 B
key                = KDF(ss, "SEALEDV3", 1)
wrapped            = 0x03 || ct(1120) || nonce(24) || AEAD(plaintext, ad = label, key)
```

`label` is `"sealed/item"` for an item key and `"sealed/index"` for an index entry; the plaintexts are the same as in
version 2 (`itemKey(32) || itemId(16)`, and `itemId(16) || sodium_pad(JSON, 512)`), so an item key is 1209 bytes.
The key pair is derived, not stored: every client that holds the master key computes it, so a password change or a
recovery keeps it. The server stores only `kem_pubkey` (account bundle, `PUT /api/me/kem-pubkey`); the clients that
hold the master key set it when it is missing or differs from the one they compute, and the web sends it with a new
account's key bundle (setup, invite acceptance), so an account has one from the start. Setting it later, the first
time or in place of another, takes the answer to a possession challenge (`POST /api/me/kem-pubkey/challenge`: 32
random bytes sealed to `users.pubkey` with `crypto_box_seal`, kept for the session for 5 minutes, used once;
`possession = BLAKE2b-256(key = secret, "cipherfilm/kem-possession/v1" ‖ 0 ‖ user_id ‖ 0 ‖ kem_pubkey)`, web/src/crypto/
sign.ts `kemPossessionProof`, the secret refused unless exactly 32 bytes), or, to replace one, the password proof and
the second step (`current_auth`, `code`/`passkey`); without either the server answers 403 `possession`. The same key
again takes the session alone and changes nothing. A 2.15.0 app sends no answer: refused, it leaves the key as it is.
The challenge is sealed with X25519 alone on purpose: a live, one-time, session-bound proof, of no use once answered
(docs/THREAT_MODEL.md, "A quantum computer later"). The Android background backup
pins `kemPk` the same way it pins the X25519 key (only after checking it against the one it derives from the master
key) and seals new item keys and index entries with version 3; the unlocked app's indexer seals to the `kemPk` it
computes from the master key. Every reader opens versions 2 and 3.

**Nothing is written as version 2 any more** (from the version after 2.15.0). No client has a version-2 writer: not the web, not the
Android background backup or search indexer, not the `cipherfilm` command-line tool (which has the master key and
always wraps as version 1). Without a pinned `kemPk` (backup or search turned on by an older app, not unlocked since),
or with a server whose bundle has no `kem_pubkey` field (one from before 2.15.0, rolled back, or one trying to get
version 2 back), the background backup and indexer pause and the Backup screen (or search's status) says why: the
next unlock pins the key, and every 2.15+ app publishes it. A server can't downgrade a phone this way, pinned or not,
whatever user id it reports. The server refuses a new version-2 item key at finalize and a new version-2 index entry
(`400`, code `sealed_v2_retired`), so an older app (before 2.15.0) can no longer add X25519-only blobs either; it has
to be updated. Version-2 blobs already stored are kept, listed and served, and `rewrap` still replaces them.

Existing version-2 blobs are moved off X25519 (`POST /api/items/{id}/rewrap`, which replaces a version-2 key by a
version-1 or a version-3 key, and a version-3 key only by a version-1 key, never anything by version 2 and never a
version-1 key, and only if it is still the one the server read; web/src/crypto/reseal.ts):

- An item key that the phone's own-upload record proves it uploaded is wrapped again by that phone under the master
  key as version 1 (mobile/src/rewrap.ts), version 2 or version 3: the phone's background backup seals its uploads
  as version 3 (it has no master key), and once the app is unlocked they become version 1 like the uploads of the
  owner's other devices, so the web edits them and their metadata versions aren't among those that make room in the
  version store.
- Any other version-2 item key is sealed again to the account's X-Wing key as version 3 by any unlocked web or
  Android client of the owner (web/src/rewrap.ts, mobile/src/rewrap.ts), with the key pair computed from the master
  key (never the server's copy of `kem_pubkey`), so items from a phone that is no longer used don't stay X25519-only.
  Never as version 1: anyone holding the public key, the server included, can make a version-2 key, and version 1
  counts as made by the owner's devices (docs/THREAT_MODEL.md, "Server inserts items"), so a key whose origin a
  client can't prove stays a sealed one (version 3 is no more than version 2 was: also made with a public key).
- Only while no signed-in Android app of the account is older than 2.15.0, the first to open version 3: the app says
  its version with every request (`X-CF-App`, kept per session, server/appversion.go), and the account bundle says
  `old_android_apps: true` while any live session of the Android app is older or never said it (2.15.0 and before
  count as old, so re-sealing waits until every Android app of the account runs this version). The clients re-seal
  only on an explicit `false`; a server that doesn't say (2.15.0) gets nothing. A browser or the upload tool doesn't
  count: their readers are served with the server. The version is only the device's word; it only holds back the
  account's own clients, so a lie gets nobody anything (at worst an old app shows a re-sealed item as one it can't
  open until it is updated; nothing is deleted).
- Only keys whose item the server created more than 90 days ago (`RESEAL_AFTER_S`), so the uploading phone, if still
  in use, moves its own to version 1 first, at its next unlock. Once another device has sealed one to version 3, the
  uploading phone no longer knows it as its own (its record holds the version-2 key it sent): the photo stays readable
  everywhere, but Free up space no longer offers its original and the location isn't added from it. Why 90 days and
  nothing more elaborate: a session ends after at most 30 days unused (a background upload counts as use), and a
  signed-out phone deletes its own-upload record, so a phone gone that long can't make version 1 anyway; the wait is
  for a phone that keeps backing up but isn't unlocked, and every phone with version-2 uploads that has run 2.15.0
  unlocked once has already moved them. Having the server record which session uploaded an item would keep more per
  item and still be only the server's word.
- The version-3 key is about 1.1 KB larger and counts toward the storage limit (413 when it would go over; the client
  stops for that unlock, as on a 400 from a 2.15.0 server, which takes only version 1).
- Every client checks before it sends a new key that it opens, with the master key or the X-Wing pair, back to the
  very item key that opened the item's metadata; a wrong key would make the item unreadable. Two devices moving the
  same key at once: the first wins, the other gets 409 and leaves it. The background backup (no master key) never
  re-wraps; the server can't tell a session's requests apart, but a session cookie alone could already delete items
  for good (trash, purge), so the endpoint gives it nothing new.
- The indexing phone seals the index entries again as version 3 (the device that indexes next takes over from one that
  is gone, docs/SEARCH.md).

None of this helps against a copy taken before; it stops X25519-only blobs from staying. Version 3 needs current readers on every device of the account: an older app or command-line tool shows a
version-3 item as one it can't open (nothing is deleted). Test vectors: `tools/decrypt/testdata/xwing.json` (made by `xwing-gen.c` with libsodium; the
command-line tools compute X-Wing from Go's `crypto/mlkem`, `crypto/ecdh` and `crypto/sha3` and must match them), and
the official X-Wing vectors of draft-connolly-cfrg-xwing-kem-11, unchanged since -05 (`xwing-official.json`, source in
`xwing-official.txt`): seed → key pair, encapsulation seed → ciphertext and shared secret, and decapsulation, checked on
the web's libsodium.js, the Android app's libsodium stand-in, both Go tools, and native libsodium (`xwing-check.c`, run
by hand). This is that draft's X-Wing exactly: the 32-byte seed expanded with SHAKE256, and
`ss = SHA3-256(ss_M || ss_X || ct_X || pk_X || "\.//^\")`. Every implementation refuses a ciphertext that isn't 1120
bytes and an all-zero X25519 shared secret (a low-order point).

### Search index entries and the people list

Index entries (what the phone found in a photo) use the sealed format too, with the item id inside. New entries are
version 3 (X-Wing, label `"sealed/index"`, §3): `0x03 ‖ ct ‖ nonce ‖ AEAD(item id (16 bytes) ‖ sodium_pad(JSON, 512))`.
Version 2 (`0x02 ‖ crypto_box_seal(…, account public key)`) is only read: the server refuses it for new writes
(`server/index.go`), serves the entries stored before, and the indexing phone seals those again as version 3.
Readers reject an entry whose id differs from the item's. Anyone with the public key can make an entry, so an
entry an unlocked device computed carries a tag inside the JSON, `a = base64url(BLAKE2b-256(key = KDF(master,
"IDXAUTH1", 1), "cipherfilm/index-auth/v1" ‖ 0x00 ‖ item id (16 bytes) ‖ UTF-8 JSON of [m, clip, faces as [box, score,
emb]]))` (missing parts as `null`); only faces of entries whose tag checks decide what a partner share limited to people
adds (docs/SEARCH.md "Vouched faces"). Entries without one (the background indexer's, older apps') still open for
search. Text read in a photo is inside the same
JSON (`t`, padded with spaces to exactly 1022 bytes, with `o` naming the text model), so how much text a photo has
doesn't change the entry's size. The people list (names) is
`seal(pad(JSON, 1024), kdf(master, "PEOPLEST", 0), "blob/people", user id)`; the custom reviews (docs/MEMORIES.md)
`seal(pad(JSON, 4096), kdf(master, "REVIEWST", 0), "blob/reviews", user id)`. The Android app keeps the opened index
between unlocks in its cache, encrypted with AEAD under `KDF(master, "IDXCOPY1", 1)` with
`ad = "cipherfilm search index copy v1|" ‖ user id ‖ "|" ‖ model family`, and deletes it at sign-out. Details:
docs/SEARCH.md.

### Sharing (shared albums, share links, contacts)

The full design is docs/SHARING.md; these are the formats, as built in `web/src/crypto/sign.ts`, `share.ts`,
`link.ts` and `contacts.ts` (shared with Android through `@crypto/*`) and read by the server
(`server/sharekeys.go`) and the `cipherfilm` command-line tool (`tools/cmd/cipherfilm/sign.go`, `share.go`). Integers are
big-endian; an epoch inside an associated-data string is decimal; `H(x)` = BLAKE2b-256 without a key;
`id16` = the 16 raw bytes of a server id.

KDF contexts (all 8 bytes, unique with the ones above):

| Context | From, id | For |
|---|---|---|
| `SIGNED25` | master key, 1 | Ed25519 seed of the account's signing key |
| `SIGNMLDS` | master key, 1 | ML-DSA-44 seed of the account's signing key |
| `CONTACTS` | master key, 0 | the contacts document |
| `SHARENAM` | share key `K_S`, epoch | the share's name |
| `SHAREMET` | item key, 0 | the shared copy of an item's metadata |
| `LINKLOOK` | link secret `f`, 1 | a link's lookup value |
| `LINKKEY1` | link secret `f`, 1 | a link key's base |
| `LINKAUTH` | link key `K_L`, 1 | a link's access proof |
| `SHARECMT` | share key `K_S`, epoch | the comment key of that epoch (comments in shared albums) |

```
signing key   sig_pubkey = 0x01 || Ed25519 pk(32) || ML-DSA-44 pk(1312)                      1345 B, derived, not stored
signature     sig = 0x01 || Ed25519(M)(64) || ML-DSA-44(M, context "cipherfilm")(2420), M = label || 0x00 || payload
              valid only if both halves verify; labels "cipherfilm/identity/v1", "cipherfilm/roster/v1"
fingerprint   fp = H("cipherfilm/fp/v1" || sig_pubkey)
safety no.    BLAKE2b-512("cipherfilm/pair/v2" || min(fpA, fpB) || max(fpA, fpB)), first 60 bytes as 12 x (u40 mod 100000):
              60 digits, ~199 bits (Verify encryption; until 2.16: pair/v1, 32 bytes, 6 groups)
verify QR     "cfverify:" || base64url(0x01 || id16(lo) || fp(lo) || id16(hi) || fp(hi)), lo < hi by user id, 97 B;
              a scan matches only with both user ids and both fingerprints equal (web/src/crypto/verify.ts)
identity      P = id16(user_id) || u16(len) || e-mail (normalised) || sig_pubkey || pubkey(32) || kem_pubkey(1216)

share key     K_S = 32 random bytes per share and epoch (epochs 1 to 2^31 - 1)
owner copy    wrap(K_S, master, "wrap/share/own", share_id ":" epoch)                                   73 B
grant         0x03 || ct(1120) || nonce(24) || AEAD(K_S || u32(epoch) || id16(share_id),                  1213 B
                  ad = "sealed/share" 0x00 share_id 0x00 recipient_id 0x00 epoch, key = KDF(ss, "SEALEDV3", 1))
item key      wrap(itemKey, K_S, "wrap/share/item", share_id ":" epoch ":" item_id)                     73 B
share name    wrap(pad(name, 64), KDF(K_S, "SHARENAM", epoch), "share/name", share_id ":" epoch)
shared meta   wrap(pad(JSON, 256), KDF(itemKey, "SHAREMET", 0), "share/meta", share_id ":" item_id)
comment       ct = wrap(pad(UTF-8 text, 64), KDF(K_S, "SHARECMT", epoch), "share/comment",
                   share_id ":" epoch ":" (item_id | "album") ":" comment_id ":" author_id)
              signed by the author: "cipherfilm/comment/v1" over id16(share_id) || u32(epoch) || u8(1 album, 2 item)
                   || id16(item_id or zeros) || id16(comment_id) || id16(author_id) || u64(ts) || H(ct)
              older epochs: wrap(K_C(e), K_C(e+1), "wrap/share/cprev", share_id ":" e), sent at a new epoch
roster        P = id16(share_id) || id16(owner_id) || u8(kind 1 album, 2 selection) || u64(seq) || u32(epoch)
                  || H(name blob) || u16(n) || n x [id16(user_id) || fp || H(grant) || u8(role 1 view, 2 add)]
                  || u16(m) || m x [id16(link_id) || H(wrapped key) || u64(expires_at) || u8(has_password)]
              members and links strictly ascending by id, the owner not a member; signed by the owner

link          f = 32 random bytes, only in the URL fragment (/s#base64url(f), 43 characters)
              lookup = KDF(f, "LINKLOOK", 1), base = KDF(f, "LINKKEY1", 1)
              K_L = base, or with a password BLAKE2b-256(key = base, "cipherfilm link password v1" ||
                    Argon2id(32, NFC(password), salt(16), ops, mem))
              access = KDF(K_L, "LINKAUTH", 1); the server stores SHA-256(lookup) and SHA-256(access)
              wrapped = wrap(K_S, K_L, "wrap/link/key", link_id ":" epoch)
              owner copy = wrap(f || K_L, master, "wrap/link/own", link_id), 105 B, for a password link (never the
                    password); without a password wrap(f, ...), 73 B, K_L comes from f

contacts      wrap(pad(JSON, 1024), KDF(master, "CONTACTS", 0), "blob/contacts", user_id)
              {"v": n, "c": {"<user_id>": {"e", "k": b64 sig_pubkey, "at", "ok"}}}; v rises at every write
```

The shared copy of the metadata keeps only `name`, `mime`, `size`, `lastModified`, `capture_ts`, `width`, `height`,
`duration`, `edit`, `mv`, and `gps` only when the person adding chose "Include places" (an allow-list, applied again
when it is read). Readers refuse: a grant for another person, share or epoch (both the AD and the plaintext carry
them); a wrap under another epoch, share, item or link; a roster that doesn't verify against the owner's pinned key,
that is older than one the device saw, names another share, owner, kind or epoch, lacks the reader's own entry with its
fingerprint and grant hash, or doesn't hash the name blob it came with; a contacts document older than the newest the
device saw. A link's Argon2id settings must be in the sign-in range (ops 2-10, 32 MiB-1 GiB). Test vectors:
`tools/decrypt/testdata/sharing.json` (written by `web/src/crypto/vectors.gen.test.ts` with fixed keys, nonces and
X-Wing encapsulation seed: byte-exact everywhere except the ML-DSA halves, which libsodium randomises and checkers
verify), checked by the web, Android's libsodium stand-in, both Go tools and the server's own code.

## 4. File (item) format

Plaintext file is cut into **segments of 4 MiB** (last one shorter). Each segment is an independent libsodium secretstream under `segKey[i]`:

```
segment_i = SS.header(24) || SS.chunk_0 || SS.chunk_1 || ...
chunk plaintext size = 64 KiB (last chunk of the segment carries TAG_FINAL)
ad for every chunk = "seg" || itemId || u32(i) || u32(segment_count) || u64(total_size)
```

- Binding `i`, `segment_count`, `total_size` and the item id into the AD means segments cannot be reordered, dropped, duplicated, truncated or moved between items without an authentication failure. `TAG_FINAL` per segment catches truncation within a segment.
- The authoritative `total_size` also lives in the encrypted metadata and the client rejects an item whose server-declared size differs; `segment_count` is bound through the associated data and must equal `ceil(total_size / 4 MiB)` (at least 1).
- Independent segments give: parallel and resumable upload, retry per segment, and random access (a Range request maps to segment + chunk offsets, so video seeking works).
- Thumbnail and preview: single-shot AEAD, `ad = "thumb"|"preview" || itemId` (single-shot AEAD via the wrap format, so the label and owner are joined with a NUL byte).
- Metadata: JSON (`name`, `mime`, `size`, `lastModified`, `capture_ts`, `width`, `height`, `duration`, `gps`, `make`, `model`, `sha256`) padded to a multiple of 256 B (small leak reduction), single-shot AEAD under `metaKey`, `ad = "meta" || itemId`.
  `sha256` (optional, written by uploads from the web and Android apps and the `cipherfilm` command-line import since
  it was added) is the SHA-256 of the plaintext original as 64 lowercase hex characters, computed from the segments as they
  are read for encryption (the command-line import reads the file once more alongside). It only lets the apps find the
  same file again (Duplicates, docs/SEARCH.md); clients drop a value of any other form, and older clients and
  `cipherfilm-decrypt` ignore the field. Older items have none. (Earlier versions of this list named a
  `content_hash` that no client ever wrote; `sha256` is that field.)
  Edits (docs/EDITING.md) add the optional `edit` (turn, crop, picture version) and `orig` (date and place before the
  person changed them); the thumbnail and preview made for an edit replace the old ones under the same subkeys and `ad`.
  The archive and the locked folder (docs/EDITING.md) add the optional `archived: true` and `locked: true`; only
  `true` counts, anything else is dropped after decrypting. Like an edit, a move writes the next version.
  Motion photos and Live Photos (docs/MOTION.md) add the optional `motion: {id, from}` on a photo (the item id of its
  video, `"file"` or `"pair"`) and `motion_of` (the photo's item id) on that video, which is an ordinary item with its
  own item key; no new key, label or format. Only a pair that names each other in the same list counts as linked.
  **Metadata version** `mv` (optional integer, `web/src/crypto/metaVersion.ts`): every change of the metadata (an edit,
  a new date or place, a place added afterwards, a move to or from the archive or the locked folder) writes it one
  higher than the metadata it changes; an upload writes
  none (version 0). The `ad` binds the metadata to its item but not to a point in time, so a server could hand out an
  older sealed copy it kept. The web and Android apps remember the highest version they have seen per item (item ids
  and numbers only, at most 50,000 items, of which at most 10,000 of items whose key is only sealed to a public key,
  whose oldest make room; the device's own changes are always recorded; in the browser's storage or the app's
  private files under a name derived from the account's public key, deleted at sign-out) and
  never show a lower one: the newer metadata decrypted since the last lock stays; without it (after a lock or a
  restart) the item is marked stale and is never downloaded, shared or saved as the original by default (a copy with
  no place). Older clients keep or ignore the field; `cipherfilm-decrypt` ignores it.

Failure policy: any AEAD failure aborts decryption for that object, nothing is rendered, and the UI shows a "could not be verified" placeholder.

## 5. Authentication and sessions

- Login: `POST auth` with `authKey`; server verifies, issues a random 256-bit session token in an `HttpOnly; Secure; SameSite=Strict; Path=/` cookie (`__Host-` prefix). Only `SHA-256(token)` is stored. CSRF: double-submit token derived per session plus a required custom header and Origin check.
- Two-step sign-in (optional, server/twofactor.go): for such an account the password step answers 401 `two_factor_required` with only a pending token (random 256 bits, stored as SHA-256 in memory, 5 minutes, single use); `POST /api/auth/login/2fa` with that token and a TOTP code (RFC 6238: HMAC-SHA-1, 6 digits, 30 s, ±1 step, each step accepted once) or a recovery code (80 random bits; stored as `HMAC-SHA256(HMAC(serverSecret, label), user id ‖ code)`) then issues the session and the bundle below. The client keeps the `KEK` derived in the password step in memory until then and zeroes it on success, on "start over" and on expiry. The TOTP secret is stored as `AES-256-GCM(key = HMAC(serverSecret, label), ad = "totp|" ‖ slot ‖ "|" ‖ user id)`. None of this touches the key hierarchy: two-step sign-in guards the session, not the keys.
- Passkeys (server/passkeys.go, WebAuthn via go-webauthn) are the same kind of second step: `POST /api/auth/login/2fa/passkey` with the pending token returns a challenge (32 random bytes) bound to that pending sign-in, and `POST /api/auth/login/2fa` with the token and the passkey's assertion (signed over the relying party id = the server's name and the challenge, origin `https://<name>` or the Android app's `android:apk-key-hash:<SHA-256 of its signing certificate>`) issues the session. The credential record (public key, signature counter, transports, AAGUID, flags) is stored as `AES-256-GCM(key = HMAC(serverSecret, "cipherfilm passkey at rest v1"), ad = "passkey|" ‖ user id ‖ "|" ‖ credential id)`. When a passkey is made the clients ask for `prf: {}` (no evaluation, only so a security key turns hmac-secret on; it can't be turned on later); no largeBlob. A passkey of two-step sign-in is never asked for a PRF value and never derives or unwraps a key; sign-in passkeys (below) are a list of their own.
- **Sign-in passkeys** (optional; server/signinpasskeys.go), a list apart from the passkeys of two-step sign-in (one passkey can be in both: `second_step` on the final `PUT`, or `POST /api/me/signin-passkeys/{id}/second-step` with the proof a second step needs; both lists give each passkey's `cred_id`, so the web's Account › Passkeys shows such a passkey once, with both uses). Adding one: `POST /api/me/signin-passkeys/begin` with the password proof (and the second step while two-step sign-in is on) gives creation options with `residentKey: required`, `userVerification: required` and `extensions.prf = {}`; `POST …/check` with the new passkey (UV flag required) gives request options for that passkey only, with the PRF salt below; the client reads `prf.results.first`, wraps the master key and sends `PUT /api/me/signin-passkeys` with that answer (without its extension results) and the copy, and only then is the passkey stored. In detail, as 2.12.0 did it per two-step passkey: the challenge has `userVerification: required` and `extensions.prf.eval.first = SHA-256("cipherfilm prf unlock v1")` (the clients always put in this salt themselves, never one from the server). The client reads `prf.results.first` (32 bytes), wraps the master key under `KDF(prf, "PRFWRAP1", 1)` (§3, owner as above), opens it again to check, and sends the answer **without its extension results** and the 73-byte copy; the server refuses an answer that carries PRF results. Signing in: `POST /api/auth/passkey/begin` (no e-mail; a discoverable request, the same for everyone; a token for this one challenge) and `POST /api/auth/passkey` with the answer; a right one with the UV flag, from a sign-in passkey, starts a session and returns the usual bundle plus `wrapped_master_prf` and `cred_id`. The client opens the copy and accepts the master key only if it opens `wrapped_privkey`; otherwise it ends the session. A passkey of two-step sign-in gets `403 passkey_no_unlock` and no session. A signed-in browser that dropped its key unlocks the same way with `POST /api/me/unlock/passkey(/begin)` (no new session). One fixed salt rather than one per passkey: the server can't know which passkey will answer a request without an e-mail, and the PRF output differs per credential anyway; `salt_v` (1) is stored with each copy for a later change. An app that goes through the browser (Android for a private server) puts a one-time X-Wing public key in the `/passkey` address (`xpk`, 1216 bytes, a fresh pair per request from random bytes); the page returns `sealed_prf3 = 0x03 || ct(1120) || nonce(24) || AEAD(prf, ad = "sealed/prf", key = KDF(ss, "SEALEDV3", 1))` (the version 3 sealed format of §3, 1193 bytes) with the answer, and the app opens it with the one-time secret key and wipes that key (web/src/crypto/handoff.ts; test vector `tools/decrypt/testdata/handoff.json`). X-Wing only, since 2.17.0: the app sends `xpk` alone and takes nothing but `sealed_prf3`, and the page seals only to `xpk`. The one-time X25519 form of 2.15.0 and before (`pk`, answered with `sealed_prf = crypto_box_seal(prf, pk)`) is gone: a hand-off that brings only `pk` (an app of 2.15.0 or before) gets no passkey prompt; the page says to update the app and returns `error=update_app`, and an app of 2.17 shows "update the app" for that answer. A 2.16 app sends `pk` next to `xpk`; the page ignores `pk`. A 2.17 app against a server whose page is from 2.15.0 or before gets no unlock that way until the server is updated. A password change or a recovery keeps the sign-in passkeys: the master key stays the same, so the copies still open (docs/THREAT_MODEL.md says what that means). 2.12.0 kept the copies per two-step passkey (`passkey_unlock`); the server moves those to sign-in passkeys once, with the same credential and copy. On Android's browser path the `/passkey` page served by the server evaluates the PRF, so there the server is trusted as for the web app (docs/THREAT_MODEL.md, "Sign-in passkeys"); Android's own passkey dialog is asked only for `challenge`, `rpId`, `allowCredentials`, `userVerification` and `timeout`, and its extension results are dropped, for every passkey prompt. Test vector: `tools/decrypt/testdata/prf.json` (web and `tools/decrypt` check it).
- Single sign-on (optional; server/sso.go, docs/SSO.md) touches no key: OpenID Connect's authorization code flow with PKCE (S256), state and nonce (random 256 bits each, kept in memory for 10 minutes, single use, bound to the browser by an HttpOnly cookie whose SHA-256 is kept), the ID token verified against the identity provider's JWKS (go-oidc) and for nonce, `azp` and `iat`. It ends in a one-time result that only says which account (or a new one) it is; the client then sends the normal password proof with it (`POST /api/auth/login` with `sso`), so a session and `wrapped_master_pw` still need the password, and the second step follows as usual unless the administrator let the identity provider count as it. Signing up through it sends the same key bundle as an invite (`POST /api/auth/sso/signup`). The Android app's round trip goes through the browser and brings back a one-time code that the server exchanges only together with the verifier `v` (32 random bytes) whose `base64url(SHA-256(v))` the app sent at the start, in its own request (`POST /api/auth/sso/app`) for a one-time start token the browser then opens `/api/auth/sso/start?t=` with. The client secret set in Admin is stored as `AES-256-GCM(key = HMAC(serverSecret, "cipherfilm sso client secret at rest v1"), ad = "sso-client-secret")`.
- The server returns `wrapped_master_pw`; the browser derives `KEK` from the password again and unwraps. A wrong password fails at Argon2/AEAD locally, and also at server-side auth.
- Password change (web since 2.16, Android since 2.18: Account › Change password): verify current, derive new `authKey`/`KEK` with a fresh salt, re-wrap `masterKey`, and make a new recovery key (as `POST /api/auth/recovery-key` does: `new_wrapped_master_recovery`, `new_recovery_verifier`), shown to the person first (24 words, with Copy and Download on the web, Copy and Share on Android, then "I've saved it"); only then do both go in one `POST /api/auth/password` (with the second step while two-step sign-in is on), stored in one transaction (the new key counts as made by this device; open recoveries end; in the activity log and told to the account's devices as a new recovery key is), and the other sessions are invalidated. The old recovery key stops working, whoever made it, at the same moment as the old password: there is no state after a 200 in which either still works, and a change that fails (refused, a wrong second step, a database error) stores nothing, so the old password and old key both keep working (server/pwrotate_test.go). Leaving the key screen before saving changes nothing, so there is no "saved but not yet written down" state and nothing to remind of: the new words exist only in that screen's memory and are never stored, on the device or the server; a second try makes new ones. A lost answer is found by the change's KDF settings on the server (`GET /api/me`), so a retry never sends the old password again. The other devices are told why they were signed out: their next request gets `X-CF-Session: revoked` with `X-CF-Session-Reason: password_recovery_key` (`password` when an older client kept the key, `recovered` after a recovery; none for Account › Devices), and the sign-in screen says that the password was changed elsewhere and the recovery key replaced (older apps read only `X-CF-Session` and say "signed out from another device"). The words are made with the app's own SHA-256 checksum (crypto/sha256.ts) rather than WebCrypto's, which the Android app's engine lacks; the words are the same. Test vector: `tools/decrypt/testdata/rotate.json` (web/src/crypto/rotate.test.ts and tools/decrypt check that the new password and new words open the same master key, and the old words only the old wrap). The new fields are optional: a client of 2.15.0 or before sends neither, and its change keeps the recovery key as it is (then, if that key was made from another session, the changing device is told again where; the answer has `recovery_key_elsewhere`). The answer's `recovery_key_replaced` says the new key was stored. Data is not re-encrypted.
- Recovery: user enters e-mail + 24 words; client derives `recoveryAuth`, server verifies, returns `wrapped_master_recovery`; client unwraps `masterKey`, sets a new password (new salt, new wrap), and **rotates the recovery key** (new `wrapped_master_recovery` + new verifier) shown once again. The server requires the new key with every recovery (`POST /api/auth/recover/finish` refuses one without it), so a recovery can't keep the old key; every device is signed out with `X-CF-Session-Reason: recovered`. Recovery is on the web only; the Android app sends the person there.
- Administrator password reset: there is none, by design (the server console's `reset-password` says why): the password unlocks the person's keys, and neither the server nor an administrator has them. An administrator can turn off two-step sign-in, disable or delete an account; none of these touches the password or the recovery key.

### Connecting a phone with a QR code (pairing)

A browser that is signed in and unlocked signs the Android app in without the password (web/src/pair.ts,
web/src/crypto/pair.ts shared with Android, mobile/src/pair.ts, server/pair.go). The server relays and starts the
session; it never sees the master key and can't put its own key in unnoticed.

1. **Start.** Account › Connect a phone: `POST /api/pair/start` gives a random 128-bit `id` (2 minutes, single use,
   bound to that browser session; a new one ends the session's earlier one). The browser makes a 32-byte secret `s`,
   never sent, and shows the plain text `CIPHERFILM PAIR1 <https origin> <id> <b64url(s)>` (not an address, so the
   phone's camera app hands it to no app; up to 2.18 `cipherfilm://pair?h=<https origin>&p=<id>&s=<b64url(s)>`, which
   the app's scanner still reads).
2. **Join.** The app (signed out) reads it, accepts only an `https://` origin without path and asks "Connect to
   <host>?". It makes a one-time X-Wing key pair from random bytes (as for the passkey page, `handoff.ts`) and sends
   `POST /api/pair/{id}/join {pubkey (1216 B), device_name (≤ 100 bytes, no controls), mac}`.
3. **Check.** The browser polls `GET /api/pair/{id}`, recomputes the MAC with `s` and refuses (and ends the pairing)
   on any difference; it shows the device name and the code, the app shows the same code.
4. **Allow.** With the password proof and, with two-step sign-in, the second step (as for adding a sign-in passkey),
   the browser seals the hand-over to the phone's key and sends `POST /api/pair/{id}/approve {current_auth, code |
   passkey, box (1497 B), claim_hash = SHA-256(claim)}`. Deny is `DELETE /api/pair/{id}`.
5. **Hand-over.** The app polls `GET /api/pair/{id}/box`, opens the box and checks the binding. Before it claims
   anything it asks "Sign in as <e-mail> on <host>?", with the account's e-mail from the box (so a code from someone
   else's screen names their account, not the person's own); only Sign in sends `POST /api/pair/{id}/claim {claim}`,
   and Cancel leaves the pairing unclaimed (it expires). The server compares SHA-256, deletes the pairing (right or wrong), checks the
   account is still active and the starting session still live, and starts the phone's session as a password
   sign-in does (device record, sign-in notice, idle limits, the usual bundle). The app accepts the master key only
   if the bundle is the user id and the e-mail from the box and the key opens `wrapped_privkey`. Another server than
   the one the app had, or another account than the last one on the phone, deletes what the phone kept for the one
   before (as signing out of it does) before the new session is taken, so nothing of the two mixes.

```
join mac   = BLAKE2b-256(key = KDF(s, "PAIRJOIN", 1),
                         "cipherfilm/pair/join/v1" 0x00 id 0x00 pk || u16(len name) || name)
code       = BLAKE2b-256(key = KDF(s, "PAIRCODE", 1), "cipherfilm/pair/code/v1" 0x00 id 0x00 pk)
             first 5 bytes as big-endian integer mod 10^6, 6 digits ("123 456")
bind       = BLAKE2b-256(key = KDF(s, "PAIRSEAL", 1), "cipherfilm/pair/seal/v1" 0x00 id 0x00 pk)
box        = 0x03 || ct(1120) || nonce(24) || AEAD(0x02 || masterKey(32) || claim(32) || user id16
                                               || u8(n) || e-mail(n) || zeros(254 - n),
             ad = "sealed/pair" 0x00 id 0x00 bind, key = KDF(ss, "SEALEDV3", 1))        1497 B
```

`id` is the 32 hex characters as text, `pk` the phone's X-Wing public key, `claim` 32 random bytes made by the
browser, the e-mail the account's normalised address in UTF-8 (3 to 254 bytes, zero-padded so every box has the same
size). Only the holder of `s` can make a MAC the browser accepts or a box the phone accepts, so a server that swaps
the phone's key is caught by the browser, and one that makes its own box is caught by the phone; the code (≈ 20 bits)
is an extra check by eye and catches a second phone that photographed the QR code. The session token goes only to the
request that presents the claim, which only the holder of the phone's secret key can open. Pairings are in memory
only (a restart ends them), and an unused one goes 2 minutes after its last step. Test vector: `web/src/crypto/pair.test.ts`
(MAC and code checked with an independent BLAKE2b); the server computes none of these values.

## 6. Session key storage (web)

`masterKey` lives in the page's memory (`web/src/state.ts`, on the main thread), never in storage in the clear. By
default a reload asks for the password again and nothing below is written. Only when "Stay unlocked when this tab
reloads" is switched on under Account › Reload (a choice of this browser, stored in its `localStorage` as
`cf-keep-reload`, never sent to the server; off unless chosen, also for browsers that kept keys before the setting
existed) does the key survive a reload of the same tab (`web/src/keep.ts`): it is encrypted at unlock with AES-256-GCM under a random,
non-extractable WebCrypto key made for that tab and unlock and kept in IndexedDB under a random id (the user id as
associated data). The ciphertext stays in the page's memory and is written to that tab's `sessionStorage` only on
pagehide; the next page takes it out at once, deletes that AES key, and checks that the key opens the account's private
key before using it. A page that goes away before it kept anything leaves the slot alone, so a page reloaded again
while still starting doesn't lose what the page before kept. Because a browser gives a reopened tab or a restored session its `sessionStorage` back, the
ciphertext counts only for a real reload: the browser reports the navigation as a reload and the page was left less
than 30 seconds before. Anything else (a reopened or restored tab, typing the address or a bookmark, going back to the
app from another site when the browser didn't keep the page, a phone browser reloading a tab it had dropped) asks for
the password. Lock deletes the tab's AES key; sign-out, an ended session and a sign-out from another device delete every
one. Each page holds a Web Lock named after its key, and each page start or unlock notes the keys that no open page
holds (tabs closed while unlocked) and deletes those still unheld 30 seconds later, so a reload under way in another
tab can take its own first. A key that is still being stored when the tab locks is deleted. Limit: a tab closed
or a browser quit while unlocked leaves its key and ciphertext on disk until 30 seconds after the next page of the app starts
(docs/THREAT_MODEL.md).

While the setting is off, unlocking keeps nothing, pagehide writes nothing (and removes a slot that is there), a page
finding a slot refuses it and deletes its AES key, and every page start deletes the `sessionStorage` slot and all AES
keys in IndexedDB, so what an earlier version or an earlier choice left behind goes at the next page of the app.
Switching it off deletes this tab's slot and every tab's AES key at once; the other open tabs see the change (storage
event) and drop the key they hold in memory. Switching it on keeps the key that is open now, so the next reload already
finds it.

## 7. Randomness and memory hygiene

`randombytes_buf` only. Keys are `Uint8Array`, zeroed with `sodium.memzero` when dropped (best effort in JS). No keys in URLs, logs or `localStorage`.

## 8. Versioning and agility

Each blob carries a 1-byte version; each user row stores `kdf_params.v`. New versions are decoded alongside old ones. Algorithm changes re-wrap keys (cheap) and, if the file format changes, lazily re-encrypt per item in the background.

## 9. Test vectors and tests (M2)

Round trip at every layer; wrong key, flipped bit, swapped segment, truncated segment/stream, wrong item id must all fail; recovery and password change leave items readable; KDF contexts are unique (a test asserts no two labels collide).

## 10. Independent decryption (cipherfilm-decrypt)

`cipherfilm-decrypt` (`tools/cmd/cipherfilm-decrypt`, the format in `tools/internal/cfcrypto`) re-implements the
decrypt side of this document in Go with no code of the app or the server, so a backup stays readable without the app.
Its tests decrypt `tools/decrypt/testdata/vectors.json`, which the app's own TypeScript code produced
(`web/src/crypto/vectors.gen.test.ts`), and they check that bit flips, other item ids, other total sizes and truncation are
rejected. Two details are easy to get wrong when implementing the format from scratch:

- `crypto_kdf_derive_from_key` is keyed BLAKE2b with the subkey id as the 16-byte *salt* (little endian, zero padded) and the
  8-byte context as the 16-byte *personalisation* (zero padded). Go's `x/crypto/blake2b` cannot set these; the tool uses `dchest/blake2b`.
- libsodium's secretstream pads the ciphertext before the Poly1305 length block with `(0x10 - 64 + mlen) & 0xf` zero bytes,
  which is `mlen & 0xf`, not the usual "round up to 16".
