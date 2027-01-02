# SHARING.md (shared albums and share links)

Cipherfilm shares in two ways, on the web and Android (built 2026-12-26 from this spec; what was built differently is
noted in §14 under each work package):

- **A. Shared albums.** An album shared with other accounts on the same server. Each member can view it, or view it
  and add their own photos, as the owner chooses (§16).
- **B. Share links.** An album, or a few selected photos, shared by link with people who have no account. A link can
  only view and download. Expiry and a password are optional. The key is only in the link's fragment.

Everything new is post-quantum, like the rest of the key hierarchy. Keys go to members sealed with X-Wing (the
version 3 sealed format, docs/CRYPTO.md §3). Statements that need an author are signed with a **hybrid signature,
Ed25519 + ML-DSA-44**. The owner chose this (2026-12-26), together with explicit accepting of invitations, with a
fingerprint to compare as an extra. Signing needs libsodium 1.0.23 (§11).

The spec is written so that an implementer can follow it section by section. Where something is decided, the reason
follows in one or two sentences. The owner's decisions on the open questions are in §16. Shipped in 2.16.0.

Notation is as in docs/CRYPTO.md: `KDF(key, ctx, id)` = `crypto_kdf_derive_from_key(32, id, ctx, key)`,
`wrap(pt, key, label, owner)` = the version 1 wrap format of §3 (`0x01 ‖ nonce ‖ AEAD(pt, ad = label ‖ 0x00 ‖ owner)`),
`H(x)` = BLAKE2b-256 (`crypto_generichash(32, x)`), `‖` = concatenation, ids are the server's 32 lowercase hex
characters (16 random bytes). `id16(x)` means the 16 raw bytes of such an id.

---

## 1. Decisions in one page

| Question | Decision |
|---|---|
| Album key | A random 32-byte **share key** `K_S` per shared album (or per link selection) and **epoch**. A new epoch, with a new random key, starts whenever someone loses access. |
| Item keys for members | One extra wrap per item and share: `wrap(itemKey, K_S, "wrap/share/item", …)`, stored in the share's item row. The item's own wrap under the owner's master key is not touched. |
| Album name for members | A second copy of the name, encrypted under a subkey of `K_S`. The owner's private copy (`albums.name_enc`) stays as it is. |
| Private albums | Nothing changes until the owner shares one. Sharing adds rows; it rewrites nothing that exists. |
| Delivering `K_S` | Sealed to the member's X-Wing key (`users.kem_pubkey`). The associated data binds share id, recipient id and epoch. |
| Who wrote what | Each account gets a **signing key pair** (Ed25519 + ML-DSA-44), derived from the master key. Its public half is published with an **identity statement** signed by it, which binds the account's user id, e-mail, X25519 key and X-Wing key. The owner signs a **roster** (members, their keys, the hash of each member's sealed key, the links) at every change. |
| Trusting public keys | Pinned per contact on first use (TOFU), kept in an encrypted per-account document; **Verify encryption** per pair of people (a QR code to scan or a 60-digit safety number to compare out of band, §2.6); a changed key stops everything with that person until they compare again. |
| Accepting | An invitation is only a proposal. Nothing of the album is shown or downloaded before the person accepts, after their device checked the owner's signature. |
| Members' rights | Two roles (§16): "can view" or "can view and add", in the signed roster. Only the owner invites, removes, renames, changes roles, makes links and stops sharing. |
| Quota | An item always belongs to whoever uploaded it and counts toward their storage. The share's row for an item (key wrap and shared metadata) counts toward the item's owner too. |
| Removing | The owner can take any photo out of the album; a member only their own. Taking a photo out of a share never deletes the photo. |
| Leaving | When a member leaves or is removed, their photos leave the album with them (they stay in their own library). |
| Places | Members never get the item's own metadata. They get a **shared copy** of the metadata, with the place left out unless the person adding chose to include places. An image whose file holds a place is then shared without its original (members get the preview). |
| Edits | Only an item's owner edits it. Their device updates the shared copy of the metadata too. |
| Revocation | Removing a member, a member leaving, or revoking an album link starts a new epoch: the owner's device wraps every item key of the album again under a new key. The server cuts access at once, before that. |
| Links | Link secret `f` (32 random bytes) only in the fragment. Server stores only hashes. Optional password: Argon2id over the password, mixed with a key from `f`. The server releases the encrypted share key only to someone who proves both. |
| Export | `cipherfilm export` and `cipherfilm-decrypt` export the account's own items. `cipherfilm export --shared` also exports other people's photos in the albums shared with the account (docs/TOOLS.md). |
| Old apps (2.15.0) | See nothing of sharing, can't corrupt it. A 2.15.0 device of the owner can't delete a shared album (409). |

---

## 2. Keys and formats

### 2.1 New KDF contexts

All 8 bytes, added to `CTX` in `web/src/crypto/kdf.ts` and to the "no two labels collide" test.

| Context | From | For |
|---|---|---|
| `SIGNED25` | master key, id 1 | Ed25519 seed |
| `SIGNMLDS` | master key, id 1 | ML-DSA-44 seed |
| `CONTACTS` | master key, id 0 | the contacts document (§2.6) |
| `SHARENAM` | `K_S`, id = epoch | the share's name |
| `SHAREMET` | item key, id 0 | the shared copy of an item's metadata |
| `LINKLOOK` | link secret `f`, id 1 | link lookup value |
| `LINKKEY1` | link secret `f`, id 1 | link key base |
| `LINKAUTH` | link key `K_L`, id 1 | link access proof |
| `SHARECMT` | `K_S`, id = epoch | the comment key of that epoch (comments, §18) |

### 2.2 The account's signing key

```
edSeed          = KDF(masterKey, "SIGNED25", 1)
(edPk, edSk)    = crypto_sign_seed_keypair(edSeed)                     edPk 32 B
mlSeed          = KDF(masterKey, "SIGNMLDS", 1)
(mlPk, mlSk)    = crypto_pqsign_mldsa44_seed_keypair(mlSeed)           mlPk 1312 B, mlSk 2560 B
sig_pubkey      = 0x01 ‖ edPk(32) ‖ mlPk(1312)                         1345 B
fp              = H("cipherfilm/fp/v1" ‖ sig_pubkey)                   32 B, the account's fingerprint
```

Derived, not stored, like the X-Wing pair: every client holding the master key computes it, so a password change or
recovery keeps it, and no new wrapped secret is added. A device never takes its own `sig_pubkey` from the server; it
computes it and compares.

**Hybrid signature.** For a statement with label `L` and payload `P`:

```
M    = L ‖ 0x00 ‖ P
sig  = 0x01 ‖ crypto_sign_detached(M, edSk)(64) ‖ crypto_pqsign_mldsa44_detached_ctx(M, ctx = "cipherfilm", mlSk)(2420)
```

2485 bytes. A signature is valid only if **both** parts verify against the two halves of one `sig_pubkey`. It then
holds while either Ed25519 or ML-DSA-44 holds. ML-DSA-44 (NIST category 2) is the only ML-DSA set libsodium 1.0.23
has; that is enough next to the 256-bit symmetric layer, because a signature only has to resist forgery at the time it
is checked and pinned, not for decades of stored data. Labels: `cipherfilm/identity/v1`, `cipherfilm/roster/v1`.

Built in WP0 (`web/src/crypto/sign.ts`, `tools/cmd/cipherfilm/sign.go`). A label is printable ASCII without NUL, so it can't run
into the payload. Integers in all payloads of this spec (`u16`, `u32`, `u64`) are **big-endian**, as in the segment
associated data (docs/CRYPTO.md). libsodium's ML-DSA-44 signing is hedged (randomised, FIPS 204's default): the same
message signed twice gives two different ML-DSA halves, both valid. Only the Ed25519 half is deterministic, so the
vectors (§13.2) pin the keys and the Ed25519 half byte for byte and check the ML-DSA half by verifying it.

### 2.3 Identity statement

Ties the signing key to the account's other public keys, so a contact who pinned `sig_pubkey` can trust the X-Wing key
it seals to.

```
P = id16(user_id) ‖ u16(len(email)) ‖ email (normalised, UTF-8) ‖ sig_pubkey(1345) ‖ pubkey(32, X25519) ‖ kem_pubkey(1216)
identity_sig = sign("cipherfilm/identity/v1", P)
```

A device signs the statement only over keys it computes itself: the X25519 key from the account's wrapped private
key opened with the master key, the X-Wing key and the signing key from the master key, the e-mail the unlock is
bound to. When the server's copy of the X25519 or X-Wing key differs from those, it signs nothing (and tries again at
the next unlock), so a server that keeps or hands out another X-Wing key never gets the account's signature over it.

The server stores `users.sig_pubkey` and `users.identity_sig` and hands both out with an account's public keys. A
client sets them when missing (like `kem_pubkey`, docs/CRYPTO.md §3) with `PUT /api/me/sig-pubkey`. The server checks
the signature itself (Go 1.27 has `crypto/mldsa` and `crypto/ed25519`, §11.3), so garbage can't be published. Because
the server can't check that the key comes from the master key, **replacing** an existing, different value needs the
password proof and second step (the existing step-up of `POST /api/auth/password`). This stops a stolen session from
swapping the account's published key.

A **first** key (the account has none yet) takes a proof that the device holds the account's X25519 private key,
which only the master key opens (the server set `users.pubkey` at registration and never changes it). The device
asks `POST /api/me/sig-pubkey/challenge`; the server seals 32 random bytes to `users.pubkey` (`crypto_box_seal`) and
keeps them for this session, at most 5 minutes, for one try. The device opens them and sends
`possession = BLAKE2b-256(key = secret, "cipherfilm/sigkey-possession/v1" ‖ 0 ‖ user_id ‖ 0 ‖ sig_pubkey)` with the
PUT; without a fitting answer the server refuses with 403 `possession`. So a stolen session alone (a cookie, without
the password or the master key) can't publish a signing key and X-Wing key of its own for an account that has never
shared, which every contact would then pin at first use and seal album keys to. This was chosen over asking the
password for the first key: the apps publish it at unlock, invisibly, also after a fingerprint unlock that has no
password at hand. The same key again (a new statement after the X-Wing key changed) needs no proof: the statement
verifies only under that key. The account's own clients compare the server's copy with what they compute at
every unlock and show "Your sharing key on the server isn't the one your devices make" if they differ, with the way to
put the right one back (password).

### 2.4 Share key, epochs, wraps

```
K_S           = randombytes_buf(32)                      one per share and epoch; epoch starts at 1
owner copy    = wrap(K_S, masterKey, "wrap/share/own", share_id ‖ ":" ‖ epoch)                         73 B
item key wrap = wrap(itemKey, K_S, "wrap/share/item", share_id ‖ ":" ‖ epoch ‖ ":" ‖ item_id)          73 B
share name    = wrap(sodium_pad(name, 64), KDF(K_S, "SHARENAM", epoch), "share/name", share_id ‖ ":" ‖ epoch)
shared meta   = wrap(sodium_pad(JSON, 256), KDF(itemKey, "SHAREMET", 0), "share/meta", share_id ‖ ":" ‖ item_id)
```

(`epoch` written in decimal.) The epoch in every AD means a wrap of an older epoch can't be passed off as current.
Epochs run from 1 to 2^31 − 1: the formats hold a `u32`, but the name key's KDF subkey id is the epoch, and
libsodium.js takes plain-number subkey ids only up to 2^31 − 1 (`web/src/crypto/kdf.ts`); one epoch per removal never
gets there. The clients refuse anything outside that range.
The shared metadata is under the item key, not `K_S`: it then needs no change at a new epoch, and only someone who
already has the item key can read it.

Why a random key per epoch and not one derived from the owner's master key: the owner must be able to hand out a key
that is worthless after someone leaves, and it must never reveal anything about the master key.

### 2.5 Sealed share key for a member (grant)

The version 3 sealed format of docs/CRYPTO.md §3, with a longer associated data:

```
pt     = K_S(32) ‖ u32(epoch) ‖ id16(share_id)                                       52 B
ad     = "sealed/share" ‖ 0x00 ‖ share_id ‖ 0x00 ‖ recipient_user_id ‖ 0x00 ‖ epoch (decimal)
grant  = 0x03 ‖ ct(1120) ‖ nonce(24) ‖ AEAD(pt, ad, KDF(ss, "SEALEDV3", 1))           1213 B
```

The whole `ad` takes the place of the label in the version 3 format (`sealV3(pt, kem_pubkey, ad)` in
`web/src/crypto/sealed.ts`, `openSealedV3` in the Go tools), so a grant opened as any other sealed blob fails.
`(ct, ss) = crypto_kem_xwing_enc(recipient's kem_pubkey)`, where the owner takes `kem_pubkey` only from a verified
identity statement of a pinned contact (§2.6). The opener checks that the id and epoch inside equal the share's. A
grant made for another person, share or epoch fails to open.

Anyone can seal to a public key, the server included. A grant alone therefore proves nothing about who made it. That
is what the roster signature is for.

### 2.6 Contacts, pinning, Verify encryption

**Contacts document.** One encrypted per-account document, like the people list:
`wrap(sodium_pad(JSON, 1024), KDF(masterKey, "CONTACTS", 0), "blob/contacts", user_id)`, stored with
`PUT /api/me/blobs/contacts` (add `contacts` to `blobNames` in server/index.go, topic `people` is not reused: give it
its own, see §6.4). JSON:

```json
{"v": 7, "c": {"<user_id>": {"e": "anna@example.org", "k": "<b64 sig_pubkey>", "at": 1767225600, "ok": false}}}
```

`v` goes up by one at every write; each device remembers the highest `v` it has seen (as for `mv`, docs/CRYPTO.md §4)
and refuses an older document, so the server can't roll a pin back to "never seen". Each device also keeps its own
copy of the pins in its private storage, so a server that withholds the document gets no fresh first use either. `ok`
is true once the person verified this key (Verify encryption: a matching scan, or "They match" on the safety number).
Two optional fields (since 2.17): `oa`, when that was (unix seconds), and `x`, when the account first saw another key
for this person than the pinned one. Both only feed the status shown on Verify encryption; an app before 2.17 ignores
them and drops them when it writes the document (the status then shows no date; "verified" stays). A changed key that
is verified is a new entry: neither `ok`, `oa` nor `x` of the old key carries over.

**Removed pins** (since 2.17). Verifying a changed key removes the pins it replaces: the old key under that user id,
and a pin under another user id with the same e-mail. The document keeps each removal as
`"d": {"<user_id>": {"<b64 sig_pubkey>": <unix s removed>}}` (optional; the date is never earlier than the removed
pin's `at`). A merge drops every pin that a removal in either copy covers (same user id, same key, `at` no later than
the removal), whichever copy is newer, and keeps the removals of both. So a device with a copy from before, or a
server handing out an older copy, can't bring back a key the server swapped in at first contact, which would then
show "Key unchanged" again. A removed key under that user id is "changed", never a silent new pin; verifying it once
more pins it with an `at` after the removal. An app before 2.17 ignores `d` and drops it when it writes the document;
a 2.17 device's own copy still has it, and its next merge drops the pin again (the old app shows the pin until then).

**When there is no usable document.** A device loads the pins by one rule (`contactsProblem` in
`web/src/crypto/contacts.ts`, the same on Android) and stops sharing (no lookup, no invite, no accept, no share opened;
Account › Sharing says why) instead of starting from no pins when:

- a copy exists but doesn't open: the server's, or the device's own (opened under the user id the server reports, so
  a server reporting another user id for the account makes it fail too) — "unreadable";
- no document comes (404), or only one older than seen, while the device's **marker** says this account had one of
  version `v` here, or the server lists a share the account owns or joined (an owner and a member always have a
  document: the apps write an empty one, `v` 1, before creating or accepting a share) — "missing";
- the marker names another user id than the server reports for the account — "account".

The marker is a small sealed note per account, `wrap({"u": user_id, "v": highest v}, KDF(masterKey, "CONTACTS", 0),
"contacts/seen", "")`, stored under a name made from the same key (`H("cipherfilm/contacts-seen/v1", key)`, 16 bytes),
in the browser's storage or the phone's private files. Unlike the device's copy of the pins it **stays at sign-out**,
so signing in again on the same device is never a first use; without the master key it says nothing, not even whose
it is. Only an invitation (state invited) on an account with no document anywhere is a first use, as it should be.

For a list that is really gone (a server restored from a backup older than the document, a document damaged on disk),
Account › Sharing offers "Start a new list" after a warning: a document with `v` one above every version the device
saw, so no device of the account takes an older copy over it. It keeps the pins and roster marks of every copy that
still opens (when only the server's is missing or unreadable, the device's; when only the device's is unreadable, the
server's), and is empty only when none opens. A server copy older than the newest version the device saw is left out
(the same rollback check as loading): its pins may be ones the account since replaced. A device of the account that
still has its copy brings its pins back when it merges, and the removals in it drop any old pin again. Afterwards the person verifies encryption again with the people they share with.

**Roster high-water marks.** The document also carries `"r": {"<share_id>": seq}`, the highest roster `seq` the
account's devices accepted per share (§2.7 point 2). A device notes each roster it accepted or signed there too (one
write for all that went up), merges marks by the higher value, and checks a roster against the higher of its own mark
and the document's. So a new device or one after sign-out also refuses a roster older than the account saw, and the
owner's fresh device never takes an old epoch's key as the current one (which would wrap new photos under a key a
removed member still holds).

**Merging with the device's copy** (`mergeContacts`). Both copies are authentic (only the account's master key writes
them); either can be behind. Pins only one of them has are kept. A pin that a removal (`d`) in either copy covers is dropped first. Where both pin a person, the one with the higher `v`
wins: a changed key is pinned only after comparing, which writes a newer document. `ok` stays true if either copy has
it for the same key. If the result differs from the server's copy, the device writes it with `v` one above the higher
of the two. The JSON is checked strictly (ids, a 1345-byte key, an e-mail, `at` and `ok` of the right type); anything
else is refused as a whole.

**When a pin is made.** The first time a device sees a contact's identity: when the owner invites them, when a person
looks at an invitation, when a member sees another member. The device verifies `identity_sig` with the `sig_pubkey`
next to it and pins that `sig_pubkey` with the e-mail and user id.

**When a pinned key differs.** It never should: the key is derived from the master key, which never changes. So a
different key means a different account under the same e-mail (deleted and created again) or a server lying. The apps
then stop everything with that person (no invite, no accept, their roster entries count as unverified) and show:
"Anna's sharing key has changed. Verify encryption with Anna before you go on." Only after the person verifies the new
key (a matching scan, or the safety number compared and confirmed) is it pinned. The time the device first saw the
other key is noted once in the document (`x`), so Verify encryption can say "Key changed on <date>".

Pins are looked up by user id **and** by e-mail: an identity whose user id was never pinned but whose e-mail is pinned
under another user id counts as changed too (the same stop, the same comparison), never as new. Otherwise a server
could hand out a new user id with its own keys under a pinned person's e-mail and be pinned silently. Confirming
after the comparison pins the new account and drops the old pin under that e-mail.

**Verify encryption.** One screen per person (web: a dialog, a sheet on phones; Android: a screen), opened from the
person in an album's People, the owner's row, an invitation, the invite form and Account › Sharing (the list of
pinned people). It replaces the 30-digit safety code of 2.16 and has three parts. All derivations are in
`web/src/crypto/verify.ts`, shared with Android (`@crypto/verify`); the vector is `sign.pair` in
`tools/decrypt/testdata/sharing.json`, checked by both test suites.

1. *Status*, worked out on the device, claiming only what it checks (`verifyStatus`):
   - "Verified in person" (with the date `oa` where known): `ok` is set for the key pinned now.
   - "Key unchanged since <date>": the identity statement verifies, the key is the one pinned at `at`, not verified.
     The text says plainly that this shows nothing changed since, not that the first key was theirs (TOFU).
   - "Key changed on <date>, verify again" (date `x` where noted): not the pinned key, or a new user id under a
     pinned e-mail. The stop above stays (no invite, no accept, no new epoch's grant to them) until verified.
   - "Key can't be checked": the statement doesn't verify, nothing is pinned yet, or the pins can't be used.
2. *QR code*, the same text on both screens:

   ```
   payload = 0x01 ‖ id16(lo.user_id) ‖ lo.fp(32) ‖ id16(hi.user_id) ‖ hi.fp(32)     97 bytes, lo < hi by user id
   text    = "cfverify:" ‖ base64url(payload)                                         139 characters, QR version 7 (M)
   ```

   "Scan their code" reads the other screen's code: on Android with the camera (CameraX, decoded on the phone with
   ZXing, offline, nothing kept; the CAMERA permission is asked only then), on the web only where the browser has both
   a camera API and its own QR reader (`BarcodeDetector`; the server's Permissions-Policy allows the camera for its own
   origin). Elsewhere the web shows only its own code. The scanned text is parsed strictly (prefix, length, version,
   canonical order) and compared as a whole: the same two user ids with the same two fingerprints this device sees is
   a match, which marks the person verified (as "They match"); the same two user ids with another fingerprint on
   either side is a mismatch (someone in between, or a new key): a warning, nothing changes; a code of other people
   or not a verification code changes nothing either.
3. *Safety number*:

   ```
   h      = BLAKE2b-512("cipherfilm/pair/v2" ‖ min(fpA, fpB) ‖ max(fpA, fpB))           (crypto_generichash, 64 bytes)
   shown  = h[0..60) as 12 groups of 5 digits, group i = u40 big-endian of h[5i..5i+5) mod 100000
   ```

   60 digits, about 199 bits (the bias of 2^40 mod 100000 is below 10^-7 per group). Both see the same number; they
   compare it in person or on a call; "They match" marks the person verified. The label is new (v2), so a 2.16
   device's 30-digit code can't be mistaken for the first half of this one.

Verifying is optional: TOFU alone already stops a server that swaps keys later; verifying also stops one that swapped
them before the first contact. The result is in the contacts document, so the account's other devices see it.

### 2.7 The roster (signed by the owner)

The roster is the owner's signed statement of who is in the share, with which key, which grant each one got, and which
links exist. Binary, so there is no doubt about the bytes signed:

```
P = id16(share_id) ‖ id16(owner_id) ‖ u8(kind: 1 album, 2 selection) ‖ u64(seq) ‖ u32(epoch)
    ‖ H(share name blob)
    ‖ u16(n) ‖ n × [ id16(user_id) ‖ fp(32) ‖ H(grant)(32) ‖ u8(role: 1 view, 2 view and add) ]
                                                                     members, invited or joined, sorted by user id
    ‖ u16(m) ‖ m × [ id16(link_id) ‖ H(link's wrapped key)(32) ‖ u64(expires_at, 0 = never) ‖ u8(has_password) ]
                                                                     links, sorted by link id
roster_sig = sign("cipherfilm/roster/v1", P)
```

Decoders (web, server, Go tools) are strict: exact length, kind 1 or 2, role 1 or 2, `has_password` 0 or 1, ids
strictly ascending (so unique), the owner never among the members, `seq` and `epoch` at least 1, at most 64 KiB.
`seq` goes up at every change (invite, removal, rename, role change, link made or revoked, new epoch): the owner's
device signs one above the higher of the roster's `seq` and the highest it or the account saw for the share (its own
mark and the contacts document's, §2.6), so a new roster is never below a mark any device of the account keeps. That
is usually the stored one plus one. The server stores the latest `P` and `roster_sig` and refuses one whose `seq`
isn't above the stored one (or is above 2^53 − 1), or whose ids, kind or epoch don't match the share (it parses `P`; it can't check the signature's meaning, only that it verifies
against the owner's published `sig_pubkey`, which it does).

What a member's device checks, every time it loads the share:

1. The owner is a pinned contact and `roster_sig` verifies with the pinned `sig_pubkey`.
2. `seq` is not lower than the highest this device saw for the share (kept on the device), and the epoch is the
   share's epoch.
3. Its own entry is there, with its own `fp` (computed from its own master key) and `H(grant)` equal to the grant the
   server handed over. Then it opens the grant. Its role is the one in its entry: a "can view" member's app offers no
   adding (the server refuses it too).
4. The name blob's hash matches.
5. The members and links it shows are exactly those in the roster; e-mails come from the members' identity statements
   (`GET /api/shares` hands out each person's `pubkey` and `kem_pubkey` with `sig_pubkey`, so the statement can be
   checked), and a member whose current key's fingerprint isn't the one in the roster shows as unverified. Someone
   the server lists whom the roster doesn't name is never shown as a member (`checkRoster` reports them apart).
   One exception: a member who left (or whose account was deleted) is still in the roster until the owner's device
   signs the next one at the new epoch (§3.8). Meanwhile devices show such an entry as "left" when the server no
   longer lists the person. The server could claim this for someone who is still in; the owner's device takes such
   an entry as lost access and makes the new key (§3.8), whose grants go only to those the owner lists.

So the server can't invent a share "from" someone, can't give a member a key the owner didn't send them, can't hide a
member or a link from the members, and can't roll the roster back on a device that saw a newer one.

**Restoring a backup.** A backup holds each share as it was then: an older roster, under an older epoch maybe, with
memberships, roles and links of then. Its roster is below the marks every device of the account and of the members
keeps, so all of them would refuse the share as a rollback, and it may name a member removed since or a role taken
back. The server can't sign a newer roster, and a roster fits only the state it was signed over (the epoch, every
member's grant and role, every link's key). So after a restore onto the same server (`after-restore` with the replaced
data in `.previous/`, server/backup.go `carrySharing`) every share both databases have is the replaced database's,
whole: its epoch and key copies (`owner_wrap`, the grants, the links' keys, the rows' wraps), its name, its signed
roster with `seq` and `rev`, its memberships with their state and role, its links and its rows. A membership is so
never stronger than the replaced database's (invited there stays invited, not joined; ended stays ended) and a role
never higher, and the roster the devices load is the newest they saw. Left out are only the rows of photos the
restored library doesn't have and the memberships of accounts it doesn't have. A share whose roster or epoch changed
after the backup, that left anything of the replaced database's out, or that waited for a new key there, is marked
for a new key (`needs_rotation`): the owner's next unlock makes it, with a roster above every mark. Shares stopped
since stay gone; shares made since are not brought back (the restored library may lack their album). We chose this
over keeping the backup's memberships and carrying only the replaced roster, `seq` and `rev`: that roster would name
grants, links and maybe an epoch the restored rows don't have, and the owner's device, which checks the roster
against the share before it signs anything, would refuse it as well, so no new key could ever be made. A restore
without the replaced data (onto another machine, or another server's data) keeps the backup's rosters: devices that
saw newer ones refuse those shares until the owner shares the album again.

**What is not signed: added photos.** The server records who added each photo (from the session) and shows it; that
claim is not signed. Signing every photo costs 2.5 KB per photo (25 MB for a 10,000-photo album) and buys little: the
server can't add a readable photo without `K_S`, and members' requests are authenticated. Limit, in the threat model:
a malicious server can show the wrong person as the one who added a photo, or hide photos. A later version can sign
adds in batches (one signature per 500) if this turns out to matter.

---

## 3. Shared albums: behaviour

### 3.1 Sharing an album

On the owner's device (web, or Android later): album › Share › enter an e-mail.

1. `GET /api/users/lookup?email=` returns the account's id, e-mail and public keys with the identity statement, or 404
   (no such account, or one that has never unlocked an app of this version and so has no signing key: "This person
   needs to open Cipherfilm once on an updated app first").
2. The device verifies the identity statement, pins or checks the pin (§2.6) and shows Verify encryption ("Compare
   with Anna (optional)".
3. If the album isn't shared yet: make `K_S` (epoch 1), the share name, the owner copy, and the wraps of the item keys
   of the album's photos the person kept selected in the add dialog (§3.4); `POST /api/shares` (roster with only the owner's links, none yet, and no members, `seq` 1), then
   `PUT /api/shares/{id}/items` in batches of 500.
4. Make the grant for the person, a new roster (`seq + 1`) with them in it, `POST /api/shares/{id}/members`.

The share's id is the album's id: one share per album, and the owner's existing album row stays the owner's private
view of it (§9 explains why that keeps old apps working).

### 3.2 Invitation and accepting

The invited person's devices get a notice "anna@example.org wants to share an album with you" (§6.3) and an entry under
Albums › Invitations. Opening it:

1. Loads the share (`GET /api/shares`, state `invited`), pins or checks the owner, verifies the roster (§2.7), opens the
   grant and decrypts the name, and shows: name, owner's e-mail, member e-mails, number of photos, whether links exist,
   Verify encryption with the owner, and "Accept" / "Decline".
2. A failed check shows "This invitation couldn't be verified" and offers only Decline.
3. Accept: `POST /api/shares/{id}/accept`. Only from then on does the server list the photos and serve their files to
   that person. Decline: `DELETE /api/shares/{id}/members/{own id}`.

Explicit accepting matters because anyone with an account on the server can invite anyone: without it, a stranger could
push photos into someone's album list.

### 3.3 Viewing

A shared album shows in the album list of every member, with a small "shared" mark and the owner's name (for the owner:
the member count). Members see the photos of all members, the shared metadata, thumbnails and previews, play videos and
download (original where shared, else the preview). They don't see where a photo was taken unless the person who added
it included places, and they never see the other people's favourites, search index, faces, edits' "before" values or
archive/locked status. Shared photos are not in the member's library, search, map, memories, duplicates or trips (only
their own photos are, as before).

### 3.4 Adding photos

Any member (owner included) adds **their own** finished photos: from the album ("Add photos": pick from the library, or
upload new ones, which go into the person's library first as any upload does, then into the share) or from the
library's selection ("Add to album" lists shared albums too).

**From the photo viewer** (web and Android, own library only, not the trash or the locked folder). Android: Share means
the same in the viewer and the grid's selection, "Make a link…" (a selection link, §4) or "Send a copy…" to another
app; shared albums are reached through Add to album, the same picker in both places: the own albums (a shared one
marked), the albums shared with this account that it may add to ("Shared with you"), and a new album. A shared album
asks first (the add dialog, §3.6; Cancel adds nothing), then the photos go into its share and, for the owner's own
album, into the album too (the album and its share are one list; taking a photo out of the share takes it out of the
album). An owner's shared album has one screen, the shared album's, with Share (people and links), Rename, Stop
sharing and Delete album; Share on an album not shared yet goes straight to inviting (or making a link), and the first
invitation or link shares the album after the add dialog. The viewer's Share lists, on the web, the own shared
albums and those joined with the right to add (never a view-only one, an open invitation, a share that didn't check
out, or a frozen one), and the own albums not shared yet: picking one puts the photo in it and starts sharing the whole
album (the add dialog, then the album's people). On the web both ways are one dialog: the viewer's Share button, and Share… under the
selection's More, open it with "Add to a shared album" (the same list, for every photo picked) beside "Share by link"
(a selection link). An album has one Share… too (its page and its context menu): one not shared yet gets a dialog with
"Invite someone" (Invite people… shares the album first, after the places question, then opens its Share dialog with
the invitation form) and its links; a shared album's owner gets its people, the invite form and its links in one
dialog, titled the same ("Share “album”"). Members keep "Who's in it". In a shared album's viewer Share stays as it was: only the owner makes links, and a photo of
someone else's can't be re-shared.

**Which photos go in is chosen on screen.** The album's list of photos comes from the server and isn't authenticated, so
a server could list any photo of the owner's library in it. Wherever photos go into a share from that list (the first
share of an album: Invite people… on the web, the first invitation or link on Android; the first link of an album on
the web; "Review and add" on the web and "Share {n} new photos" on Android for album photos not in the share yet), the
apps leave out archived photos (and those in the trash or the locked folder, shared copies and photos of others), and
the add dialog (on the web also the form of an album's first link) shows the photos as thumbnails, all selected: a
tap or click leaves one out, Select all / Deselect all (Android: Alle auswählen / Keine auswählen) switch all. Only the
photos still selected go in; those left out stay in the album, not in the share, and are offered again later. The same
dialog shows the photos picked in the library or the viewer too.

For each item: unwrap the item key, make the item key wrap under the current `K_S`, the shared metadata (§3.6), and
decide `orig` (§3.6); `PUT /api/shares/{id}/items {epoch, items: [...]}`, at most 500 per request. The server accepts
only the caller's own items that are finished and not in the trash, only from an owner or joined member, and only while
`epoch` is the share's current one (409 `epoch_changed` otherwise: reload, open the new grant, try again).

The Android background backup can't add to shared albums (it has no master key). The `cipherfilm` upload tool doesn't
add to shared albums in this version.

### 3.5 Removing photos, trash, deletion

- **Take out of the album:** the owner any photo, a member only their own (`DELETE /api/shares/{id}/items/{item}`).
  Server-enforced. The photo stays in its owner's library.
- **Trash:** a photo its owner moves to the trash disappears from every share (the lists show only finished photos not in
  the trash, as albums do today) and comes back if restored. Emptying the trash or the 30-day purge deletes the item
  and, by the database's cascade, its share rows.
- **Owner of the album deletes the album:** first "Stop sharing" (`DELETE /api/shares/{id}`), then the album as today.
  The web and Android apps do both after one confirmation ("Members will lose this album. Their photos stay in their
  libraries."). `DELETE /api/albums/{id}` on a shared album answers 409 `album_shared` (this is what protects members
  from a 2.15.0 device, §9).
- **Account deleted:** the account's shares go with it (cascade); its memberships go; its photos go, and with them their
  rows in other people's shares. A removed membership triggers a new epoch at the owner's next unlock (§3.8).

### 3.6 Metadata, places, originals

Members never receive `items.meta_enc`; the server hands them the row's shared metadata instead. The person adding
writes it from the item's decrypted metadata:

- Kept: `name`, `mime`, `size`, `lastModified`, `capture_ts`, `width`, `height`, `duration`, `edit`, `mv`, and the
  motion-photo link `motion` / `motion_of` (item ids only, in their checked form; docs/MOTION.md).
- A motion photo's linked video goes in as its own row, only with `orig = 1` and only when it holds no place that
  isn't included and the photo's date or place wasn't changed (`motionGoesAlong`, web/src/motion/link.ts); otherwise
  it stays out, unasked. It leaves the share with its photo, and when a later change of the photo's date or place
  lowers the photo's `orig` (docs/MOTION.md, "Sharing").
- Always dropped: `orig` (values before an edit), `make`, `model`, `sha256`, `archived`, `locked`, and any field this
  version doesn't know (an allow-list, so a future field doesn't leak by default).
- `gps`: kept only if the person ticked **"Include places"** in the add dialog. Off by default, remembered per device.
  A place the person removed from a photo stays out, "Include places" or not.

The original file can carry the place too (EXIF GPS in a photo, the location atom in a video). Thumbnails and previews
don't: the apps draw them anew from pixels (canvas / Android bitmap), so they carry no EXIF. WP4 adds a test that
asserts this. So:

- A photo or video whose place the person **moved or removed**, or whose **date** they changed (`orig.gps` with a
  place, or `orig.capture_ts`, in its metadata), gets `orig = 0` whatever "Include places" says: the file still holds
  the place or date from before, which the person replaced. Members get the preview (a video its still).
- Otherwise `orig = 1` (members may fetch the original's segments) when places are included, or the item's metadata
  has no `gps` and says its file was read for one (`gps_read: true`, below).
- An **image** with `gps`, or one whose file wasn't read for a place, and places not included gets `orig = 0`: members
  see and download the preview (up to the preview's size), not the original. The dialog says so: "3 photos are shared
  without their original file, since a place is or may be written in them." An image's file counts as read when the
  app read it at upload with a reader that finds the place in its format, told by the file's first bytes
  (`web/src/places/fileLocation.ts`): on the web exifr for JPEG, TIFF, HEIC and AVIF; on Android ExifInterface for
  JPEG, WebP and HEIC; and only when that read had no errors, the file holds no XMP packet (neither reader reads a
  place stored in XMP; the app looks through the file's bytes for XMP's markers, on the web in files up to 256 MiB)
  and at most one EXIF block (each reader reads one: a second EXIF segment, the EXIF of a further image in a
  multi-picture file, or a second EXIF item in HEIF may hold a place it didn't read; the same look through the bytes
  counts their headers, also a WebP's EXIF chunks). The web reads the whole file for its EXIF, not only the first part,
  and takes the place from the GPS tags it read; it also keeps the EXIF's pointer to its GPS block and doesn't count a
  file as read when that pointer is there but no place came out of it (exifr drops errors in the GPS block without
  reporting them). On both apps a file doesn't count as read when its EXIF points to a GPS block from where the
  readers don't look (IFD1 or a later IFD: a TIFF's further pages, a JPEG's thumbnail IFD; the Exif IFD; or sub-IFDs; on Android
  also IFD0's own pointer when the reader found no place behind it), or when its
  EXIF can't be found and walked for that: a JPEG's first EXIF segment, a WebP's first EXIF chunk, a HEIF's one Exif
  item through its iinf and iloc (one stored in more than one extent, or more than one Exif item, counts as not read).
  A photo's file also counts as read only when every byte of it is the image's own (a JPEG to its EOI, a HEIF's own
  top-level boxes, a WebP's RIFF chunk) or a **motion photo**'s video cut out of it (docs/MOTION.md), reaching to the
  file's end with at most Samsung's marker, zero padding or an mpvd box header before it, and that video's own read
  says it holds no place (the original keeps it byte for byte). Anything else after the image (an MP4 nobody found,
  Samsung's trailer after the video, any other data), a video found but not uploaded with it, or a file these walks
  can't take apart (TIFF, PNG) makes the photo count as not read. Anything else (WebP on the web, PNG, a read that failed or had errors, a
  file with XMP or more than one EXIF block, a crafted file the reader isn't given, an image uploaded before 2.17 or by
  the command-line tool) may hold a place nobody read, so it goes without its original unless places are included.
- A file uploaded **without a file type** counts as a photo or video by its mime type or its name's extension
  (`placeKind` in `web/src/crypto/share.ts`; one with neither counts as a photo), so the rules above hold for it and its
  original is not shared when places are off (unless its file was read for a place); a PDF or ZIP stays "other".
- A **video** with `gps` and places not included: its preview is a still, so the dialog asks: "This video's file
  may contain where it was filmed. Share it anyway / Leave it out." Share anyway sets `orig = 1`.
- A **video without `gps`** counts as one that may hold a place unless its metadata has `gps_read: true`: the apps set
  it at upload only when the file was read through and holds no place anywhere one may be
  (`web/src/places/videoLocation.ts`): every top-level box walked to the end of the file, each of a kind that holds no
  place (ftyp, moov, mdat, free, skip, wide, pdin; not a uuid box, which may carry XMP, a top-level meta or udta, a
  movie fragment or a maker's own box), exactly one moov box read whole (up to 32 MiB), no place in moov/udta/©xyz or
  the ISO 6709 key, and no other store a place may be in: moov, its tracks and their udta and meta boxes may hold only
  boxes from a list of kinds that hold none (headers, tracks, sample tables, text and tool fields; meta keys that
  don't name a place), so a maker's own box (a uuid, Nikon's NCTG, a dashcam's "gps "), an XMP_ or loci box makes
  the video count as not read, as does a place marker anywhere in moov (a ©xyz or location key that doesn't parse, an
  XMP packet in UTF-8 or UTF-16); and only tracks of pictures, sound, timecodes or hints (an Apple metadata
  track whose keys, in moov, name no location, and a Pixel motion photo's own metadata track, count as such; a GPS
  telemetry track such as GoPro's or DJI's, subtitles and any other track do not). A file that can't be read that
  way (no or two moov boxes, a broken or cut-short box, too many boxes) isn't noted as read. Videos uploaded before
  2.6.1 were never read, and relocation (docs/MAP.md) reads them only while the map is on, so without places they are
  asked about like a video with a place.

The server enforces `orig` (no segments for `orig = 0`). A server working together with a member could still give the
member the full metadata or the original: they hold the item key. The threat model says so.

**Edits.** Only an item's owner edits it, through the existing `PUT /api/items/{id}/meta` and thumbnail/preview
replacement. Replaced thumbnails and previews reach members at once (same files, same item key). The owner's device then
writes the item's shared metadata again in every share that holds it (`PUT /api/shares/{id}/items/{item}/meta`, with
`base` as for items) and keeps `mv` in step. A device of the item's owner compares, at unlock, each shared metadata's
`mv` with the item's and rewrites those behind (this also repairs edits made from a 2.15.0 app).

Neither the server's `added_by` nor its list of rows is trusted for this: a row is written again only when it is the
photo's own, that is when its wrap opens to the photo's own item key (web) or its shared copy opens under that key
(Android). A row the server made up with the id of a photo never shared, under a key it chose, gets nothing. Places
stay included only when the existing copy holds exactly the place the photo had before the change, so a copy made up
by someone who holds the item key can't turn places on. When the change moves or removes a place or changes the date
of a photo whose row gives out the original, the request also sets `orig = 0` (the route only lowers it; an original
is given out again only by adding the photo again): the file still holds the old value.

A share that doesn't pass its checks on the editing device (a changed key not verified yet, a roster that didn't
verify) still gets what takes something away, so members fetching meanwhile don't keep the old place or the original:
a moved or removed place leaves its copy and a changed place or date lowers `orig`, but nothing new is written (no new
name, date or edit) until the share checks out again, when the full rewrite follows (`mv` is still behind). Without
the share's key, a row counts as the photo's own only when its shared copy opens under the photo's own item key
(`sharedNarrowed` in `web/src/crypto/share.ts`).

### 3.7 Leaving and removal

- A member leaves (`DELETE /api/shares/{id}/members/{own id}`), or the owner removes one (same route with their id).
  The server deletes the membership row and, in the same transaction, the share rows of that person's photos, and marks
  the share `needs_rotation`.
- The removed or leaving person's photos stay in their library. The owner sees a notice for a leave; the removed person
  sees a notice "You were removed from a shared album" (no name: the server doesn't know it).
- The owner can't leave their own album; they stop sharing instead.

Why their photos go with them: they own the photos and pay for the storage; leaving a copy behind would mean someone
else's quota holding them, or the owner re-uploading them. The confirmation dialog says "Anna's 34 photos will leave
the album."

### 3.8 New epoch (key rotation)

When someone loses access (member removed, member left, member account deleted, album link revoked or expired), the
server already refuses the person (or link) everything. The new key makes that hold cryptographically too, against a
former member who kept `K_S` and later gets ciphertext some other way (a backup copy, a server that helps them).

**Who decides that a new key is due: the owner's device.** The server's `needs_rotation` (and `next_epoch`, a
rotation under way) is only a hint, since a server that helps a former member could leave it unset. The owner's
device decides on its own (`web/src/crypto/rotationDue.ts`, used by the web's `shares.ts` and Android's
`shares.ts`), for an album at epoch n:

- **Its own removal or revoke.** Before it removes a member or revokes an album link it notes on the device that
  epoch n needs a new key; the note is made before the request goes, so an answer lost on the way or a server that
  keeps quiet changes nothing. For a link revoke the note is made from the album as the device last checked it,
  before the album is loaded again. Revoking a link the server no longer lists (but the signed roster names) still
  makes the new key; it is never "gone already". An album the server leaves out of its list altogether is not taken
  for gone: the revoke fails (it doesn't say the link was revoked), and the note makes the new key once the album is
  listed again.
- **An entry the server no longer lists.** A member or link in the roster the owner signed that the server no longer
  lists (left, removed or revoked elsewhere, or a server hiding someone it still serves) counts as lost access.
- **An expired link.** A link whose signed expiry has passed counts as lost access, also while the server still
  lists it. Such a link is revoked before the new key is made (a roster without it) and never gets `K_S'`.

The last two are noted on the device as soon as a load finds them, so the next roster the owner signs at epoch n
(an invitation, a rename, a role), which no longer names them, can't erase the reason. A note holds until the album's
list shows an epoch above n, in a share that checked out at that epoch (its roster verified, its key opened;
`dropPassed`): neither a failed or interrupted rotation, nor an answer that claims success, nor a higher epoch the
server lists for a share that then fails its checks clears it. The
notes are share ids and epoch numbers only, kept like the roster seqs (in the browser's storage under a name from the
account's fingerprint, on Android in the app's files) and deleted at sign-out. While a new key is due, the owner's
device makes it before it adds photos, makes a new link or renames the album (so the new name is never under the
key someone kept; if it can't be made now, the rename waits), and Android sends no invitation until it is made. A member whose key
isn't the one the owner signed still stops the rotation (§2.6): the album stays due, and the owner is told.
Limits: the notes are per device. A note made on one device, also one left by a rotation that failed there, isn't
seen by the owner's other devices; they rotate from the server's hint and from what they find in the roster
themselves. And a device whose clock is far ahead takes a signed link for expired early: it revokes the link and
makes one new key for it (one rotation, not one per load: the next epoch's roster no longer names the link).

The owner's device does it right after the removal, or at the owner's next unlock if it was interrupted, failed
(offline) or happened while the owner was away:

1. `POST /api/shares/{id}/rotate {epoch: n+1}` → server sets `next_epoch` and a new random `rotation_id`, which it
   answers (`{rotation}`). The batches and the commit carry it; a later start (another of the owner's devices, or an
   interrupted rotation started again) replaces it and clears the wraps collected, and the replaced device's batches
   and commit get 409 `rotation_replaced`: it reloads and stops, so no share mixes rows wrapped under two new keys.
2. Make a new random `K_S'`. Load all rows from the owner's rotation list (`GET …/rotate/items`: every row's id and
   wrap, photos in the trash and unfinished ones too, which the album's list leaves out; as built, so a photo
   restored from the trash opens under the new key), unwrap each item key with the old `K_S`, wrap under
   `K_S'` and epoch `n+1`, upload in batches: `PUT /api/shares/{id}/rotate/items {epoch, rotation, items: [{id, key_wrap}]}` →
   stored in `next_wrap`. A row whose wrap doesn't open under the old key (a member with "add" sent a bad one) is taken
   out of the share (`DELETE …/items/{item}`, the owner may take out any) and counted, so one bad row can't hold up
   the new key for good.
3. `POST /api/shares/{id}/rotate/commit {epoch, rotation, name_enc, owner_wrap, grants: {user_id: grant}, links: {link_id:
   wrapped_key}, roster, roster_sig}`. The server swaps everything in one transaction: `key_wrap = next_wrap` for every
   row, new grants for every remaining member, new link keys, new name, new roster, `epoch = n+1`, clears
   `next_epoch` and `needs_rotation`. If any row has no `next_wrap` (a photo added meanwhile, still under epoch n: by a
   rotation the server didn't know was due, as adds wait while `needs_rotation` is set), it answers 409
   `{missing: [ids]}`; the device wraps those and commits again.
4. Members' devices see the epoch change (`shares` topic), reload the share, open their new grant.

Cost: one 73-byte wrap per photo. 10,000 photos ≈ 1 MB up and a few seconds of client work.

### 3.9 Honest limits of revocation

Revoking stops future access. It can't take back what someone already saw: photos and keys they downloaded, saved,
screenshotted or kept in their device's cache. Until their device next talks to the server, an Android app keeps its
encrypted cache (and the key in memory while unlocked); a web tab keeps what is in memory. The UI says this in the
remove dialog: "Anna keeps anything she already downloaded."

---

## 4. Share links

### 4.1 What a link is

A link belongs to a share, and only the owner makes one:

- **Album link:** shows the shared album as it is now, including photos added later. If the album isn't shared with
  anyone yet, making the link makes the share (with no members), with the album's photos the person keeps selected in
  the link form (archived ones not offered, §3.4).
- **Selection link:** a share of kind `selection`, made for the photos picked (own photos only), with an optional name
  ("Photos from Anna" by default). It isn't shown in anyone's album list; the owner sees it under Account › Shared
  links. Adding to it later isn't offered in v1.

Link holders can list, view and download the share's photos (originals where `orig = 1`, else previews). Nothing else.

### 4.2 Link secret, password, keys

```
f          = randombytes_buf(32)                                      only in the fragment
URL        = https://<server>/s#<base64url(f)>                         43 characters after '#'
lookup     = KDF(f, "LINKLOOK", 1)                                     server stores SHA-256(lookup)
base       = KDF(f, "LINKKEY1", 1)
K_L        = base                                                      without a password
K_L        = crypto_generichash(32, "cipherfilm link password v1" ‖ pw, key = base)    with a password, where
pw         = crypto_pwhash(32, NFC(password), salt(16), ops = 3, mem = 128 MiB, ARGON2ID13)   64 MiB before 2.18; a link keeps its own
access     = KDF(K_L, "LINKAUTH", 1)                                   server stores SHA-256(access)
wrapped    = wrap(K_S, K_L, "wrap/link/key", link_id ‖ ":" ‖ epoch)    73 B, the only key the server gives out
owner copy = wrap(f ‖ K_L, masterKey, "wrap/link/own", link_id)        105 B with a password
owner copy = wrap(f, masterKey, "wrap/link/own", link_id)              73 B without (K_L comes from f)
```

The devices check a link's `kdf` against the sign-in range (ops 2–10, 32 MiB–1 GiB, a 16-byte salt) before running
Argon2id, so a server can't make a link holder run a huge one. `f` in the fragment must be exactly 43 base64url
characters that decode to 32 bytes and encode back to the same text.

How opening works:

1. The page reads `f` from the fragment. `POST /api/link/params {lookup}` → `{link_id, kdf}` (`kdf` is null without a
   password, else `{salt, ops, mem}`), or 404 for a link that doesn't exist, expired or was revoked (one answer for
   all three).
2. With a password, the page asks for it and runs Argon2id in the kdf worker (the sumo build, as at sign-in).
3. `POST /api/link/open {lookup, access}` → a link session token and the share (id, epoch, name, wrapped key, counts;
   the id because the name's and every item key's wrap bind it).
   A wrong `access` is 403 and counts toward the limits (§4.4).
4. The page unwraps `K_S` with `K_L`, then works like a member's view, read-only.

Why the password is mixed with `f`, and why the server checks `access`: someone with only the password (the server)
lacks `f`; someone with only the link lacks the password and can't even get the wrapped key to guess against offline.
Every guess goes through `/api/link/open`, which is rate-limited. The server itself holds the salt and the wrapped key
and could guess offline, but needs `f` for that, which it never sees.

The owner copy lets the owner's devices show "Copy link" again (`f`), and lets the owner's device re-wrap `K_S` for
the link at a new epoch (`K_L`). It is under the master key: only the owner can read it. For a password link it holds the final link key
`K_L`, not the password: a link with a password needs the password's Argon2id output to make `K_L`, and no device keeps
the password, so without `K_L` in the owner copy such a link couldn't get a new album key. `K_L` gives no more than the
link and its password together already do (it opens the wrapped key, and `access` comes from it), and only the owner's
master key opens it. A link without a password keeps the 73-byte copy of `f` alone (its `K_L` comes from `f`). The
server takes 73 or 105 bytes. Web (`web/src/crypto/link.ts`) and Android (`mobile/src/linkOwnerCopy.ts`) make and read
the same layout.

### 4.3 Expiry and revoking

- **Expiry:** optional, chosen when the link is made (1 day, 7 days, 30 days, never). The server refuses an expired
  link and its sessions and deletes it at the next janitor run. An expired album link is deleted earlier, before
  photos are added, someone is invited, a link is made or the owner's share list is answered, so `needs_rotation`
  (§3.8) holds from the moment it expired. The owner's device doesn't rely on that: a link whose signed expiry has
  passed makes the new key due there too, and never gets it (§3.8). To change the expiry, make a new link.
- **Revoke:** `DELETE /api/shares/{id}/links/{link_id}` deletes the link and ends its sessions at once. For an album
  link, the share gets `needs_rotation` (§3.8), because the link's holders had `K_S`; the owner's device notes the
  new key as due itself before the revoke goes, and makes it at once. A selection link's share is deleted with its
  last link.
- Stopping sharing, deleting the album, or deleting the account deletes all its links.
- **A new epoch and links:** the owner's device opens each link's owner copy and wraps `K_S'` under its `K_L` (from
  the copy for a password link, from `f` for one without), without asking anyone (the one rotation driver on the web is `rotate` in
  `web/src/shares.ts`, which takes each link's `K_L` from `ownerLinkKey` in `web/src/share/linkowner.ts`; Android's is
  `mobile/src/sharesUpkeep.ts`).
  The link's address and password stay the same. An older 73-byte copy of a password link (made before the copy held
  `K_L`) still opens for "Copy link", but can't get the new key: such a link is revoked at the next rotation and the
  owner is told how many.

### 4.4 Server rules for link endpoints

- **Endpoints a link holder can call** (no account session; the token goes in `X-CF-Link`, never in a cookie, so it
  never meets the account's cookie or CSRF rules, and is never in a URL):
  `POST /api/link/params`, `POST /api/link/open`, `GET /api/link/items` (paged, `?after=`),
  `POST /api/link/thumbs`, `GET /api/link/items/{id}/thumb`, `…/preview`, `…/segments/{n}` (only for `orig = 1`).
  Every one checks: token valid and not past 12 hours, link exists and not expired, item in that share, finished, not
  in the trash. Anything else is 404.
- **Never sent:** e-mails, user ids, the owner's or members' identities, who added a photo, the roster, item rows'
  `added_at` order beyond what the list needs, quota, anything from `/api/me`. The item list carries only `id`,
  `kind`, `size`, `segment_count`, `has_thumb`, `has_preview`, `orig`, `key_wrap`, `meta_enc`.
- **Sessions:** in memory (random 256 bits, stored as SHA-256), 12 hours, at most 20 per link and 200 for all the
  links of one account's shares (the oldest of those goes), and 1,000 in all (then the oldest of the account with the
  most goes, so one account's links can't push everyone else's out); a restart ends them (the page opens the link
  again by itself, with the password asked again if it has one).
- **Rate limits** (limiter.go buckets): `params` and `open` 30 per source per 15 minutes; wrong `access` 10 per link
  per 15 minutes and 50 per link per day (then the link answers 429 for everyone until the window passes; the owner
  sees "Someone tried many wrong passwords" on the link). Data endpoints: 600 requests per link session per minute,
  at most 8 at once per session, and at most 4 list pages at a time across all links. Same body and header deadlines
  as the rest of the API.
- **Headers:** responses as the rest of the API (`Cache-Control: no-store`). The page keeps the server's strict CSP
  unchanged and `Referrer-Policy: no-referrer` (already set for everything, server/main.go). The fragment is never sent
  in a request anyway; the policy also keeps the page's address out of requests to the map hosts and Hugging Face,
  which the link page doesn't use at all.

### 4.5 The link page

The same web app, route `/s` (served like `/passkey`: the static handler already answers unknown paths with
`index.html`). The page's entry, `web/src/boot.ts`, picks `/s` before any of the account's code is loaded (as built:
`main.tsx`'s own imports run start-up code that reads and clears storage, `keep.ts` for one, so a branch inside
`route()` would come too late); it loads the chunk `web/src/share/linkview.tsx` and never touches the account:

- no `/api/me`, no session lookup, no live updates; every request with `credentials: "omit"`;
- no IndexedDB, `localStorage`, `sessionStorage` or encrypted caches; everything in memory, dropped at close;
- the Service Worker gets the item keys for videos and big downloads by message, as for the library, with the
  `X-CF-Link` token and the `/api/link/` base path, under the same rules (that tab only, 60-second download links);
- a person who happens to be signed in in the same browser stays signed in, and their library is untouched;
- the page shows the share's name, the photos, a viewer and Download (one or all, as a zip with client-zip, as the
  library does). No map, no search. A short line at the bottom: "Shared privately with Cipherfilm. The server can't see
  these photos."
- a link that holds exactly one photo or video (after the ones that fail their check are left out) opens it straight in
  the full viewer, as the page itself: no grid, no back, previous or next; the link's name, until when it works, and
  Download stay in its top row. A link with more items keeps the grid. The Android app has no link page: links open
  in the browser.

### 4.6 What the server learns from links

That a share has links, how many, which have a password, their expiry, when each was made, opened (count and last
time) and used, how many photos and how large, which files a holder fetches and when, and source addresses only
transiently in the rate limiter (no request logs, as today; server errors are logged without e-mail addresses or tokens, docs/THREAT_MODEL.md). Never `f`, `K_L`, the password, or anything inside.

---

## 5. What the server learns from shared albums

Who shares with whom (owner and member accounts, and when each was invited, joined, left or was removed), each
share's size (photo count, ciphertext sizes), who added which photo and when, which member fetches which files and
when, when keys change (epochs), and the account's public signing key. Not the album's name, not the photos, not the
shared metadata, not whom one has verified (§5, Verify encryption). The admin activity log gets entries for sharing events (§6.5), so every
administrator sees who shares with whom; that is new and goes into the threat model and the README.

---

## 6. Server

### 6.1 Tables and migration

All in one migration function `migrateSharing(db)` in `server/share_schema.go`, run from `migrate()`; each step checks
`tableCols` first so it can run again.

```sql
ALTER TABLE users ADD COLUMN sig_pubkey TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN identity_sig TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN sharing_off INTEGER NOT NULL DEFAULT 0;  -- the administrator's per-account switch (§16)
ALTER TABLE items ADD COLUMN share_bytes INTEGER NOT NULL DEFAULT 0;  -- what the item's share rows take, counted toward its owner
ALTER TABLE notices ADD COLUMN actor TEXT NOT NULL DEFAULT '';   -- the other person's e-mail, for share notices

CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,                       -- the album id for kind 'album'
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('album','selection')),
  epoch INTEGER NOT NULL,
  next_epoch INTEGER,                        -- while a new epoch is being made
  needs_rotation INTEGER NOT NULL DEFAULT 0,
  rotation_id TEXT,                          -- the new epoch under way, from its start (§3.8)
  name_enc TEXT NOT NULL,
  owner_wrap TEXT NOT NULL,
  roster TEXT NOT NULL,
  roster_sig TEXT NOT NULL,
  seq INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,            -- the share's change counter (items list)
  tomb_floor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner_id);
CREATE TABLE IF NOT EXISTS share_members (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('invited','joined')),
  grant_enc TEXT NOT NULL,
  invited_at INTEGER NOT NULL,
  joined_at INTEGER NOT NULL DEFAULT 0,
  role INTEGER NOT NULL DEFAULT 2,           -- 1 can view, 2 can view and add (§16)
  PRIMARY KEY (share_id, user_id)
);
CREATE INDEX IF NOT EXISTS share_members_user ON share_members(user_id);
CREATE TABLE IF NOT EXISTS share_items (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  key_wrap TEXT NOT NULL,
  next_wrap TEXT,
  meta_enc TEXT NOT NULL,
  orig INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, item_id)
);
CREATE INDEX IF NOT EXISTS share_items_item ON share_items(item_id);
CREATE INDEX IF NOT EXISTS share_items_rev ON share_items(share_id, rev);
CREATE TABLE IF NOT EXISTS share_tombstones (
  share_id TEXT NOT NULL, rev INTEGER NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (share_id, rev, item_id)
);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  lookup_hash TEXT NOT NULL UNIQUE,
  access_hash TEXT NOT NULL,
  kdf TEXT NOT NULL DEFAULT '',              -- '' = no password
  wrapped_key TEXT NOT NULL,
  owner_copy TEXT NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  opens INTEGER NOT NULL DEFAULT 0,
  wrong_recent INTEGER NOT NULL DEFAULT 0    -- for the owner's "many wrong passwords" hint
);
```

The person who added a photo is always the item's owner (`items.user_id`), so there is no `added_by` column: only own
photos can be added.

**Triggers** (made anew at every start, like albumsince.go):

- `share_items` insert, delete, and update of `key_wrap`/`meta_enc`/`orig`: bump `shares.rev`, set the row's `rev`; a
  delete writes a tombstone.
- `items` update of `state`, `trashed_at`, `aux_ver`, `has_thumb`, `has_preview` where the item is in any share: bump
  those shares and rows (members see a trash, restore or replaced thumbnail).
- `album_items` delete where the album is shared and the item belongs to the album's owner: delete the matching
  `share_items` row (an owner's 2.15.0 app taking a photo out of the album takes it out of the share too, §9).
- `share_members` delete, and `share_links` delete for kind `album`: set `needs_rotation = 1` on the share (whatever
  the cause: leave, removal, account deletion, revoke).
- `shares` delete: nothing extra (cascades). `users` delete: tombstones of that account's shares go.

**Storage:** extend `usedBytesSQL` and the counter triggers in usage.go: an item's owner pays
`LENGTH(key_wrap) + LENGTH(meta_enc) + COALESCE(LENGTH(next_wrap),0)` for each of the item's share rows. Rosters,
grants and links are small and bounded by the limits below; they cost no quota, like album rows today.

**Limits:** 200 shares owned per account (albums and selections together), 50 members per share, 200 memberships
per account (joined ones; accepting beyond that is refused), 100 open invitations per account from everyone and 20
from one owner, 100 invitations sent per account per hour, 50,000 photos per share, 200,000 share rows per account (as photos it owns), 20 links per share, 2,000
removals per `?since` answer (more: `reset`), roster at most 64 KiB.

### 6.2 Routes

All JSON. Request and response fields are base64url without padding for binary, as everywhere. `…` means the share
id. Every route checks: share exists, caller is owner or member (invited only where said), ids match `idRe`; anything
else 404.

**Keys**

| Route | Who | Body → answer |
|---|---|---|
| `GET /api/me` | self | adds `sig_pubkey`, `identity_sig` (empty if not set) |
| `POST /api/me/sig-pubkey/challenge` | self | → `{challenge}`: 32 random bytes sealed to `users.pubkey`, kept for this session (5 minutes, one try), §2.3. |
| `POST /api/me/kem-pubkey/challenge`, `PUT /api/me/kem-pubkey` | self | The X-Wing key the identity statement signs: set or replaced only with the answer to its own challenge (label `cipherfilm/kem-possession/v1`) or the password proof and second step (docs/CRYPTO.md §3); the same value again: 204. |
| `PUT /api/me/sig-pubkey` | self | `{sig_pubkey, identity_sig, possession?, current_auth?, code?/passkey?}` → 204. Server verifies `identity_sig` over its own copy of user id, e-mail, `pubkey`, `kem_pubkey` (400 if `kem_pubkey` isn't set yet). No key yet: needs `possession`, the answer to the challenge (§2.3), else 403 `possession`. Same value: 204. Different existing value: needs the password proof and second step, else 409 `sig_key_set`. |
| `GET /api/users/lookup?email=` | any signed-in | → `{user_id, email, sig_pubkey, identity_sig, pubkey, kem_pubkey}`; 404 for no account, a disabled one, oneself, or one without `sig_pubkey`. 30 per session per 15 minutes. |

**Shares**

| Route | Who | Body → answer |
|---|---|---|
| `GET /api/shares` | any | → `{shares: [share]}`: every share the caller owns or is a member of (invited or joined). `share` = `{id, kind, owner: {user_id, email, sig_pubkey, identity_sig, pubkey, kem_pubkey}, state: "owner"/"invited"/"joined", role: "view"/"add", can_add, epoch, next_epoch, needs_rotation (owner only), seq, rev, name_enc, key: owner_wrap or own grant, roster, roster_sig, members: [{user_id, email, state, role, sig_pubkey, identity_sig, pubkey, kem_pubkey}], links: [{id, expires_at, has_password, created_at, last_used_at, opens, wrong_recent, owner_copy}] (owner only), item_count}` |
| `POST /api/shares` | owner of album / anyone for selection | `{id, kind, name_enc, owner_wrap, roster, roster_sig}` → 201. For `album`, `id` is an album the caller owns; for `selection`, a new id. |
| `PATCH /api/shares/{id}` | owner | `{name_enc, roster, roster_sig}` → 200 (rename; the app also renames the private album) |
| `DELETE /api/shares/{id}` | owner | stop sharing → 200. Members, rows, links go. |
| `POST /api/shares/{id}/members` | owner | `{user_id, grant, roster, roster_sig}` → 201; 409 if already a member, 404 for an unknown or disabled account or one without keys. Notice to the invitee. |
| `POST /api/shares/{id}/accept` | invited | → 200; notice to the owner |
| `DELETE /api/shares/{id}/members/{uid}` | owner (anyone but self), or the member self (leave/decline) | → 200; the person's rows in that share go; `needs_rotation`. Notice to the removed person or the owner. The owner sends a new `roster` with it (body `{roster, roster_sig}`); a member leaving sends none, the owner's device signs the next roster at the new epoch. |
| `GET /api/shares/{id}/items` | owner, joined | `?after=` pages (2,000 rows / 4 MiB, as `/api/items`) or `?since=<cursor>` → `{items: [{id, kind, size, segment_count, has_thumb, has_preview, created_at, added_by: user_id, added_at, key_wrap, meta_enc, orig}], removed: [ids], cursor, next, reset}`. `reset` also after an epoch change. Runs under `listing()`. |
| `PUT /api/shares/{id}/items` | owner, joined | `{epoch, items: [{id, key_wrap, meta_enc, orig}]}` (≤ 500) → 200. Own, finished, not trashed. 409 `epoch_changed`; 409 `needs_rotation` while a new key is due (someone lost access and still holds the current one: added after the owner's new epoch); 413 over the storage limit. |
| `PUT /api/shares/{id}/items/{item}/meta` | the item's owner | `{meta_enc, base?, orig?}` → 200; 409 when `base` doesn't match (as `putMeta`); `orig: 0` takes the original away from members (only 0 is accepted: never raised here, §3.6) |
| `DELETE /api/shares/{id}/items/{item}` | share owner: any; member: own | → 200 |
| `GET /api/shares/{id}/items/{item}/thumb`, `/preview`, `/segments/{n}` | owner, joined | the item's files, as `getBlob`; segments only if `orig = 1` or the caller owns the item |
| `POST /api/shares/{id}/thumbs` | owner, joined | as `POST /api/items/thumbs`, for that share's items |
| `POST /api/shares/{id}/rotate` | owner | `{epoch}` (= current + 1) → 200 `{rotation}`; clears earlier `next_wrap` and replaces an earlier rotation id |
| `GET /api/shares/{id}/rotate/items` | owner | `?after=<item id>` pages of 2,000 → `{items: [{id, key_wrap}], next}`: every row of the share, photos in the trash and unfinished ones too (added in integration: the rotation needs a new wrap for each). Runs under `listing()`. |
| `PUT /api/shares/{id}/rotate/items` | owner | `{epoch, rotation, items: [{id, key_wrap}]}` (≤ 2,000) → 200; 409 `rotation_replaced` when another start replaced this rotation |
| `POST /api/shares/{id}/rotate/commit` | owner | `{epoch, rotation, name_enc, owner_wrap, grants: {uid: grant}, links: {id: wrapped_key}, roster, roster_sig, prev_wrap?}` (`prev_wrap`: the old epoch's comment key under the new one, §18) → 200, or 409 `{missing: [item ids]}`; also 409 if `grants` doesn't name exactly the current members or `links` exactly the current links |
| `POST /api/shares/{id}/links` | owner | `{id, lookup, access, kdf: null or {salt, ops, mem}, wrapped_key, owner_copy, expires_at, roster, roster_sig}` → 201. Server stores SHA-256 of `lookup` and `access`. `kdf` must be within the sign-in KDF range. |
| `DELETE /api/shares/{id}/links/{lid}` | owner | → 200 (with a new `roster`) |

**Administrators' switches** (§16 decision 4)

| Route | Who | Body → answer |
|---|---|---|
| `GET /api/admin/sharing` | admin | → `{enabled, users_off: [{id, email}]}`: the server-wide switch and the accounts with sharing turned off |
| `PATCH /api/admin/sharing` | admin | `{enabled}` → 200; sharing on or off for the whole server (activity log: "turned sharing on/off", detail "server") |
| `PATCH /api/admin/users/{id}/sharing` | admin | `{enabled}` → 200; sharing on or off for one account |

**Links** (no session; §4.4)

| Route | Body → answer |
|---|---|
| `POST /api/link/params` | `{lookup}` → `{link_id, kdf}` or 404 |
| `POST /api/link/open` | `{lookup, access}` → `{token, expires_in, share: {id, kind, epoch, name_enc, wrapped_key, item_count, expires_at}}`; 403 wrong, 429 limited |
| `GET /api/link/items` | `?after=` → `{items: [...§4.4 fields], next}` |
| `POST /api/link/thumbs` | as `/api/items/thumbs` |
| `GET /api/link/items/{id}/thumb`, `/preview`, `/segments/{n}` | the files; segments only for `orig = 1` |

Blocking and reports have routes of their own (§17), comments and hearts too (§18). There are no sharing rules to accept (§17.1).

Every signed field the server stores (`roster`) it also parses: share id, owner id, kind, epoch must match; `seq` must
be above the stored `seq` (§2.7); the member list must equal the members after the change; the link list must equal the links
after the change; `H(grant)` of the changed member must match; the signature must verify against the owner's
`sig_pubkey`. That keeps an honest server's data consistent; members' devices check the meaning themselves (§2.7).

### 6.3 Notices

New kinds in notices.go, all with `actor` = the other person's e-mail, shown on every device of the person, dismissed
account-wide:

| Kind | To | Text (web / Android, which also has German) |
|---|---|---|
| `share_invited` | invitee | "{actor} invited you to a shared album" / "{actor} wants to share an album with you. Open Albums to accept or decline." |
| `share_joined` | owner | "{actor} joined your shared album" / "{actor} joined an album you share" |
| `share_left` | owner | "{actor} left your shared album" / "{actor} left an album you share" |
| `share_removed` | removed member | "{actor} removed you from a shared album. The photos you added are still in your library." / "You were removed from a shared album" |

The texts are made by the apps (web/src/notices.ts, mobile/src/notices.ts), not the server. The album's name isn't in
a notice (the server can't read it). Older apps drop
notice kinds they don't know (docs/CRYPTO.md §2 already relies on this; WP1 adds a test on both apps' decoders).

These notices are kept apart from the security notices (sign-in, unfinished password step, two-step changes): the
newest 50 of each group are kept and the newest 20 of each listed, so invitations from another account never push out
or hide a security notice. One other account causes at most 10 sharing notices an hour per person; the sharing itself
still happens.

### 6.4 Live updates

New topic `tShares` ("shares") in events.go. Sent to the owner and every member (invited and joined) of a share on any
change to it: membership, roster, name, epoch, a share row added or removed, and a trigger-visible change of a shared
photo (trash, restore, replaced thumbnail). For the trigger-driven ones, the handlers that change items (`trashItems`,
`purgeTrash`, `purgeExpiredTrash`, `replaceAux`, `putMeta`) look up the shares holding the items and ping their
members. Also new topic `tContacts` ("contacts") for the contacts document. 2.15.0 apps receive these names in the
ping's list and ignore them (their `run()` only acts on the topics it knows); WP1 adds a test that a ping with only an
unknown topic makes an old-style client load nothing.

### 6.5 Activity log

In a sharing part of the log of its own (kept apart from the administrative events and from people's sign-in changes,
each trimmed to its own newest 500, so making and revoking links again and again pushes out neither): "shared an album
with {email}", "removed {email} from a shared album", "left a shared album of {email}", "joined a shared album of
{email}", "stopped sharing an album", "made a share link", "revoked a share link", "reported someone" (with the
reason, never the note; §17). "changed their sharing key" (the
step-up replacement of §2.3) goes with the sign-in changes. In both parts people write, one account keeps at most its
newest 100 entries. Never names, never counts of photos.

---

## 7. Client work

### 7.1 Shared crypto (web/src/crypto, used by Android through `@crypto/*`)

New files:

- `sign.ts`: `signingKeys(s, master)`, `sign(s, keys, label, payload)`, `verify(s, sigPubkey, label, payload, sig)`,
  `fingerprint`, `identityPayload`, constants and lengths (the safety number and QR code: `web/src/crypto/verify.ts`, since 2.17).
- `share.ts`: `newShareKey`, `wrapOwnShareKey`/`openOwnShareKey`, `sealGrant`/`openGrant`, `wrapShareItemKey`/
  `unwrapShareItemKey`, `encryptShareName`/`decryptShareName`, `encryptSharedMeta`/`decryptSharedMeta` (with the
  allow-list of §3.6), `encodeRoster`/`decodeRoster`/`checkRoster` (all checks of §2.7, returning what to show).
- `link.ts`: `newLinkSecret`, `linkLookup`, `linkKey(f, password?, kdf)` (Argon2id through `kdf-async.ts`),
  `linkAccess`, `wrapLinkKey`/`openLinkKey`, `wrapLinkOwnerCopy`, `linkUrl`/`parseLinkFragment`.
- `contacts.ts`: the contacts document (encode, decode, `v` check, merge with the device's copy), pin/compare logic
  returning `new` / `same` / `changed`.

All binary encoders are byte-exact and covered by the vectors (§13.2).

### 7.2 Web

1. **Keys at unlock** (web/src/kem.ts pattern): compute the signing key, compare with `/api/me`, publish when missing,
   warn when different.
2. **Album list** (albums.ts, screens): shared albums from `GET /api/shares` next to own albums, marked; an
   "Invitations" section with the invitation card of §3.2; a new `web/src/shares.ts` store with ListSync-style loading
   per share (`?since`, `reset` on epoch change), dropped at lock and sign-out like albums.
3. **Share dialog** on an album: members with their states and "Verify encryption", "Invite by e-mail", remove,
   links (make with expiry and optional password, copy, revoke), "Stop sharing". Selection links from the library's
   selection bar (More › Share…, the same dialog as the viewer's Share, §3.4).
4. **Item sources:** the grid, lightbox, player, download and Service Worker key hand-off take a source that says how
   to get a photo's key, metadata and file URLs: the library (today) or a share (key via `K_S`, shared metadata,
   `/api/shares/{id}/…` paths) or a link (`/api/link/…` with `X-CF-Link`). Thumbnails of shares are cached in the
   existing encrypted cache keyed by share and item; links cache nothing.
5. **Adding:** "Add photos" in a shared album (library picker and upload), "Add to album" with shared albums, the
   places switch and the original rules of §3.6, the dialogs for images without originals and videos with a place.
6. **Edits:** after an edit, rewrite the shared metadata in every share holding the item; at unlock, the `mv`
   comparison of §3.6; the "repair" of §9 (own album photos missing from the share).
7. **Rotation:** run pending ones at unlock and right after a removal or revoke, with progress ("Securing the album
   …").
8. **Link page** `/s` (§4.5).
9. **Contacts:** Account › Sharing: own fingerprint, list of contacts with "compared" state, the changed-key warning.
10. Strings in English and German through `t()`; README Features line; CHANGELOG `[Unreleased]`.

### 7.3 Android

Shares the crypto through `@crypto/*`; native libsodium needs the new functions (§11.2).

1. Keys at unlock (as web), contacts document, changed-key warning.
2. Albums tab: shared albums and invitations; accept and decline with the same checks and Verify encryption.
3. Shared album screen (`mobile/src/app/album/[id].tsx` gets a share mode, or a new `share/[id].tsx`, now `mobile/src/app/shared/[id].tsx`): grid, viewer,
   video, save to phone (original or preview as allowed), "Add photos" from the library and from the phone's gallery
   (upload first, as the Upload button does), the places switch, take out own photos (owner: any), leave.
4. Owner functions on Android: invite (role per member), role changes, remove, rename, stop sharing, rotation at
   unlock and right after a removal or a revoked link (rotation must run on any of the owner's devices, so Android
   needs it too). Links (owner decision, §16): make album and selection links with expiry and an optional password,
   list them, share them again, revoke; handed to Android's share sheet only (never the clipboard, a log, a
   notification or the server).
5. Live updates for the new topics (mobile/src/live.ts, liveSync.ts).
6. Strings EN/DE (`mobile/src/i18n/de.*.ts`), the i18n coverage test.

As built (WP7): `mobile/src/sigkey.ts` (signing key at unlock, publish, "mismatch" warning with Put the right key
back under Account › Sharing), `contacts.ts` (server document plus the phone's own encrypted copy, named by the
account's public key, so a rollback or a withheld document gets no fresh first use), `shares.ts` (the checks of §2.7
per share, the owner's rosters), `sharesStore.ts`, `shareItems.ts` (rows opened with `K_S`; thumbnails decrypted into
memory only, as the locked folder's, never the encrypted cache folder or the native thumbnail pipeline; previews in
memory, `cachePolicy="none"`), `shareAdd.ts` + `ShareAddDialog.tsx` (§3.6; a place the person removed in the app
still counts, as the original file keeps it), `sharesUpkeep.ts` (rotation, shared metadata kept in step with `mv`),
`shareLinks.ts` + `LinkDialog.tsx`, `linkOwnerCopy.ts` (the owner copy of a password link holds `f ‖ K_L`, 64 bytes
of plaintext, 105 bytes sealed, never the password, so a new epoch re-wraps it; a copy with `f` alone, 73 bytes, is
an older password link: revoked at the next epoch), screens `app/shared/[id].tsx` (album or invitation),
`app/shared/people.tsx`, `app/shared/pick.tsx`, `app/sharing.tsx`. Shared photos leave the app through the outbox
like the library's: the original where `orig = 1`, else the preview as a JPEG. Notifications for the share notices
are `VISIBILITY_SECRET` and name neither the person nor the album ("Someone wants to share an album with you. Open
Cipherfilm to see who."); the
list behind the bell names the person. Videos play through a new native `videoSourceShared` (segments through the
share); an app built without it shows the still.

### 7.4 Command-line tools

- `cipherfilm export` and `cipherfilm-decrypt`: unchanged in this release. They export the account's own items, and
  album folders of the account's own albums with links to its own items (contributors' photos are not in
  `album_items`, and both tools already skip ids they didn't export). A shared album the account owns is still an
  album folder with the owner's photos. Documented in docs/TOOLS.md (Shared albums and share links).
- `cipherfilm` import: doesn't add to shared albums.
- Go gets ML-DSA verification and the sharing formats now anyway, for the test vectors (§13.2). WP8 (optional) uses
  them for `--shared` in both tools.

---

## 8. Removing someone, concretely (who does what)

| Event | Server at once | Owner's device | Members' devices |
|---|---|---|---|
| Owner removes Bob | membership row and Bob's share rows deleted, `needs_rotation`, notice to Bob, `shares` ping | notes the new key as due first, new roster, new epoch now (§3.8) | reload, new grant |
| Bob leaves | same, notice to owner | new epoch at next unlock (Bob is in the signed roster, not listed) | reload after it |
| Bob's account deleted | cascade, `needs_rotation` | new epoch at next unlock (as above) | reload |
| Album link revoked | link and sessions gone, `needs_rotation` | notes the new key as due first, new epoch now | reload |
| Album link expired | link deleted (`needs_rotation`) | new epoch at next unlock (signed expiry passed) | reload |
| Owner stops sharing | share and all rows gone | album stays private | the album disappears; their own photos stay |

---

## 9. Backwards compatibility with 2.15.0

| Situation | What happens | Why it's safe |
|---|---|---|
| 2.15.0 app of a member | Sees nothing of the share; its library and albums unchanged. | All share data is in new tables and new routes. |
| 2.15.0 app of the owner: album list | Shows the album as before, with the owner's photos only, under the private name. | The share uses its own name copy and its own item table; `album_items` holds only the owner's photos, as before. |
| …adds a photo to the shared album | It goes into `album_items` only, not to members. The owner's new-version app shows on the shared album's screen that photos of the album aren't shared yet and offers to add them in the add dialog, which shows each photo, all selected, to keep or leave out, with the usual question (places, videos); nothing is added without the person, and only the photos they keep selected (archived photos aren't offered). | The share needs a wrap under `K_S`, which old apps can't make. The album's list of photos comes from the server unauthenticated, so adding from it at unlock would let a server put any photo of the library into a share. |
| …takes a photo out of the album | The trigger takes it out of the share too. | §6.1 trigger. |
| …renames the album | Only the private name changes; members keep the old one until renamed from a new device. | Documented limit. |
| …deletes the album | 409 `album_shared`; the old app shows its usual error. | Protects members from an old device. |
| …edits, trashes, restores, purges a photo in a share | Trash/restore/purge reach members correctly (triggers). An edit's new thumbnail and preview reach them; the shared metadata stays old until a new device of the item's owner rewrites it (§3.6). | Same files, same item key; shared metadata is separate. |
| …re-wraps an item key (`/rewrap`) | Nothing changes for shares. | The item key itself never changes. |
| 2.15.0 `cipherfilm-decrypt` / `cipherfilm export` | Unchanged results. | They read `albums`/`album_items` (decrypt reads the database; it ignores new tables) and the existing API. |
| New app, 2.15.0 server | Sharing hidden (`/api/shares` 404, `sig_pubkey` absent in `/api/me`). | Feature detection by the field. |
| Live updates | Old apps get `shares`/`contacts` names and ignore them. | Test in WP1. |
| Notices | Old apps drop the new kinds. | Existing behaviour, test in WP1. |

A share works only between people whose apps are new: the lookup refuses an account without `sig_pubkey`, and only a
new app publishes one.

---

## 10. Threat model additions (docs/THREAT_MODEL.md)

In docs/THREAT_MODEL.md since WP6: the sharing line of "What the server stores and learns", the scenario rows, the link
page under the hard limit, the Service Worker's share paths and link token.

New rows for the scenarios table, and changes to "What the server stores and learns" (§5, §4.6 here):

- **Server swaps a recipient's key (MITM).** Stopped by pinning after first contact; at first contact, stopped only if
  the two people verify each other (Verify encryption: scan the other's code or compare the 60-digit number). A
  changed pinned key stops sharing with that person until they verify again.
- **Server forges a share "from" someone.** Needs a roster signed by that person; both Ed25519 and ML-DSA-44 must be
  forged. Invitations must be accepted, so even a forged-looking one that fails the check is never shown as an album.
- **Server adds a member or a link without the members knowing.** Members' devices show exactly the signed roster; a
  member without a grant can't read anything.
- **Server rolls back a roster or contacts document.** Refused by devices that saw a newer one (`seq`, `v`). The
  roster marks are kept in the contacts document and a marker of the document's version stays on each device over
  sign-outs (§2.6), so a device after sign-out refuses both, and a new device refuses a roster older than the account
  saw. Limit: a new device can't tell an older contacts document from the newest (no marker yet), so the server can
  roll the pins and roster marks back to an older version for it.
- **Server withholds or damages the contacts document.** Sharing stops ("missing", "unreadable") on a device that saw
  one, and on any device of an account that owns or joined a share; it never starts from no pins there. Limit: a
  server that hides the document and every share of the account from a new device makes the account look new to it.
- **Server misattributes or hides photos.** Possible (adds aren't signed); it can't insert a readable photo (needs
  `K_S`).
- **Former member.** Cut off by the server at once and by a new key once the owner's device made it; keeps whatever
  they downloaded (§3.9).
- **Member and server together.** Can read the full metadata (with the place) and the original of every photo in the
  share: the member holds the item keys. "Include places" protects against members, not against such collusion.
- **Link leaked.** Anyone with the link (and the password, if set) sees the share until it expires or is revoked. The
  link page never touches the account's storage, sends no `Referer`, keeps the key out of every request.
- **Link password guessing.** Online only, rate-limited per link; the server could guess offline only with `f`, which it
  never sees.
- **E-mail discovery.** Any signed-in person can find out whether an e-mail has an account on this server (lookup,
  30 per 15 minutes per session). Acceptable for a family server.
- **Administrators** see who shares with whom in the activity log.
- **Malicious JavaScript** (the hard limit) also covers the link page: a server that ships altered code gets `f` and the
  password.
- **Quantum.** Grants are X-Wing; signatures hybrid with ML-DSA-44; everything else symmetric as before.

---

## 11. Upgrading libsodium to 1.0.23

libsodium 1.0.23 (released 2026-12-22) adds ML-DSA-44 as `crypto_pqsign_mldsa44_*` (seed key pair, detached sign and
verify with an optional context up to 255 bytes; public key 1312 B, secret key 2560 B, signature 2420 B) and SLH-DSA.
It has no hybrid scheme; §2.2 composes one. Its JavaScript change: 64-bit arguments of the WebAssembly exports are
BigInt, which needs libsodium.js wrappers 0.9.0 or later. Our pins check has a 7-day cooldown, so the pins watcher's
earliest day was 2026-12-29; the owner took it in by hand before then (§16 decision 9), and it shipped in 2.16.0. Crypto
library updates are never merged automatically (CHANGELOG policy).

### 11.1 Web

- `web/package.json`: `libsodium-wrappers` 0.8.4 → 0.9.0 and `libsodium-wrappers-sumo` 0.8.4 → 0.9.0 (both published
  2026-12-22), and `@types/libsodium-wrappers-sumo` if a matching version exists (else add the few new function types
  in `web/src/vendor.d.ts`). ML-DSA-44 is in the standard build (SLH-DSA only in sumo, which we don't need). Package
  size grows about 9 % (550 → 598 KB unpacked); check the main chunk's compressed size in the build output.
- **BigInt:** the wrappers convert their own arguments, so most of our calls are unaffected. The calls with 64-bit
  parameters are `crypto_kdf_derive_from_key` (subkey id), `crypto_pwhash` (opslimit, in the kdf worker) and the
  secretstream and AEAD functions (lengths, handled inside). WP0 runs the whole test suite (sodium.test.ts, the vectors,
  kdf, file, sealed, xwing, handoff, prf) against 0.9.0. If any of these now wants a BigInt, `web/src/crypto/sodium.ts`
  gets a thin adapter that converts Number to BigInt for exactly those functions, so the shared code (and Android's
  native shim, which takes the same names and arguments and can't pass BigInt through React Native) keeps passing
  Numbers. The function-exists test in sodium.test.ts gets the new names.
- Confirm the exact libsodium.js names and argument order for ML-DSA-44 (expected:
  `crypto_pqsign_mldsa44_seed_keypair(seed)`, `crypto_pqsign_mldsa44_detached(msg, sk, ctx?)`,
  `crypto_pqsign_mldsa44_verify_detached(sig, msg, pk, ctx?)`) and write them into `sign.ts`.

**Done in WP0 (2026-12-26).** Findings:
- The wrappers convert plain numbers to BigInt themselves; their public types take `number | bigint` only for
  `crypto_kdf_derive_from_key`'s subkey id and the `_xor_ic` counters, and return no BigInt. The checks are the same
  as in 0.8.4 (a number subkey id must be 0 to 2^31 − 1, larger ones only as BigInt; no caller uses one). The whole
  suite passes unchanged, and `crypto_kdf_derive_from_key` and `crypto_pwhash` (sumo) give 1.0.22's known answers
  with numbers (sodium.test.ts). **No adapter** in `sodium.ts`; a comment there says why.
- Both packages ship their own TypeScript types now, which include the new functions, so
  `@types/libsodium-wrappers-sumo` (0.8.2, stale) is removed and `vendor.d.ts` needs nothing. e2e's helper copy of
  libsodium-wrappers-sumo moved to 0.9.0 too.
- Names: `crypto_pqsign_mldsa44_seed_keypair(seed)` → `{publicKey, privateKey, keyType: "ml-dsa-44"}`, the context
  variants are separate functions: `crypto_pqsign_mldsa44_detached_ctx(msg, ctx, sk)` and
  `crypto_pqsign_mldsa44_verify_detached_ctx(sig, msg, ctx, pk)` (ctx a string or bytes, at most 255).
- Bundle (vite build): main chunk 693.2 → 750.2 KB (gzip 243.6 → 260.0 KB, +16.4 KB), Service Worker 447.6 →
  505.0 KB (gzip 158.8 → 174.7 KB), kdf worker (sumo) 535.0 → 612.3 KB (gzip 188.8 → 215.9 KB).

### 11.2 Android

- `mobile/modules/cf-native/scripts/build-libsodium.sh`: `VERSION=1.0.23` and its `SHA256`, checked with the
  minisign signature as now. The script's checks (16 KB alignment, no unresolved symbols) stay. 1.0.23's removal of
  WASI/wasm build options doesn't touch the NDK build.
- `Sodium.kt` (JNA mapping) and `CfNativeModule.kt` (libsodium.js-shaped functions): add `crypto_sign_seed_keypair`,
  `crypto_sign_detached`, `crypto_sign_verify_detached`, `crypto_pqsign_mldsa44_seed_keypair`,
  `crypto_pqsign_mldsa44_detached_ctx`, `crypto_pqsign_mldsa44_verify_detached_ctx`, with output sizes checked before
  the buffers are made (as the module does). `unsigned long long *siglen_p` maps to a `LongByReference`.
- CI caches the built library by version: the cache key follows `VERSION`, so the first build after the bump builds
  it once.

**Done in WP0.** `SHA256=7a43b975…47adf4` of `libsodium-1.0.23.tar.gz`, whose minisign signature (libsodium's key,
trusted comment `file:libsodium-1.0.23.tar.gz`, timestamp 2026-12-22) verified. The script built `arm64-v8a` with NDK
30.0.16248370 locally, its checks passing; the six functions are exported. The Kotlin bindings take `siglen_p` as a
null `LongArray?` like the module's other `*_p` outputs (the size is fixed). As a cross-check, a small C program on
libsodium 1.0.23 (the same source, built for the Mac) derives the vectors' public keys from their seeds and verifies
the web's signatures with exactly the calls the Kotlin module makes. The Kotlin code itself is compiled and run only
by the Android CI build and the central emulator check.

### 11.3 Go (server and tools)

Go 1.27 (which the project uses) has `crypto/mldsa` in the standard library (`NewPublicKey(MLDSA44(), pk)`,
`Verify(pk, msg, sig, &Options{Context: "cipherfilm"})`) and `crypto/ed25519`. No new module dependency. The server uses
them to check `identity_sig` and `roster_sig` (§2.3, §6.2); the `cipherfilm` tool (`tools/cmd/cipherfilm`) uses them in the
vector tests and in WP8. Go never signs.

A check in WP0: the ML-DSA public key libsodium makes from a seed must equal `mldsa.NewPrivateKey(MLDSA44(), seed)
.PublicKey()` in Go (FIPS 204 key generation from ξ). If they differ, nothing breaks (Go only verifies, with the
published key bytes), but the vectors then pin the libsodium key and the doc says so.

**Checked in WP0: they are equal.** `mldsa.NewPrivateKey(mldsa.MLDSA44(), mlSeed).PublicKey().Bytes()` equals the
ML-DSA half of the vectors' `sig_pubkey` made by libsodium.js, and `ed25519.NewKeyFromSeed(edSeed)` its Ed25519 half
(`TestSignKeysFromMaster` in both tools). Both tools' `go.mod` say `go 1.27.0` now (`crypto/mldsa` is new in 1.27).

### 11.4 Cost

| Work | Estimate |
|---|---|
| Web: bump, BigInt adapter if needed, new types, tests green | 0.5–1 day |
| Android: build script bump, six bindings, unit tests, a build on CI | 1 day |
| Go: verification helpers, vectors | 0.5 day |
| Signing core: keys, identity statement, roster, contacts document, safety code, changed-key flow (shared code + web and Android UI) | 3–4 days |
| **Total for authenticity (the part option 2 wouldn't need)** | **about 5–6.5 days**, of which about 2.5 days is the libsodium upgrade itself |

Sizes per account: 1345 B signing key + 2485 B identity signature; 2.5 KB per roster change. Time: Ed25519 and
ML-DSA-44 sign and verify take well under a millisecond natively and a few milliseconds in WebAssembly; a share load
verifies one or two signatures.

---

## 12. Rejected alternatives (short)

- **No signatures, only safety numbers and TOFU** (option 2): cheaper by about 5 days, but the server could forge an
  invitation "from" anyone, and members would have to trust the server's member list. The owner chose signatures.
- **Reusing `album_items` for contributors' photos:** old owner apps and the tools would see other people's item ids;
  a separate table keeps every old reader's view exactly as it was.
- **Sharing the item key's metadata directly:** would show the place to every member; the shared copy is cheap.
- **A link that carries `K_S` with no server check:** would allow offline password guessing by anyone with the link.
- **One random key for the album forever:** removing someone would only be server-enforced.
- **Signing each added photo:** 2.5 KB per photo; little gain (§2.7).

---

## 13. Test plan

### 13.1 Server (Go, `server/shares_test.go`, `server/links_test.go`)

- Migration runs twice; old databases keep working; `albumsOf` and `/api/albums` answers unchanged for an owner with a
  shared album (contributors' photos absent).
- Every route: 404 for non-members, for invited-only where joined is needed, for other people's items; owner vs
  member rights for removing; only own, finished, untrashed items can be added; `orig = 0` blocks segments.
- Roster checks: wrong seq, wrong member list, bad signature (Ed25519 part, ML-DSA part, each alone), wrong owner key.
- `PUT /api/me/sig-pubkey`: bad signature 400, a first key without or with a wrong possession answer 403, same value
  204, different value without proof 409, with proof 204 and an activity-log entry.
- Triggers: trash/restore/purge/aux replace bump share rev and ping members; `album_items` delete removes the owner's
  share row; member delete and album-link delete set `needs_rotation`; account deletion cascades and leaves no
  tombstones.
- `?since`: changes, tombstones, `reset` on epoch change and on old cursors; removals over 2,000 → reset.
- Rotation: commit with a missing row → 409 with the ids; commit with wrong grants or links → 409; concurrent add during
  rotation; members' old-epoch add after commit → 409 `epoch_changed`.
- Quota: share rows charged to the item's owner (including `next_wrap` during rotation), 413 at the limit; the usage
  counter equals the full sum after every operation (the existing integrity test extended).
- `DELETE /api/albums/{id}` of a shared album → 409.
- Links: params/open 404 alike for missing, expired and revoked; wrong access counts and locks (per link, per source);
  sessions expire, end on revoke and on expiry; link endpoints never return account data (assert the exact JSON keys);
  cookies are ignored on link routes; `X-CF-Link` required.
- Limits (shares, members, items, links), body deadlines, `-race` for rotation vs adds.
- Notices: kinds, `actor`, who sees them; old-client decode test data.

### 13.2 Crypto vectors (`tools/decrypt/testdata/sharing.json`)

Made by `web/src/crypto/vectors.gen.test.ts` (fixed seeds, fixed nonces and the deterministic X-Wing encapsulation as
for `xwing.json`). Contents: a master key → `sig_pubkey` and `fp`; an identity payload and signature; a roster payload
(bytes) and signature; a safety number and QR code for two fingerprints (since 2.17, `sign.pair`); a grant; an owner copy; an item key wrap; a share name; a
shared metadata blob; link values for one `f` without and with a password (small fixed Argon2 settings within range for
the test) → lookup, `K_L`, access, wrapped key, owner copy in both forms (`f`, `f ‖ K_L`). Checked by web (vitest, byte-exact), Go (`tools/cmd/cipherfilm`
tests: verify both signature halves with `crypto/ed25519` and `crypto/mldsa`, open grant with Go's
X-Wing, unwrap everything, and reject flipped bits, wrong ids, wrong epochs, wrong labels, wrong context) and Android
(a jest test through the native shim that the same seeds give the same public keys and that the signatures verify).

### 13.3 Web unit tests (vitest)

`sign.test.ts`, `share.test.ts` (roster encode/decode/check, each failure path of §2.7), `link.test.ts`,
`contacts.test.ts` (new/same/changed, `v` rollback refused, merge with device copy), the shared-metadata allow-list
(gps only with places; unknown fields dropped), the `orig` decision, shares store (`?since`, reset on epoch), rotation
driver (missing ids retry), the link page never touching `localStorage`/`indexedDB`/`sessionStorage` (spies) and never
calling `/api/me`, i18n coverage, the live-update "unknown topic does nothing" test for the 2.15.0 logic.

### 13.4 Android unit tests (jest / vitest in mobile)

Native shim bindings (sizes, round trip), shares store, accept flow checks, add flow (places, originals), i18n coverage.

### 13.5 End-to-end (Playwright, written in WP6, run centrally)

1. A shares an album with B; B sees the invitation, compares the code, accepts; B sees A's photos; B adds two photos;
   A sees them with B as the one who added them.
2. Places: B adds a photo with a place without "Include places" → A sees no place and no original; with it → both.
3. A removes one of B's photos; B removes one own; B can't remove A's.
4. A removes B → B's album disappears, B's photos stay in B's library, the epoch goes up, A's other member C still sees
   everything.
5. Changed key: the test swaps B's published key in the database → A's app refuses with the warning.
6. Link without password, with password, wrong password limit, expiry, revoke; the link page in a browser signed in as
   C doesn't touch C's library.
7. A 2.15.0-shaped client (API calls of the old app) deleting the shared album gets 409; removing a photo from the album
   removes it from the share.

---

## 14. Implementation plan (work packages)

Each package is one branch, merged in this order. Each ends with its tests green, docs updated and a CHANGELOG line
where users see something.

**WP0 — libsodium 1.0.23 and signing primitives**
Files: `web/package.json`, `web/package-lock.json`, `web/src/crypto/sodium.ts` (adapter if needed),
`web/src/vendor.d.ts`, `web/src/crypto/sign.ts` + test, `web/src/crypto/kdf.ts` (new contexts),
`mobile/modules/cf-native/scripts/build-libsodium.sh`, `…/Sodium.kt`, `…/CfNativeModule.kt`, mobile shim types,
`tools/cmd/cipherfilm/sign.go` (verify only; `cipherfilm-decrypt` reads no shares), vectors (`sign` part).
Done: all existing web, Android and Go tests pass on 1.0.23; sign/verify round trip on web and Android; Go verifies the
web's vector signature; the ML-DSA key-from-seed check of §11.3 done and written down; bundle size noted.

**WP1 — Server core**
Files: `server/shares.go` (migration, triggers, routes), `server/links.go`, `server/sharekeys.go` (sig-pubkey,
lookup, Go verification of identity and roster), `server/usage.go`, `server/albums.go` (409 on shared delete),
`server/items.go` (pings to share members), `server/events.go` (topics), `server/notices.go` (kinds, `actor`),
`server/index.go` (`contacts` blob), `server/limiter.go` (link buckets), tests of §13.1.
Done: every test of §13.1 passes with `-race`; 2.15.0 API answers byte-for-byte unchanged for an account without
shares (existing tests untouched and green).

**WP2 — Shared crypto**
Files: `web/src/crypto/share.ts`, `link.ts`, `contacts.ts` + tests, `vectors.gen.test.ts`,
`tools/decrypt/testdata/sharing.json`, Go vector tests in both tools, docs/CRYPTO.md (new section "Sharing", the
contexts, formats).
Done: vectors byte-exact on web and Go, all failure cases rejected.

**Done (2026-12-26).** `web/src/crypto/share.ts`, `link.ts`, `contacts.ts` with tests; the vectors' `share`, `link`
and `contacts` parts (fixed keys and nonces, the deterministic X-Wing encapsulation; every byte pinned but the ML-DSA
halves) are checked byte-exact on the web, on Android's libsodium stand-in (`mobile/src/crypto/share.test.ts`), in
the `cipherfilm` tool (`tools/cmd/cipherfilm/share.go` with `share_test.go`) and against the server's own code
(`server/sharingvectors_test.go`: `identityPayload`, `verifyHybrid`, `fingerprint`, `parseRoster`/`encode`, the
lengths it checks). Alignments made: the roster's role byte written into §2.7; the server's roster parser now also
refuses the owner as a member and `seq`/`epoch` 0, as the clients do; `GET /api/shares` hands out `pubkey` and
`kem_pubkey` of the owner and `pubkey` of members (the identity statement can't be checked without them); epochs
capped at 2^31 − 1 (§2.4). Android needed no new native bindings: everything the shared code calls was there (Argon2id
for link passwords goes through `mobile/src/crypto/kdf-async.ts`'s new `pwhashAsync`, the web's through the kdf
worker).

**WP3 — Web: keys, contacts, shared albums (view, invite, accept, leave, remove, rotation)**
Files: `web/src/kem.ts` (signing key at unlock) or new `web/src/sigkey.ts`, `web/src/shares.ts`, `web/src/contacts.ts`,
`web/src/albums.ts`, `web/src/screens.tsx` (now `web/src/screens/`), item-source refactor in `grid.tsx`/`lightbox.tsx`/`player.ts`/
`downloads.ts`/`sw.ts`, `web/src/live.ts`, `web/src/noticesui.tsx`, i18n.
Done: e2e flows 1, 4, 5 pass by hand against a local server; unit tests of §13.3 for these parts.

**WP4 — Web: adding photos, places, originals, edits, repair**
Files: `web/src/shares.ts`, upload path (`upqueue.ts`), edit hooks (`web/src/edit/*`), dialogs, i18n; a test that
thumbnails and previews carry no EXIF.
Done: flows 2 and 3; shared metadata updated after an edit; repair of photos added by an old app.

**WP3 and WP4 done on the web (2026-12-26).** `web/src/sigkey.ts` (signing key at unlock, after the X-Wing key;
a different key on the server is never taken: Account › Sharing and the Albums page warn and "Put my key back" sends
it with the password proof), `web/src/contacts.ts` (the pins: server blob plus this browser's sealed copy, named by
the account's own fingerprint, merged; an older server copy is refused), `web/src/shares.ts` (the store: every check
of §2.7 before anything shows, the device's seq high-water, per-share ListSync, invite, roles, rename, remove with the
new epoch at once, rotation with the `missing` retry, pending rotations at unlock, accept, decline, leave, adding with
the `epoch_changed` retry, the shared metadata rewritten after an edit and at unlock when `mv` is behind, the §9
repair), `web/src/source.ts` (item sources for grid, lightbox, player, downloads, Service Worker; `swbase.ts` is the
worker's allow-list of base paths), `web/src/share/ui.tsx` (invitations, "Shared with you", the shared album page,
people panel, Verify encryption, the add question), Account › Sharing and the administrator's switches in
`web/src/screens.tsx` (now `web/src/screens/`), `web/src/jpegmeta.ts` (thumbnails and previews drawn by the app keep no APPn or comment
segment). Tests: `web/src/share/*.test.ts` against a server held in memory (`share/fakeserver.ts`), `jpegmeta.test.ts`,
the worker's base path in `sw.test.ts`. E2E flows 1 to 5: `e2e/zzzzzzzzzzzsharing.spec.ts`, run by `make e2e` since the integration.
Deviations and limits:
- The web has no translations, so no `t()` strings; English only.
- An owner's shared album opens as the shared album (all members' photos); its private `album_items` keep the
  owner's photos only, as §9 says. A video left out of the share (place, "Leave it out") stays out of the album too.
- A photo shared without its original downloads as its preview (a JPEG); a video without its file shows its still.
- Upload into a shared album asks the places question before the file picker opens, for all files of that pick.
- Flow 5 of the e2e changes the server's answer in the browser (a statement that doesn't verify: "Key not verified");
  a valid statement with another key ("changed") is covered by the unit tests, as the e2e can't sign one.
- Rotation and links with a password: settled in WP5 (a password link's owner copy holds `f ‖ K_L`, §4.2); the
  rotation takes every link's key from `ownerLinkKey` (integration, below).
- Links in the owner's people panel: `share/ui.tsx` shows `AlbumLinksPanel` (links.tsx, loaded lazily) there. Since
  the one-Share change, `share/sharedlg.tsx` holds the Share dialogs of an album not shared yet and of photos.

**WP5 — Web: links and the link page**
Files: `web/src/crypto/link.ts` (from WP2), `web/src/share/linkview.tsx`, `web/src/main.tsx` (`/s` route before
session), `web/src/sw.ts` (link token, base path), link management UI, i18n.
Done: flow 6; the storage-spy test; CSP unchanged (server static test).

**Done (2026-12-26).** The link page (`web/src/boot.ts`, `web/src/share/linkview.tsx`, `linkclient.ts`,
`linkmedia.ts`), the owner's links (`web/src/share/linkowner.ts`, `links.tsx`: album and selection links with
expiry and password, copy, list under Account › Shared links, revoke), a rotation driver for the new epoch after a
revoke (then `web/src/share/rotate.ts`, merged into `web/src/shares.ts` in the integration below; members' grants
to the X-Wing key of an identity statement that verifies under the roster's fingerprint), the Service Worker's link token (`X-CF-Link`, `/api/link/` segments, `credentials:
"omit"`, a per-tab `forget`). Server: `POST /api/link/open` also answers the share's id (needed for the ADs); a static
test that `/s` gets the app's headers unchanged; a password link's owner copy holds `f ‖ K_L` (105 B, §4.2, as on
Android), so links with a password get the new key at a rotation too (server takes 73 or 105 bytes; vectors
`owner_copy_kl`; the Go tools read both). e2e flow 6: `e2e/zzzzzzzzzzzsharelinks.spec.ts` (run by `make e2e`; the expiry checked by hand once, the server clock moved in the database). The two open points (photos in the trash at a rotation, an album
made a share for its link and photos added later) were settled in the integration below.

**Integration of WP3–WP5 and WP7 (2026-12-26).**
- One rotation driver on the web: `rotate` in `web/src/shares.ts` (`share/rotate.ts` is gone). It checks every
  listed member against the pinned key and the roster's fingerprint and every listed link against the signed roster
  (expiry, password), takes each link's `K_L` from `ownerLinkKey`, revokes first an older password link whose owner
  copy holds `f` alone (and says how many), starts over when the share changed meanwhile (`roster_seq`,
  `members_changed`, `epoch_changed`), and wraps the rows of the owner's rotation list. Revoking an album link and a
  link made for an album due a new key go through `rotateShareById`.
- Photos in the trash at a rotation: the server's new owner-only `GET /api/shares/{id}/rotate/items` lists every row
  with its wrap, so they get the new key too (both apps use it). Chosen over leaving them out of the commit's
  `missing` check: such a photo restored later would carry a wrap of the old epoch, which members can't open. It
  tells the owner nothing new: the owner already held those wraps.
- One publisher of the signing key on the web: `web/src/sigkey.ts`; `linkowner.ts` takes the keys from `signingReady`
  (which publishes when the server has none and stops on a different one).
- An album made a share for its link is made and filled by the store (`createShare`, `addPlanned`: places as chosen,
  a video with a place without places as its still) and the store loads again: the album is then a shared album, and
  photos added to it later go into the share and onto its links (WP4's add path; the §9 repair for older apps).
- The owner copy is the same on both platforms: `f ‖ K_L` (105 B) for a link with a password, `f` (73 B) without;
  Android's `mobile/src/linkOwnerCopy.ts` calls the shared `@crypto/link` functions.
- The Service Worker takes a share's base path and a link token in one hand-off (never both), and keys its segment
  cache by both.

**WP6 — Docs and e2e**
Files: `docs/THREAT_MODEL.md` (§10), `docs/CRYPTO.md` (if not done in WP2), `docs/TOOLS.md`, README (Features,
Honest limits: drop "No sharing between people", add the limits of §3.9 and §10), `e2e/*sharing*.spec.ts` (written,
run centrally), CHANGELOG.
Done: docs reviewed against the built behaviour; e2e specs written.

**WP7 — Android**
Files: `mobile/src/shares.ts`, `mobile/src/sharesStore.ts`, `mobile/src/contacts.ts`, `mobile/src/app/albums.tsx`,
`mobile/src/app/shared/[id].tsx` (or album screen share mode), invitation screen, add flow, rotation at unlock,
`mobile/src/live.ts`/`liveSync.ts`, notices, i18n.
Done: tests of §13.4; emulator check (central) of accept, view, add with and without places, leave, owner removing a
member with rotation.

**WP8 — Optional: tools export shared albums**
Files: `tools/cmd/cipherfilm/export.go` (`--shared`: albums shared with the account and others' photos in the account's own
shared albums, into `Shared/<album>/`, after checking the roster against pins kept in the export folder),
`cipherfilm-decrypt` (same from a backup, keys from the database), docs/TOOLS.md.
Done: export of a test server with a shared album gives every photo once; a tampered roster is refused.

WP0 and WP1 can run in parallel; WP2 needs WP0; WP3–WP5 need WP1 and WP2; WP7 needs WP1 and WP2 (and benefits from
WP3's item-source design); WP6 last.

---

## 15. What a release needs

Web and Android of this version, and the server. Sharing between two people works only when both use the new apps.
No migration of existing data. The pins watcher's libsodium issue closes with WP0.

## 16. Owner decisions (2026-12-26)

1. **Two roles:** the owner chooses per member "can view" or "can view and add". The role is in the signed roster, and
   the server refuses adding (and the client hides it) for view-only members.
2. **Only the owner makes links.** Members can't share the album further by link.
3. **Places off by default**, as specified: an image with a place is shared without its original unless "Include
   places" is on for that add.
4. **Admins can turn sharing off**, server-wide and per account (default on). Off: no new shares, invitations or links;
   existing shares stay readable but can't grow; the owner can still remove members and links.
5. **Admin log** keeps the sharing events, as specified (self-hosted family servers; the admin runs the server anyway).
6. **Leaving takes the member's photos with them**; no "keep a copy" in v1.
7. **WP8 (export of others' photos) later**, not in the first release.
8. **Android makes links too** (owner changed this on 2026-12-26): creating, listing and revoking links, with expiry
   and password, are part of WP7, with the same formats and checks as the web (WP2's link crypto is shared code). The
   Android link UI hands the link to Android's share sheet; the fragment never goes to the server or a log.
9. **libsodium 1.0.23** is built in before the pins check's 7-day cooldown ended; shipped in 2.16.0.

## 17. Safety: blocking, reports (Google Play's User Generated Content policy)

Built 2026-12-26 (server `server/safety.go`, web `web/src/share/safety.ts`, `safetyui.tsx`, `adminreports.tsx`,
Android `mobile/src/safety.ts`, `SafetyDialogs.tsx`). The developer can't see shared content: it is end-to-end
encrypted on servers the users or their administrator run. So reports and moderation go to **that server's
administrators**, who already run the server and can turn sharing off for an account (§16 decision 4).

### 17.1 No sharing rules screen (removed after 2.16.0)

2.16.0 showed a short screen with sharing rules, accepted once per account before the first share, invitation, accept
or link. The owner removed it (2026-12-27): there is no rules screen any more, and sharing, inviting, accepting and
links need nothing accepted first. Blocking and reporting (§17.2, §17.3) stay exactly as they are.

- The server no longer answers 403 `sharing_rules`, and `POST /api/me/sharing/rules` is gone (404).
- `GET /api/me/sharing` → `{rules_ok: true, blocked: [{user_id, email, at}]}`. `rules_ok` is always true: the Android
  app of 2.16.0 showed the rules when it was false, and then could not accept them.
- The columns `users.sharing_rules` and `users.sharing_rules_at` are no longer created; a database that has them
  keeps them, unread (`server/safety.go`), and a restore does not carry them (`carrySafety` takes over only blocks and
  reports).

### 17.2 Blocking a person

From an invitation, from a shared album's people (also the owner, for a member), and listed with Unblock under
Account › Sharing. Only someone who did something toward one in a share can be blocked: the owner of a share one is
in (an invitation counts: they sent it), or someone who joined a share one owns or is in. Someone one only invited,
who never joined, can't be blocked or reported (cancel the invitation instead), so an inviter can't report a person
for nothing they did. A block already made is kept.

| Route | Body → answer |
|---|---|
| `POST /api/me/blocks` | `{user_id}` → 204 (again: 204); 404 for an account one doesn't share with; 400 for oneself |
| `DELETE /api/me/blocks/{uid}` | → 204 |

What a block does (table `blocks(user_id, blocked_id, at)`, both cascading with the accounts):

- **Open invitations from them** to the blocker end as a decline would: the owner sees the person gone, gets the usual
  "left" notice, the log the usual "left a shared album of". Nothing tells a decline and a block apart.
- **New invitations from them** are stored and answered exactly as any other (201, listed as invited for the owner),
  so they look sent. The blocker isn't told (no notice) and doesn't see them (`GET /api/shares` leaves them out, accept
  answers 404); they don't take the blocker's open-invitation slots. Unblocking shows them again.
- **Their sharing notices** to the blocker are dropped, and the ones the blocker had go at the block.
- **The lookup** (`/api/users/lookup`) answers as before, for both: being blocked shows nowhere.
- **Inviting someone one blocked** answers 409 `{code: "blocked"}` (to the blocker only): unblock first.
- **Albums stay as they are.** A block takes no one out of an album, one's own or someone else's: the apps say so next
  to the block and offer "Leave this album" (member) or "Remove from this album" (owner).

### 17.3 Reporting a person or an album

"Report…" next to a person (invitation, people of an album; on the web under the person's More) and "Report album…"
for a member (under More in the album's head; reports the owner, with the share). The report holds: the reporter and the reported account, the share id (optional; both must be in that
share, and the reported person must own it or have joined it), a reason (`child_safety` "Sexualises minors", `illegal` "Abusive or illegal content", `harassment`, `spam`,
`other` "Something else") and an optional note (at most 500 characters, line breaks allowed, no other control
characters, no text-direction marks). **Never photos, names or keys**: the server has none to give. "Also block" blocks right after.

| Route | Who | Body → answer |
|---|---|---|
| `POST /api/reports` | anyone signed in | `{user_id, share_id?, reason, text?}` → 201; 404 for someone one neither shares with nor blocked; 429 over 10 a day or 100 open |
| `GET /api/admin/reports` | admin | → `{reports: [{id, at, reason, text, share_id, share_owner, state, handled_by, handled_at, reporter: {id, email, sharing_off}, reported: {…}}], open}`: open first, newest first, at most 500 |
| `POST /api/admin/reports/{id}` | admin | `{action: "dismiss"}` or `{action: "sharing_off"}` (turns sharing off for the reported account, the per-account switch, and closes the report) → 200 |

The same report again while the first is open is kept once, with the newer note. Handled reports go after 180 days.
Reports outlive the accounts they name: they keep the e-mail of both sides from when they were sent, and the
administrators' list shows "… (deleted account)" for an account deleted since.
The activity log's sharing part gets "reported someone" (reporter, reported, reason; never the note); the
administrators' part "dismissed a report about" and "turned sharing off" (detail "report").

A restore from a backup keeps the blocks, reports and the unused rules columns of the replaced database (`carrySafety`), so a
restore lifts no block made since and loses no report.

### 17.4 What the server learns from it

Who blocked whom and since when, and every report with its note (docs/THREAT_MODEL.md). Databases from 2.16.0 also
still hold when each account accepted the old sharing rules. Every administrator sees all reports. A dishonest server can ignore a block or drop a report;
it still can't make an invitation readable without the owner's signature and the person accepting.


## 18. Comments and hearts

Built 2026-12-27 (server `server/comments.go`, shared crypto `web/src/crypto/comment.ts` and `commentview.ts`, web
`web/src/comments.ts` and `web/src/share/comments.tsx`, Android `mobile/src/comments.ts` and `CommentsSheet.tsx`, Go
decoder `tools/cmd/cipherfilm/commentopen_test.go` (test only), vectors `tools/decrypt/testdata/comments.json`).

**Who.** The owner and every joined member of a shared album (both roles: "can view" members comment too) can give a
photo or video a heart, and comment on a photo or video or on the album as a whole. The author deletes their own
comment; the owner deletes any comment in their album. There is no editing (delete and write again). Invited people,
removed members, other accounts and link holders see none of it and can't post (404; the link routes have no comments).
Selections (link-only shares) have no comments. A blocked person's comments and hearts are left out for the one who
blocked them, by the server (the list) and by the apps (their own block list). A comment can be reported through the
report flow of §17.3 with its id (`comment_id`, with the album's `share_id`); the administrators get the id, never the
text, so the reporter's note says what it was about.

### 18.1 Format

```
K_C(e)   = KDF(K_S(e), "SHARECMT", e)                       the comment key of epoch e (new context, §2.1)
ct       = wrap(pad(UTF-8 text, 64), K_C(e), "share/comment", share_id ":" e ":" target ":" comment_id ":" author_id)
           target = the item id, or "album"; a fresh random nonce each time; at most 4073 bytes
P        = id16(share_id) ‖ u32(e) ‖ u8(1 album, 2 item) ‖ id16(item_id; 16 zero bytes for the album) ‖ id16(comment_id)
           ‖ id16(author_id) ‖ u64(ts) ‖ H(ct)                                                         109 bytes
sig      = sign("cipherfilm/comment/v1", P)                 the author's hybrid signature (§2.2)
prev(e)  = wrap(K_C(e), K_C(e+1), "wrap/share/cprev", share_id ":" e)                                  73 bytes
```

The text has 1 to 1,000 characters (code points), trimmed, no control characters but line breaks, no text-direction
marks (`cleanCommentText`; a decrypted text that breaks this counts as not verified). The comment id is 16 random
bytes the author's device makes, so it is signed before the server sees it; `ts` is the author's clock in unix
seconds (the server refuses one more than 15 minutes from its own, `clock`). So the server can't write a comment, change
one, give it to another author, move it to another photo, album or epoch, or date it anew: each changes `P` or `ct`.
It can still withhold or delete comments, and show them in another order than written (the apps sort by the signed
`ts`).

**Older epochs.** After a member is removed the owner's device makes a new epoch (§3.8). Comments are not encrypted
again (the author's signature covers the ciphertext): instead the commit carries `prev_wrap` = `prev(n)`, the old
epoch's comment key under the new one, and the server keeps it (`share_ckeys`). Whoever holds the current `K_S` walks
back one epoch at a time (`commentKeys`), so remaining members and people who join later read the album's earlier
comments; a removed member gets no new grant and so no key to anything written after. Only comment keys are chained,
never share keys, so the chain opens no old item key wrap. A new epoch made by an app before comments (2.17.0) sends no
`prev_wrap`: comments from before it show as "Written before the album's key changed; it can't be read here" (it
could only matter for comments written with a newer app before an older app's rotation).

**Checking on display.** Each comment's signature is verified with the key this device trusts for its author: its own
(from the master key), the owner's pinned key, a member's key when it is the one the owner signed in the roster
(status ok), else the key pinned for that person in the contacts document. No key, a signature that doesn't verify, a
text that doesn't open or isn't clean, or an author who is no longer in the album (not the owner, nor a member of
the signed roster the server still lists: `inAlbumNow`): the apps show "This comment couldn't be verified" instead of
the text. A former member may have kept an older epoch's key (or the current one while the new key is due), and
nothing the server can't make up says when they wrote: the signed time is their own word, `created_at` the server's.
So with the server they could add comments dated before they lost access; their comments, also the real ones from
before, show as not verified. Post-quantum: nothing new is sealed to a public key; the texts are symmetric (XChaCha20-Poly1305 under a
key from the X-Wing-delivered `K_S`), the signatures hybrid.

### 18.2 Server

Tables `share_comments` (id, share, item or NULL for the album, author, epoch, ts, ct, sig, created_at, rev),
`share_hearts` (share, item, user, at, rev), `share_comment_tombs`, `share_ckeys` (share, epoch, wrap); columns
`shares.crev`, `shares.ctomb_floor`, `reports.comment_id`. Everything cascades: a share stopped, a photo purged or taken
out of the album (also when its owner leaves), an account deleted (its comments and hearts go; its comments on others'
photos too).

| Route | Who | Body → answer |
|---|---|---|
| `GET /api/shares/{id}/comments?since=` | owner, joined | → `{comments: [{id, item_id ("" album), author_id, epoch, ts, ct, sig, created_at}], hearts: [{item_id, user_id, at}], removed: ["c:<id>", "h:<item>:<user>"], chain: {"<epoch>": wrap}, cursor, more, reset}`; pages of 500 comments and 2,000 hearts |
| `POST /api/shares/{id}/comments` | owner, joined | `{id, item_id, epoch, ts, ct, sig}` → 201 `{created_at}`. The server rebuilds `P` and verifies `sig` with the caller's published key (400 `signature`); 409 `epoch_changed`, 409 `needs_rotation` (someone lost access and still holds the current key, as for adding photos), 409 `exists`, 400 `clock`, 400 `too_many` |
| `DELETE /api/shares/{id}/comments/{cid}` | author, or the album's owner | → 200 |
| `PUT`/`DELETE /api/shares/{id}/items/{item}/heart` | owner, joined | → 200, again: 200 |

Limits: 10,000 comments per album, of which one member (not the owner) may hold at most 2,000, so one member alone
can't fill the album for the others (400 `too_many`, as for the album's total); 120 comments and 600 hearts per account per hour. Comments cost no storage quota
(bounded by the cap, like rosters). Sharing turned off (server or account, §16 decision 4) stops new comments and
hearts; deleting stays possible. Live updates: topic `comments` to the owner and joined members (and to someone who
blocks or unblocks, whose app then loads again from the start). Notices: `share_comment`, "New comment in a shared
album", to the others in the album, never with a name, the text or the album; one until it's dismissed; not to someone
who blocked the author. No activity-log entries for comments or hearts (they would flood the log; the server keeps the
rows anyway). A restore (§2.7 "Restoring a backup") takes the comments, hearts and key chain of the replaced database
along with its shares.

### 18.3 What the server learns

Who hearted which photo (an opaque id) and when; who commented on which photo or on the album, when, and roughly how
long the text is (padded to 64 bytes); who deleted what. Never the text. Administrators see comment ids in reports.

### 18.4 Apps

Web: in a shared album's viewer a heart (with a count) and a Comments button in the top row; the photo's comments at
the end of its details panel. On the album page a Comments button with the number of new comments (album and photos;
"new" = by others, taken by the server after the newest one this browser showed), opening the album's comments.
Android: the same in the shared album screen (a comments button with a badge in the app bar) and in the shared photo
viewer (heart and comments in the bottom bar, a sheet with the comments), in English and German. Texts live only in
memory and go at every lock; the "seen" marks (album ids and times) stay on the device until sign-out.

**Export.** `cipherfilm export` and `cipherfilm-decrypt` don't export comments: they export the account's own photos
(§7.4), and comments need the share key and the authors' pinned keys to be checked. `tools/cmd/cipherfilm/commentopen_test.go`
opens and checks a comment against the vectors; `cipherfilm export --shared` (§19.5) doesn't export comments
yet.

## 19. Partner sharing: sharing a whole library (built 2026-12-27)

Built on the share machinery of §1–§9 (server `server/shares.go`, `sharekeys.go`; shared code
`web/src/crypto/partner.ts`, also Android's `@crypto/partner`; web `web/src/partner.ts`, `share/partnerui.tsx`,
`share/keep.ts`, `share/partnertimeline.ts`; Android `mobile/src/partnerSync.ts`, `partnerCatchUp.ts`,
`partnerSettings.ts`, `partnerPing.ts`, `keepShared.ts`, `shareLists.ts`, `app/partner.tsx`; CLI
`tools/cmd/cipherfilm/exportshared.go`).

### 19.1 What it is

An owner shares their library (whole, from a start date, and/or only photos of chosen people; with or without places)
with one to five accounts on the same server, view only. It is a share of a third kind, **`partner`** (roster kind
byte 3), next to `album` (1) and `selection` (2):

- At most one per owner (`POST /api/shares` with `kind: "partner"` → 409 `partner_exists` for a second), at most 5
  members (the server's `maxPartnerMembers`), each with role 1 ("can view"). A roster of kind 3 with role 2 or with
  links is refused by the server (`errRoster`), the web, Android and the `cipherfilm` tool (`share.go`). No links: `POST
  /api/shares/{id}/links` → 400 `partner_no_links`.
- The name is `"Library"`, encrypted like any share name; the apps show "<owner e-mail>'s library".
- The per-share cap of 2000 rows (`maxShareItems`) doesn't apply; the owner's total of shared rows
  (`maxShareRowsOwned`) does.
- Invitation, accept, decline, leave, remove, Verify encryption, rotation and stop are exactly as for an album (§3,
  §5). The notice is `partner_invited` ("wants to share their library with you"); the activity log says "shared their
  library with" and "stopped sharing their library".
- The SQLite CHECK on `shares.kind` gains `'partner'` by rebuilding the table (`migratePartnerKind`, foreign keys off
  on a dedicated connection, `foreign_key_check` after).

### 19.2 The settings document

What is shared is the owner's choice, stored so every device of theirs fills the share alike, and never told to the
server: `{v, s, since, people, places}`, `v` a version raised by every write, `s` the partner share's id, `since` a
capture time in ms (0: everything), `people` up to 50 person ids of the account's people document, `places` a boolean.
Strictly checked (no other keys). Sealed as `wrap(sodium_pad(JSON, 256), KDF(master, "PARTNERS", 0), "blob/partner",
user_id)` and stored as the account blob `partner` (`GET/PUT /api/me/blobs/partner`, optimistic version like the
contacts document). Test vector: `partner` in `tools/decrypt/testdata/sharing.json`.

Rollback: each device keeps the highest `v` it saw (web: `localStorage`, named by the device's signing fingerprint,
dropped at sign-out, plus memory for the tab; Android: a private file named by a keyed hash of the master key, kept
over sign-outs). An older document is refused, and the next write goes above it. Settings are used only when they open,
aren't rolled back and name this very share (`s`): settings left over from a stopped share are never used for a new one.

### 19.3 Filling the share: the catch-up pass

The phone's background backup has no master key, so it can't wrap a new photo's key for the share. The owner's next
**unlocked** session, on the web or Android, adds it. A pass (`planCatchUp`, shared code):

- Lists the share's rows and judges each: a row is the photo's **own** only when its wrap opens under K_S to exactly
  the photo's own item key and its shared copy opens under that key (the server's list and `added_by` prove nothing).
- Removes rows that aren't the photo's own, of photos gone (deleted, in the trash), in the locked folder, archived,
  before the start date or not showing a chosen person. Narrows rows that carry a place when places are off (shared copy
  written again without it, original taken away where `origFor` says so).
- Adds the wanted photos without a row, newest first, with `sharedMetaOf(meta, places)` and `origFor` (a video that may
  hold a place goes as its still without places: "ask" counts as 0 here, there is no one to ask).
- A motion photo's linked video (docs/MOTION.md) follows its photo: added right after it and taken out with it, judged
  by the photo for the date and the people, and only where it may go along as in an album (`motionGoesAlong`: never
  after the photo's date or place was changed, only with its original, never with a place that isn't included; with
  places turned off, a video whose file holds a place leaves). Members see the pair as a motion photo.
- At most 2000 adds and 2000 removals per pass; the driver runs a few passes per trigger, then waits for the next one.
  Each pass recomputes the whole difference, so it is idempotent and resumes after any interruption. Adds go in
  batches of 500; `epoch_changed` reloads the shares once, `needs_rotation` makes the new key first.
- **Only removals** while the settings aren't usable (missing, unreadable, rolled back, another share's), the share is
  frozen (sharing turned off by an administrator) or a new key is due; and, with people chosen but this device's face
  groups not ready, adds nothing and removes only for reasons that don't depend on the people, so a device without the
  faces never empties the share.
- **Chosen people come from vouched faces only.** Index entries are sealed to the account's public key, which the
  server holds, so it could make one with a chosen person's face vector for a photo the owner never chose. The people
  filter therefore groups only the faces of entries an unlocked device of the owner computed and tagged under the
  master key (docs/SEARCH.md "Vouched faces"); while a photo of the library has faces only in an entry without a good
  tag (the background indexer's, an older app's, or an inserted one) the device counts as not ready (above) until the
  indexing phone has computed those faces again at its next unlock. An inserted entry can so hold the share still, but
  never make it grow.
- A photo another device of the owner shared but this one can't vouch for (its key only sealed to the public key, not
  yet wrapped again by the phone that uploaded it) keeps its own row; it is never added from here. Two devices so never
  take turns adding and removing it.
- Triggers: after unlock once the library and shares are loaded (after the album upkeep), after changes of the library
  or the shares (debounced: 2 s on the web, 8 s on Android), right after the settings are saved; a photo moved into the
  locked folder or the archive on this device leaves the share at once (`metaWritten` on the web, `partnerPing` on
  Android).

Decisions (owner's brief, decided here): **archived photos are not shared** (the archive is "out of the main view"; a
photo moved there leaves); **the locked folder is never shared**; turning places **off** narrows rows already shared,
turning them **on** applies to photos added from then on (rows already shared stay without places, as for an album:
adding a place to a shared copy needs a fresh choice); a changed start date or people list applies at the next pass in
both directions. The places-off rule is §3.6's.

### 19.4 What members see

- An invitation "<e-mail> wants to share their library with you", accepted after Verify encryption like an album.
- Under Shared with me, "<e-mail>'s library": a shared album page without add, rename, links or remove; "Stop seeing
  this library" leaves it. Never counted toward the member's storage (rows count for the owner only).
- On the web, **Show in my timeline** (per browser, off by default) merges the photos of every library shared with the
  account into the timeline, each with a badge and "Shared by <e-mail>" in the details. They open in the viewer but
  can't be selected, dragged, favorited, edited, shared or trashed; search, albums, people and the map leave them out.
  Android shows them only in the library's own page (no merge in this version).
- Not re-shareable: a member can share only a copy (below).
- No comments or hearts: those are for albums only (§18; the server answers 404 for a library share).

### 19.5 Save to my library and downloads (WP8)

A member of any shared album or library can **Save to my library** one photo or video (viewer button) or **Save all**
(the share's page): the original if the share hands it out, else the preview JPEG; decrypted on the device and
uploaded as a new item under the member's own keys (counts toward their storage, theirs to edit, share and delete).
The copy takes the shared copy's capture date, its place only if the shared copy carries one (a place the file holds
but wasn't shared is dropped and `gps_read` cleared, so sharing the copy on without places never gives out its
original), its edit only with the original. A motion photo (docs/MOTION.md) saved with its original takes the video the share links with it (the Live
Photo MOV or the separate video), copied the same way and linked to the new photo; the file is not searched for a video
again, so where the share left the video out the copy is a still. Downloading originals (one, or a ZIP on the web) was already there and is
unchanged. `cipherfilm export --shared` exports the albums and libraries shared with the account, read-only, into
`Shared/<name>/` (docs/TOOLS.md). Decision 6 of §16 ("no keep a copy in v1") and 7 ("WP8 later") are superseded by
this.

### 19.6 Threat model

The server learns that a share is a partner share, its members, and its size over time (when rows come and go:
bursts after the owner's unlocks), and that the settings blob exists, its padded size and when it changes; never the
settings or why a photo left (docs/THREAT_MODEL.md, "Partner sharing"). Members see the shared part of the library as
it changes.

### 19.7 Tests

Server `server/partner_test.go` (rules, one per owner, member cap, view only, no links, cross-account negatives,
notices, rotation and stop, the migration); shared code `web/src/crypto/partner.test.ts` (settings, rollback,
`planCatchUp`) and the vector; web `web/src/partner.flow.test.ts` (the pass against a stand-in server with real
crypto: adds, forged rows, narrowing, no settings, rollback, people not ready, unvouched own rows, bounds and resume,
epoch retry, key due first, frozen, at-once removal), `share/keep.test.ts`; Android `partnerSync.test.ts`,
`partner.test.ts`; tools `TestSharePartner`, `export_shared_test.go`.
