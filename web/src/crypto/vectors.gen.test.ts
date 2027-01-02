// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Writes known-good ciphertext produced by the app's own code, for the independent Go tools' tests
// (tools/cmd/cipherfilm-decrypt, tools/internal/cfcrypto; the vectors stay in tools/decrypt/testdata). Skipped unless
// WRITE_VECTORS names an output file:
//   WRITE_VECTORS=/out/vectors.json npx vitest run src/crypto/vectors.gen.test.ts
import { writeFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { getSodium, b64, Sodium } from "./sodium";
import { newKdfParams } from "./kdf";
import { createAccount } from "./account";
import { encryptAlbumName, encryptMeta, encryptPreview, newItemKey, wrapItemKey } from "./item";
import { sealItemKey } from "./v2fixture";
import { encryptSegment } from "./file";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

test.skipIf(!process.env.WRITE_VECTORS)("write vectors", async () => {
  const email = "Vector.User@Example.com";
  const password = "correct horse battery staple ü";
  const kdf = newKdfParams(s, 2, 32 * 1024 * 1024);
  const acct = await createAccount(s, email, password, kdf);
  const itemId = "0123456789abcdef0123456789abcdef";
  const itemKey = newItemKey(s);
  const sizes = [0, 1, 70000, 300000]; // empty, tiny, two chunks, five chunks
  const files = sizes.map((size, n) => {
    const id = n.toString(16).padStart(2, "0") + itemId.slice(2);
    const key = newItemKey(s);
    const plain = s.randombytes_buf(size);
    const meta = { name: `file-${n}.bin`, mime: "application/octet-stream", size, lastModified: 1700000000000, capture_ts: 1700000000000 };
    return {
      id, size, count: 1,
      wrapped_item_key: b64(s, wrapItemKey(s, key, acct.masterKey, id)),
      meta_enc: b64(s, encryptMeta(s, meta, key, id)),
      segment0: b64(s, encryptSegment(s, key, id, 0, 1, size, plain)),
      sha256: Buffer.from(s.crypto_hash_sha256(plain)).toString("hex"),
      name: meta.name,
    };
  });
  // a file from the phone's background backup: its key is sealed to the account's public key
  const sealedId = "5e" + itemId.slice(2);
  const sealedKey = newItemKey(s);
  const sealedMeta = { name: "from-backup.jpg", mime: "image/jpeg", size: 1, lastModified: 1700000000000, capture_ts: 1700000000000 };
  const sealed = {
    id: sealedId, size: 1, name: sealedMeta.name,
    wrapped_item_key: b64(s, sealItemKey(s, sealedKey, s.from_base64(acct.bundle.pubkey, s.base64_variants.URLSAFE_NO_PADDING), sealedId)),
    meta_enc: b64(s, encryptMeta(s, sealedMeta, sealedKey, sealedId)),
  };
  const albumId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  writeFileSync(process.env.WRITE_VECTORS!, JSON.stringify({
    email, password, kdf, recovery_words: acct.recoveryWords.join(" "),
    wrapped_master_pw: acct.bundle.wrapped_master_pw, wrapped_master_recovery: acct.bundle.wrapped_master_recovery,
    wrapped_privkey: acct.bundle.wrapped_privkey, pubkey: acct.bundle.pubkey, sealed,
    album: { id: albumId, name: "Sommer 🌅 2024", name_enc: b64(s, encryptAlbumName(s, "Sommer 🌅 2024", acct.masterKey, albumId)) },
    files,
  }));
  expect(files.length).toBe(4);
}, 60_000);

// Sharing (docs/SHARING.md section 13.2), fixed inputs. The "sign" part: the account's signing key from a master key,
// an identity statement, a plain signed message, and the safety number and QR code of a pair. ML-DSA signatures in libsodium are hedged, so a new
// run changes those bytes (everything else stays). Skipped unless WRITE_SHARING_VECTORS names an output file:
//   WRITE_SHARING_VECTORS=../tools/decrypt/testdata/sharing.json npx vitest run src/crypto/vectors.gen.test.ts
test.skipIf(!process.env.WRITE_SHARING_VECTORS)("write sharing vectors", async () => {
  const { signingKeys, fingerprint, identityPayload, sign, SIGN_LABEL } = await import("./sign");
  const { safetyNumber, verifyCode } = await import("./verify");
  const { kemKeyPair } = await import("./sealed");
  const { CTX, subkey } = await import("./kdf");
  const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
  const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
  const master = seq(0x21, 32);
  const keys = signingKeys(s, master);
  const x25519 = s.crypto_scalarmult_base(seq(0x41, 32));
  const kem = kemKeyPair(s, master).pk;
  const identity = { user_id: "0f1e2d3c4b5a69788796a5b4c3d2e1f0", email: "  Anna.Vector@Example.org " };
  const payload = identityPayload(identity.user_id, identity.email, keys.pk, x25519, kem);
  const message = { label: "cipherfilm/test/v1", payload: seq(0x61, 40) };
  const fpA = fingerprint(s, keys.pk);
  const fpB = fingerprint(s, signingKeys(s, seq(0x81, 32)).pk);
  // ---- shared albums (sections 2.4 to 2.7): fixed keys and nonces, so every byte but the ML-DSA halves is pinned
  const sh = await import("./share");
  const ln = await import("./link");
  const ct = await import("./contacts");
  const b = (u: Uint8Array) => b64(s, u);
  const shareId = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
  const ownerId = identity.user_id;
  const memberMaster = seq(0x81, 32);
  const member = { user_id: "1a2b3c4d5e6f708192a3b4c5d6e7f809", email: "bob.vector@example.org" };
  const memberKeys = signingKeys(s, memberMaster);
  const memberKem = kemKeyPair(s, memberMaster).pk;
  const memberX25519 = s.crypto_scalarmult_base(seq(0x91, 32));
  const memberPayload = identityPayload(member.user_id, member.email, memberKeys.pk, memberX25519, memberKem);
  const epoch = 3;
  const shareKey = seq(0xa1, 32);
  const itemId = "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0";
  const itemKey = seq(0xc1, 32);
  const nonce = (n: number) => seq(n, 24);
  const grantFixed = { encSeed: seq(0x11, 64), nonce: nonce(0x02) };
  const grant = sh.sealGrant(s, shareKey, memberKem, shareId, member.user_id, epoch, grantFixed);
  const shareName = "Familie 🌲 2026";
  const nameEnc = sh.encryptShareName(s, shareName, shareKey, shareId, epoch, nonce(0x03));
  const metaIn = {
    name: "IMG_0042.JPG", mime: "image/jpeg", size: 123456, lastModified: 1767225600000, capture_ts: 1767225600000, width: 4032, height: 3024,
    make: "Phone", model: "X", gps: { lat: 47.3769, lon: 8.5417 }, sha256: "00".repeat(32), orig: { capture_ts: 1 }, mv: 4, archived: true, future_field: "x",
  };
  const metaShared = sh.sharedMetaOf(metaIn, false);
  const metaWithPlaces = sh.sharedMetaOf(metaIn, true);
  // links: one without a password, one with (small Argon2 settings at the bottom of the accepted range)
  const f1 = seq(0xe1, 32);
  const f2 = seq(0xf1, 32);
  const link1 = "11111111111111111111111111111111";
  const link2 = "22222222222222222222222222222222";
  const kdf = { salt: b(seq(0x31, 16)), ops: 2, mem: 32 * 1024 * 1024 };
  const password = "Sommer im Garten ü";
  const { pwhash32 } = await import("./kdf");
  const { getSumo } = await import("./sodium-sumo");
  const pw = pwhash32(await getSumo(), password.normalize("NFC"), seq(0x31, 16), kdf.ops, kdf.mem);
  const kl1 = await ln.linkKey(s, f1);
  const kl2 = await ln.linkKey(s, f2, password, kdf);
  const wrapped1 = ln.wrapLinkKey(s, shareKey, kl1, link1, epoch, nonce(0x06));
  const wrapped2 = ln.wrapLinkKey(s, shareKey, kl2, link2, epoch, nonce(0x07));
  const other = { userId: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", fp: seq(0x51, 32), grantHash: seq(0x52, 32), role: sh.ROLE.view };
  const roster = sh.encodeRoster({
    shareId, ownerId, kind: "album", seq: 5, epoch, nameHash: sh.hash32(s, nameEnc),
    members: [other, { userId: member.user_id, fp: fingerprint(s, memberKeys.pk), grantHash: sh.hash32(s, grant), role: sh.ROLE.add }],
    links: [
      { linkId: link2, keyHash: sh.hash32(s, wrapped2), expiresAt: 1767225600, hasPassword: true },
      { linkId: link1, keyHash: sh.hash32(s, wrapped1), expiresAt: 0, hasPassword: false },
    ],
  });
  const contactsDoc = { v: 7, c: { [member.user_id]: { e: member.email, k: b(memberKeys.pk), at: 1767225600, ok: false } } };
  const linkOut = (f: Uint8Array, id: string, kl: Uint8Array, wrapped: Uint8Array, n: number) => ({
    f: hex(f), link_id: id, url: ln.linkUrl(s, "https://photos.example.org", f), lookup: hex(ln.linkLookup(s, f)), base: hex(subkey(s, f, CTX.linkKey, 1)),
    k_l: hex(kl), access: hex(ln.linkAccess(s, kl)), wrapped_key: b(wrapped), owner_copy: b(ln.wrapLinkOwnerCopy(s, f, master, id, nonce(n))),
    owner_copy_kl: b(ln.wrapLinkOwnerCopy(s, f, master, id, nonce(n + 0x10), kl)),
  });
  const share = {
    share_id: shareId, owner_id: ownerId, epoch, share_key: hex(shareKey),
    member: { ...member, master_key: hex(memberMaster), sig_pubkey: b(memberKeys.pk), fp: hex(fingerprint(s, memberKeys.pk)), pubkey: b(memberX25519), kem_pubkey: b(memberKem), identity_payload: b(memberPayload), identity_sig: b(sign(s, memberKeys, SIGN_LABEL.identity, memberPayload)) },
    grant: { enc_seed: hex(grantFixed.encSeed), nonce: hex(grantFixed.nonce), blob: b(grant), hash: hex(sh.hash32(s, grant)) },
    owner_copy: b(sh.wrapOwnShareKey(s, shareKey, master, shareId, epoch, nonce(0x04))),
    item: { id: itemId, item_key: hex(itemKey), key_wrap: b(sh.wrapShareItemKey(s, itemKey, shareKey, shareId, epoch, itemId, nonce(0x05))) },
    name: { name: shareName, blob: b(nameEnc), hash: hex(sh.hash32(s, nameEnc)) },
    meta: { input: metaIn, shared: metaShared, shared_with_places: metaWithPlaces, blob: b(sh.encryptSharedMeta(s, metaShared, itemKey, shareId, itemId, nonce(0x08))) },
    roster: { payload: b(roster), sig: b(sign(s, keys, SIGN_LABEL.roster, roster)), seq: 5 },
  };
  const link = {
    plain: linkOut(f1, link1, kl1, wrapped1, 0x09),
    password: { ...linkOut(f2, link2, kl2, wrapped2, 0x0a), password, kdf, pw: hex(pw) },
  };
  const contacts = { user_id: ownerId, doc: contactsDoc, blob: b(ct.encryptContacts(s, contactsDoc, master, ownerId, nonce(0x0b))) };
  // partner sharing (section 19): the owner's settings document and a roster of kind partner (view only, no links)
  const pt = await import("./partner");
  const partnerId = "7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
  const partnerDoc = { v: 2, s: partnerId, since: 1735689600000, people: ["0011223344556677", "8899aabbccddeeff"], places: false };
  const partnerName = sh.encryptShareName(s, "Library", shareKey, partnerId, 1, nonce(0x0d));
  const partnerGrant = sh.sealGrant(s, shareKey, memberKem, partnerId, member.user_id, 1, { encSeed: seq(0x13, 64), nonce: nonce(0x0e) });
  const partnerRoster = sh.encodeRoster({
    shareId: partnerId, ownerId, kind: "partner", seq: 2, epoch: 1, nameHash: sh.hash32(s, partnerName),
    members: [{ userId: member.user_id, fp: fingerprint(s, memberKeys.pk), grantHash: sh.hash32(s, partnerGrant), role: sh.ROLE.view }], links: [],
  });
  const partner = {
    user_id: ownerId, doc: partnerDoc, blob: b(pt.encryptPartnerSettings(s, partnerDoc, master, ownerId, nonce(0x0c))),
    share_id: partnerId, name: { name: "Library", blob: b(partnerName) }, grant: b(partnerGrant),
    roster: { payload: b(partnerRoster), sig: b(sign(s, keys, SIGN_LABEL.roster, partnerRoster)), seq: 2 },
  };

  const out = {
    comment: "Sharing vectors (docs/SHARING.md section 13.2), written by web/src/crypto/vectors.gen.test.ts with libsodium " + s.sodium_version_string() + ". The ML-DSA half of each signature is randomised (hedged): checkers verify it, they don't compare it. Everything else is fixed (keys, nonces, the X-Wing encapsulation seed) and byte-exact. The owner is sign.identity (master key sign.master_key).",
    sign: {
      master_key: hex(master),
      ed_seed: hex(subkey(s, master, CTX.signEd, 1)),
      ml_seed: hex(subkey(s, master, CTX.signMl, 1)),
      sig_pubkey: b64(s, keys.pk),
      fp: hex(fpA),
      identity: { ...identity, pubkey: b64(s, x25519), kem_pubkey: b64(s, kem), payload: b64(s, payload), sig: b64(s, sign(s, keys, SIGN_LABEL.identity, payload)) },
      message: { label: message.label, payload: hex(message.payload), sig: b64(s, sign(s, keys, message.label, message.payload)) },
      // user_b sorts before user_a, so the QR code's canonical order is checked too
      pair: { fp_a: hex(fpA), fp_b: hex(fpB), user_a: identity.user_id, user_b: "00112233445566778899aabbccddeeff", number: safetyNumber(s, fpA, fpB),
        qr: verifyCode(s, { userId: identity.user_id, fp: fpA }, { userId: "00112233445566778899aabbccddeeff", fp: fpB }) },
    },
    share, link, contacts, partner,
  };
  writeFileSync(process.env.WRITE_SHARING_VECTORS!, JSON.stringify(out, null, 2) + "\n");
  expect(keys.pk.length).toBe(1345);
}, 60_000);

// Comments in shared albums (docs/SHARING.md section 18): a comment on an item and one on the album, each encrypted
// with a fixed nonce and signed by the member of the sharing vectors, and the chain link that carries an older
// epoch's comment key. The ML-DSA halves are hedged (a new run changes them); everything else is byte-exact.
// Skipped unless WRITE_COMMENT_VECTORS names an output file:
//   WRITE_COMMENT_VECTORS=../tools/decrypt/testdata/comments.json npx vitest run src/crypto/vectors.gen.test.ts
test.skipIf(!process.env.WRITE_COMMENT_VECTORS)("write comment vectors", async () => {
  const { signingKeys } = await import("./sign");
  const cm = await import("./comment");
  const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
  const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
  const b = (u: Uint8Array) => b64(s, u);
  const authorMaster = seq(0x81, 32); // the member of sharing.json
  const keys = signingKeys(s, authorMaster);
  const shareId = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
  const authorId = "1a2b3c4d5e6f708192a3b4c5d6e7f809";
  const epoch = 3;
  const shareKey = seq(0xa1, 32); // K_S of epoch 3, as in sharing.json
  const prevShareKey = seq(0xb1, 32); // K_S of epoch 2
  const ck = cm.commentKey(s, shareKey, epoch);
  const prevCk = cm.commentKey(s, prevShareKey, epoch - 1);
  const one = (text: string, itemId: string | null, commentId: string, ts: number, ep: number, key: Uint8Array, n: number) => {
    const place = { shareId, epoch: ep, itemId, commentId, authorId, ts };
    const ct = cm.encryptComment(s, text, key, place, seq(n, 24));
    return { text, item_id: itemId, comment_id: commentId, ts, epoch: ep, ct: b(ct), payload: b(cm.commentPayload(s, place, ct)), sig: b(cm.signComment(s, keys, place, ct)) };
  };
  const out = {
    comment: "Comment vectors (docs/SHARING.md section 18), written by web/src/crypto/vectors.gen.test.ts with libsodium " + s.sodium_version_string() + ". The ML-DSA half of each signature is randomised (hedged): checkers verify it, they don't compare it. Everything else is byte-exact. The author is share.member of sharing.json.",
    share_id: shareId, author_id: authorId, author_sig_pubkey: b(keys.pk), epoch, share_key: hex(shareKey), comment_key: hex(ck),
    prev: { epoch: epoch - 1, share_key: hex(prevShareKey), comment_key: hex(prevCk), wrap: b(cm.wrapPrevCommentKey(s, prevCk, ck, shareId, epoch - 1, seq(0x2c, 24))) },
    item: one("Schön! 🌅\nWo war das?", "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0", "0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c", 1767225600, epoch, ck, 0x3c),
    album: one("Danke fürs Teilen", null, "0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d", 1767225660, epoch, ck, 0x4c),
    old: one("Aus der alten Epoche", "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0", "0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e", 1767000000, epoch - 1, prevCk, 0x5c),
  };
  writeFileSync(process.env.WRITE_COMMENT_VECTORS!, JSON.stringify(out, null, 2) + "\n");
  expect(out.item.ct.length).toBeGreaterThan(0);
}, 60_000);
