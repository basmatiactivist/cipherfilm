import { describe, expect, it, vi } from "vitest";

// Sharing on the phone (docs/SHARING.md sections 2.4 to 2.7 and 4.2): the web's share.ts, link.ts and contacts.ts run
// unchanged on the app's libsodium stand-in (crypto/libsodium.ts), here backed by libsodium.js in place of the Kotlin
// module with its size checks. Every committed vector (tools/decrypt/testdata/sharing.json) comes out byte for byte,
// opens, and fails for the wrong recipient, epoch or account. Every native function these call already exists in
// CfNativeModule (no new bindings).
vi.mock("../../modules/cf-native/src/CfNativeModule", async () => {
  const s = (await import("libsodium-wrappers-sumo")).default;
  await s.ready;
  const fail = (what: string) => { throw new Error(`${what} failed`); };
  return {
    default: {
      randombytes_buf: (n: number) => s.randombytes_buf(n),
      memcmp: (a: Uint8Array, b: Uint8Array) => a.length === b.length && s.memcmp(a, b),
      pad: (u: Uint8Array, b: number) => s.pad(u, b),
      unpad: (u: Uint8Array, b: number) => s.unpad(u, b),
      crypto_generichash: (len: number, m: Uint8Array, key: Uint8Array | null) => {
        if (len < 16 || len > 64) fail("generichash");
        return s.crypto_generichash(len, m, key);
      },
      crypto_kdf_derive_from_key: (len: number, id: number, ctx: string, key: Uint8Array) => {
        if (ctx.length !== 8 || key.length !== 32) fail("kdf");
        return s.crypto_kdf_derive_from_key(len, id, ctx, key);
      },
      crypto_pwhash: (len: number, pw: Uint8Array, salt: Uint8Array, ops: number, mem: number, alg: number) => s.crypto_pwhash(len, pw, salt, ops, mem, alg),
      crypto_scalarmult_base: (n: Uint8Array) => s.crypto_scalarmult_base(n),
      aead_encrypt: (m: Uint8Array, ad: Uint8Array | null, n: Uint8Array, k: Uint8Array) => s.crypto_aead_xchacha20poly1305_ietf_encrypt(m, ad, null, n, k),
      aead_decrypt: (c: Uint8Array, ad: Uint8Array | null, n: Uint8Array, k: Uint8Array) => s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, c, ad, n, k),
      crypto_kem_xwing_seed_keypair: (seed: Uint8Array) => {
        if (seed.length !== 32) fail("xwing_seed_keypair");
        const k = s.crypto_kem_xwing_seed_keypair(seed);
        return { publicKey: k.publicKey, privateKey: k.privateKey };
      },
      crypto_kem_xwing_enc: (pk: Uint8Array) => {
        if (pk.length !== 1216) fail("xwing_enc");
        return s.crypto_kem_xwing_enc(pk);
      },
      crypto_kem_xwing_enc_deterministic: (pk: Uint8Array, seed: Uint8Array) => s.crypto_kem_xwing_enc_deterministic(pk, seed),
      crypto_kem_xwing_dec: (ct: Uint8Array, sk: Uint8Array) => {
        if (ct.length !== 1120 || sk.length !== 32) fail("xwing_dec");
        return s.crypto_kem_xwing_dec(ct, sk);
      },
      crypto_sign_seed_keypair: (seed: Uint8Array) => {
        if (seed.length !== 32) fail("sign_seed_keypair");
        const k = s.crypto_sign_seed_keypair(seed);
        return { publicKey: k.publicKey, privateKey: k.privateKey };
      },
      crypto_sign_detached: (m: Uint8Array, sk: Uint8Array) => {
        if (sk.length !== 64) fail("sign_detached");
        return s.crypto_sign_detached(m, sk);
      },
      crypto_sign_verify_detached: (sig: Uint8Array, m: Uint8Array, pk: Uint8Array) => {
        if (sig.length !== 64 || pk.length !== 32) fail("sign_verify_detached");
        return s.crypto_sign_verify_detached(sig, m, pk);
      },
      crypto_pqsign_mldsa44_seed_keypair: (seed: Uint8Array) => {
        if (seed.length !== 32) fail("mldsa44_seed_keypair");
        const k = s.crypto_pqsign_mldsa44_seed_keypair(seed);
        return { publicKey: k.publicKey, privateKey: k.privateKey };
      },
      crypto_pqsign_mldsa44_detached_ctx: (m: Uint8Array, ctx: Uint8Array, sk: Uint8Array) => {
        if (sk.length !== 2560 || ctx.length > 255) fail("mldsa44_detached_ctx");
        return s.crypto_pqsign_mldsa44_detached_ctx(m, ctx, sk);
      },
      crypto_pqsign_mldsa44_verify_detached_ctx: (sig: Uint8Array, m: Uint8Array, ctx: Uint8Array, pk: Uint8Array) => {
        if (sig.length !== 2420 || pk.length !== 1312 || ctx.length > 255) fail("mldsa44_verify_detached_ctx");
        return s.crypto_pqsign_mldsa44_verify_detached_ctx(sig, m, ctx, pk);
      },
    },
  };
});

import type { Sodium } from "@crypto/sodium";
import { pwhash32 } from "@crypto/kdf";
import { kemKeyPair } from "@crypto/sealed";
import { sign, signingKeys, SIGN_LABEL, verify } from "@crypto/sign";
import {
  buildRoster, checkRoster, decodeRoster, decryptShareName, decryptSharedMeta, encodeRoster, encryptShareName, encryptSharedMeta,
  hash32, openGrant, openOwnShareKey, ROLE, RosterError, sealGrant, sharedMetaOf, unwrapShareItemKey, wrapOwnShareKey, wrapShareItemKey,
} from "@crypto/share";
import { linkAccess, linkKeyFrom, linkLookup, linkUrl, openLinkKey, openLinkOwnerCopy, parseLinkFragment, wrapLinkKey, wrapLinkOwnerCopy } from "@crypto/link";
import { decryptContacts, encryptContacts, pinState, verifyIdentity, ContactsRollback } from "@crypto/contacts";
import shim from "./libsodium";
import all from "../../../tools/decrypt/testdata/sharing.json";

const s = shim as unknown as Sodium;
const v = all.share;
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (u: Uint8Array) => shim.to_base64(u, shim.base64_variants.URLSAFE_NO_PADDING);
const unb64 = (t: string) => shim.from_base64(t, shim.base64_variants.URLSAFE_NO_PADDING);
const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
const nonce = (n: number) => seq(n, 24);
const owner = () => shim.from_hex(all.sign.master_key);
const K = () => shim.from_hex(v.share_key);

describe("shared albums on the phone", () => {
  it("grant: byte-exact, opens for the member only, and not for another epoch", () => {
    const m = kemKeyPair(s, shim.from_hex(v.member.master_key));
    const g = sealGrant(s, K(), m.pk, v.share_id, v.member.user_id, v.epoch, { encSeed: shim.from_hex(v.grant.enc_seed), nonce: shim.from_hex(v.grant.nonce) });
    expect(b64(g)).toBe(v.grant.blob);
    expect(hex(openGrant(s, g, m.sk, v.share_id, v.member.user_id, v.epoch))).toBe(v.share_key);
    expect(() => openGrant(s, g, m.sk, v.share_id, v.owner_id, v.epoch)).toThrow();
    expect(() => openGrant(s, g, m.sk, v.share_id, v.member.user_id, v.epoch + 1)).toThrow();
    // what the phone seals with a random encapsulation opens too
    const fresh = sealGrant(s, K(), m.pk, v.share_id, v.member.user_id, 9);
    expect(hex(openGrant(s, fresh, m.sk, v.share_id, v.member.user_id, 9))).toBe(v.share_key);
  });

  it("owner copy, item key wrap, name and shared metadata: byte-exact and open", () => {
    expect(b64(wrapOwnShareKey(s, K(), owner(), v.share_id, v.epoch, nonce(0x04)))).toBe(v.owner_copy);
    expect(hex(openOwnShareKey(s, unb64(v.owner_copy), owner(), v.share_id, v.epoch))).toBe(v.share_key);
    const ik = shim.from_hex(v.item.item_key);
    expect(b64(wrapShareItemKey(s, ik, K(), v.share_id, v.epoch, v.item.id, nonce(0x05)))).toBe(v.item.key_wrap);
    expect(hex(unwrapShareItemKey(s, unb64(v.item.key_wrap), K(), v.share_id, v.epoch, v.item.id))).toBe(v.item.item_key);
    expect(() => unwrapShareItemKey(s, unb64(v.item.key_wrap), K(), v.share_id, v.epoch - 1, v.item.id)).toThrow();
    expect(b64(encryptShareName(s, v.name.name, K(), v.share_id, v.epoch, nonce(0x03)))).toBe(v.name.blob);
    expect(decryptShareName(s, unb64(v.name.blob), K(), v.share_id, v.epoch)).toBe(v.name.name);
    expect(sharedMetaOf(v.meta.input, false)).toEqual(v.meta.shared);
    expect(b64(encryptSharedMeta(s, v.meta.shared, ik, v.share_id, v.item.id, nonce(0x08)))).toBe(v.meta.blob);
    expect(decryptSharedMeta(s, unb64(v.meta.blob), ik, v.share_id, v.item.id)).toEqual(v.meta.shared);
  });

  it("the roster: byte-exact round trip, the web's signature passes the member's check, tampering doesn't", () => {
    const bytes = unb64(v.roster.payload);
    expect(hex(encodeRoster(decodeRoster(bytes)))).toBe(hex(bytes));
    const input = {
      roster: bytes, sig: unb64(v.roster.sig), shareId: v.share_id, ownerId: v.owner_id, kind: "album" as const, epoch: v.epoch,
      nameEnc: unb64(v.name.blob), ownerSigPubkey: unb64(all.sign.sig_pubkey), seenSeq: 5,
      memberFps: new Map([[v.member.user_id, shim.from_hex(v.member.fp)]]),
      self: { userId: v.member.user_id, fp: shim.from_hex(v.member.fp), grant: unb64(v.grant.blob) },
    };
    expect(checkRoster(s, input).role).toBe(ROLE.add);
    const reason = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof RosterError ? e.reason : String(e); } return "passed"; };
    expect(reason(() => checkRoster(s, { ...input, seenSeq: 6 }))).toBe("rollback");
    expect(reason(() => checkRoster(s, { ...input, epoch: v.epoch + 1 }))).toBe("mismatch");
    expect(reason(() => checkRoster(s, { ...input, ownerSigPubkey: unb64(v.member.sig_pubkey) }))).toBe("signature");
    const forged = bytes.slice();
    forged[16 + 16 + 1 + 8 + 4 + 32 + 2 + 80] = ROLE.view;
    expect(reason(() => checkRoster(s, { ...input, roster: forged }))).toBe("signature");
  });

  it("a roster the phone signs passes the check, as the server and the web read it", () => {
    const ownerKeys = signingKeys(s, owner());
    const nameEnc = unb64(v.name.blob);
    const r = buildRoster(s, {
      shareId: v.share_id, ownerId: v.owner_id, kind: "album", seq: 6, epoch: v.epoch, nameEnc,
      members: [{ userId: v.member.user_id, sigPubkey: unb64(v.member.sig_pubkey), grant: unb64(v.grant.blob), role: ROLE.view }], links: [],
    });
    const bytes = encodeRoster(r);
    const sig = sign(s, ownerKeys, SIGN_LABEL.roster, bytes);
    expect(verify(s, unb64(all.sign.sig_pubkey), SIGN_LABEL.roster, bytes, sig)).toBe(true);
    expect(hex(r.nameHash)).toBe(hex(hash32(s, nameEnc)));
    const view = checkRoster(s, {
      roster: bytes, sig, shareId: v.share_id, ownerId: v.owner_id, kind: "album", epoch: v.epoch, nameEnc, ownerSigPubkey: ownerKeys.pk, seenSeq: 5,
      memberFps: new Map(), self: { userId: v.member.user_id, fp: shim.from_hex(v.member.fp), grant: unb64(v.grant.blob) },
    });
    expect(view.role).toBe(ROLE.view);
  });
});

describe("links on the phone", () => {
  for (const [name, n, kNonce] of [["plain", 0x09, 0x06], ["password", 0x0a, 0x07]] as const) {
    it(`${name}: lookup, key, access, wrapped key and owner copy byte-exact`, () => {
      const l = all.link[name];
      const f = shim.from_hex(l.f);
      expect(linkUrl(s, "https://photos.example.org", f)).toBe(l.url);
      expect(hex(parseLinkFragment(s, "#" + l.url.split("#")[1])!)).toBe(l.f);
      expect(hex(linkLookup(s, f))).toBe(l.lookup);
      let kl: Uint8Array;
      if (name === "password") {
        const p = all.link.password;
        // Argon2id through the native crypto_pwhash, as mobile/src/crypto/kdf-async.ts runs it
        const pw = pwhash32(s, p.password.normalize("NFC"), unb64(p.kdf.salt), p.kdf.ops, p.kdf.mem);
        expect(hex(pw)).toBe(p.pw);
        kl = linkKeyFrom(s, f, pw);
      } else {
        kl = linkKeyFrom(s, f);
      }
      expect(hex(kl)).toBe(l.k_l);
      expect(hex(linkAccess(s, kl))).toBe(l.access);
      expect(b64(wrapLinkKey(s, K(), kl, l.link_id, v.epoch, nonce(kNonce)))).toBe(l.wrapped_key);
      expect(hex(openLinkKey(s, unb64(l.wrapped_key), kl, l.link_id, v.epoch))).toBe(v.share_key);
      expect(() => openLinkKey(s, unb64(l.wrapped_key), kl, l.link_id, v.epoch + 1)).toThrow();
      expect(b64(wrapLinkOwnerCopy(s, f, owner(), l.link_id, nonce(n)))).toBe(l.owner_copy);
      expect(hex(openLinkOwnerCopy(s, unb64(l.owner_copy), owner(), l.link_id))).toBe(l.f);
    }, 30_000);
  }
});

describe("contacts on the phone", () => {
  it("the document is byte-exact, opens, and a rollback is refused; the member's identity verifies and is pinned", () => {
    const c = all.contacts;
    expect(b64(encryptContacts(s, c.doc, owner(), c.user_id, nonce(0x0b)))).toBe(c.blob);
    expect(decryptContacts(s, unb64(c.blob), owner(), c.user_id, 7)).toEqual(c.doc);
    expect(() => decryptContacts(s, unb64(c.blob), owner(), c.user_id, 8)).toThrow(ContactsRollback);
    expect(() => decryptContacts(s, unb64(c.blob), owner(), v.member.user_id, 0)).toThrow();
    const m = v.member;
    const id = verifyIdentity(s, { user_id: m.user_id, email: m.email, sig_pubkey: m.sig_pubkey, identity_sig: m.identity_sig, pubkey: m.pubkey, kem_pubkey: m.kem_pubkey });
    expect(id).not.toBeNull();
    expect(pinState(s, c.doc, id!)).toBe("same");
    expect(verifyIdentity(s, { user_id: m.user_id, email: "other@example.org", sig_pubkey: m.sig_pubkey, identity_sig: m.identity_sig, pubkey: m.pubkey, kem_pubkey: m.kem_pubkey })).toBeNull();
  });
});
