import { beforeAll, describe, expect, it, vi } from "vitest";
import sodium from "libsodium-wrappers-sumo";

// Version 3 sealed blobs on the phone (docs/CRYPTO.md section 3): the committed vectors (tools/decrypt/testdata/
// xwing.json, made with libsodium in C) open here; changed bytes, another item or another key don't; and the app's own
// libsodium stand-in (crypto/libsodium.ts, on the native module) seals and opens version 3 the same way, here backed by
// libsodium.js in place of the Kotlin module.
vi.mock("../../modules/cf-native/src/CfNativeModule", async () => {
  const s = (await import("libsodium-wrappers-sumo")).default;
  await s.ready;
  return {
    default: {
      randombytes_buf: (n: number) => s.randombytes_buf(n),
      memcmp: (a: Uint8Array, b: Uint8Array) => a.length === b.length && s.memcmp(a, b),
      pad: (u: Uint8Array, b: number) => s.pad(u, b),
      unpad: (u: Uint8Array, b: number) => s.unpad(u, b),
      crypto_kdf_derive_from_key: (len: number, id: number, ctx: string, key: Uint8Array) => s.crypto_kdf_derive_from_key(len, id, ctx, key),
      aead_encrypt: (m: Uint8Array, ad: Uint8Array | null, n: Uint8Array, k: Uint8Array) => s.crypto_aead_xchacha20poly1305_ietf_encrypt(m, ad, null, n, k),
      aead_decrypt: (c: Uint8Array, ad: Uint8Array | null, n: Uint8Array, k: Uint8Array) => s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, c, ad, n, k),
      crypto_box_seal: (m: Uint8Array, pk: Uint8Array) => s.crypto_box_seal(m, pk),
      crypto_box_seal_open: (c: Uint8Array, pk: Uint8Array, sk: Uint8Array) => s.crypto_box_seal_open(c, pk, sk),
      crypto_scalarmult_base: (n: Uint8Array) => s.crypto_scalarmult_base(n),
      crypto_box_keypair: () => { const k = s.crypto_box_keypair(); return { publicKey: k.publicKey, privateKey: k.privateKey }; },
      // as CfNativeModule.kt: sizes checked, the C function's results as a map
      crypto_kem_xwing_seed_keypair: (seed: Uint8Array) => {
        if (seed.length !== 32) throw new Error("xwing_seed_keypair failed");
        const k = s.crypto_kem_xwing_seed_keypair(seed);
        return { publicKey: k.publicKey, privateKey: k.privateKey };
      },
      crypto_kem_xwing_enc: (pk: Uint8Array) => {
        if (pk.length !== 1216) throw new Error("xwing_enc failed");
        return s.crypto_kem_xwing_enc(pk);
      },
      crypto_kem_xwing_enc_deterministic: (pk: Uint8Array, seed: Uint8Array) => s.crypto_kem_xwing_enc_deterministic(pk, seed),
      crypto_kem_xwing_dec: (ct: Uint8Array, sk: Uint8Array) => {
        if (ct.length !== 1120 || sk.length !== 32) throw new Error("xwing_dec failed");
        return s.crypto_kem_xwing_dec(ct, sk);
      },
    },
  };
});

import type { Sodium } from "@crypto/sodium";
import { kemKeyPair, type KemPair } from "@crypto/sealed";
import { openSealedItemKeyV3, sealItemKeyV3, SEALED_V3_ITEM_KEY_LEN as SEALED_ITEM_KEY_V3_LEN, unwrapAnyItemKey, wrapItemKey, type KeyPair } from "@crypto/item";
import { openIndexEntry, sealIndexEntryV3 } from "@crypto/search";
import { sealIndexEntry, sealItemKey } from "@crypto/v2fixture";
import shim from "./libsodium";
import v from "../../../tools/decrypt/testdata/xwing.json";
import official from "../../../tools/decrypt/testdata/xwing-official.json";
import { backgroundSealTo, kemToPin, pinnableKem, pinnedKem, sealIndexEntryTo, sealItemKeyTo, serverHasKem } from "./sealed3";

// the shared readers (@crypto/item, @crypto/search) under the names the phone's code reads them with
const openItemKeyV3 = (s: Sodium, blob: Uint8Array, sk: Uint8Array, id: string) => openSealedItemKeyV3(s, blob, { pk: new Uint8Array(0), sk }, id);
const openIndexEntryV3 = (s: Sodium, blob: Uint8Array, sk: Uint8Array, id: string) => openIndexEntry(s, blob, () => { throw new Error("no X25519 pair"); }, id, { pk: new Uint8Array(0), sk });
const openAnyItemKey = (s: Sodium, w: Uint8Array, master: Uint8Array, pair: () => KeyPair, kem: () => KemPair, id: string) => unwrapAnyItemKey(s, w, master, pair, id, kem);
const openAnyIndexEntry = (s: Sodium, b: Uint8Array, pair: () => KeyPair, kem: () => KemPair, id: string) => openIndexEntry(s, b, pair, id, kem);

let s: Sodium;
const hex = (h: string) => sodium.from_hex(h);
const unb64 = (t: string) => sodium.from_base64(t, sodium.base64_variants.URLSAFE_NO_PADDING);
const noPair = () => { throw new Error("the X25519 pair isn't needed"); };

beforeAll(async () => {
  await sodium.ready;
  s = sodium as unknown as Sodium;
});

describe("version 3 vectors (xwing.json)", () => {
  it("the X-Wing pair comes from the master key", () => {
    const kp = kemKeyPair(s, hex(v.master_key));
    expect(sodium.to_hex(kp.sk)).toBe(v.kem_sk);
    expect(sodium.memcmp(kp.pk, unb64(v.kem_pubkey))).toBe(true);
  });

  it("opens the item key", () => {
    const kp = kemKeyPair(s, hex(v.master_key));
    const blob = unb64(v.wrapped_item_key);
    expect(blob.length).toBe(SEALED_ITEM_KEY_V3_LEN);
    expect(sodium.to_hex(openItemKeyV3(s, blob, kp.sk, v.item_id))).toBe(v.item_key);
    // through the reader that takes every version
    expect(sodium.to_hex(openAnyItemKey(s, blob, hex(v.master_key), noPair, () => kp, v.item_id))).toBe(v.item_key);
  });

  it("opens the index entry", () => {
    const kp = kemKeyPair(s, hex(v.master_key));
    const e = openAnyIndexEntry(s, unb64(v.index_entry), noPair, () => kp, v.item_id);
    expect(e).toEqual(JSON.parse(v.index_json));
  });
});

describe("tampering", () => {
  const kp = () => kemKeyPair(s, hex(v.master_key));
  const flip = (b: Uint8Array, i: number) => { const c = b.slice(); c[i] ^= 1; return c; };

  it("refuses a changed byte anywhere: KEM ciphertext, nonce, AEAD ciphertext, tag", () => {
    const blob = unb64(v.wrapped_item_key);
    for (const i of [1, 600, 1120, 1121, 1144, 1160, blob.length - 1]) expect(() => openItemKeyV3(s, flip(blob, i), kp().sk, v.item_id)).toThrow();
    const entry = unb64(v.index_entry);
    for (const i of [5, 1130, entry.length - 1]) expect(() => openIndexEntryV3(s, flip(entry, i), kp().sk, v.item_id)).toThrow();
  });

  it("refuses another item, another key, a cut blob and the wrong label", () => {
    const blob = unb64(v.wrapped_item_key);
    const other = v.item_id.replace(/^../, "00");
    expect(() => openItemKeyV3(s, blob, kp().sk, other)).toThrow(/another item/);
    expect(() => openItemKeyV3(s, blob, kemKeyPair(s, new Uint8Array(32).fill(9)).sk, v.item_id)).toThrow();
    expect(() => openItemKeyV3(s, blob.subarray(0, blob.length - 1), kp().sk, v.item_id)).toThrow();
    // an index entry is not an item key, nor the other way round (the AD differs)
    expect(() => openIndexEntryV3(s, blob, kp().sk, v.item_id)).toThrow();
    const entry = unb64(v.index_entry);
    expect(() => openIndexEntryV3(s, entry, kp().sk, other)).toThrow();
  });

  it("a version 3 blob with its first byte set to 2 isn't opened as version 3", () => {
    const blob = unb64(v.wrapped_item_key).slice();
    blob[0] = 2;
    expect(() => openItemKeyV3(s, blob, kp().sk, v.item_id)).toThrow(/bad blob/);
  });
});

describe("sealing", () => {
  const master = new Uint8Array(32).fill(3);
  const id = "0123456789abcdef0123456789abcdef";

  it("seals and opens with version 3 through the app's libsodium stand-in (the native module)", () => {
    const n = shim as unknown as Sodium;
    const kp = kemKeyPair(n, master);
    expect(kp.pk.length).toBe(1216);
    expect(kp.sk.length).toBe(32);
    // the same pair as libsodium.js computes
    expect(sodium.memcmp(kp.pk, kemKeyPair(s, master).pk)).toBe(true);
    const key = n.randombytes_buf(32);
    const w = sealItemKeyV3(n, key, kp.pk, id);
    expect(w[0]).toBe(3);
    expect(w.length).toBe(SEALED_ITEM_KEY_V3_LEN);
    expect(sodium.memcmp(openItemKeyV3(n, w, kp.sk, id), key)).toBe(true);
    expect(sodium.memcmp(openItemKeyV3(s, w, kp.sk, id), key)).toBe(true); // and libsodium.js opens what the app sealed
    const entry = { v: 1 as const, m: "laionb32/f", clip: "AQ", faces: [] };
    const e = sealIndexEntryV3(n, entry, kp.pk, id);
    expect(openIndexEntryV3(s, e, kp.sk, id)).toEqual(entry);
    expect(openIndexEntryV3(n, e, kp.sk, id)).toEqual(entry);
    // the vector's item key opens through the stand-in too
    expect(sodium.to_hex(openItemKeyV3(n, unb64(v.wrapped_item_key), kemKeyPair(n, hex(v.master_key)).sk, v.item_id))).toBe(v.item_key);
  });

  it("the stand-in's X-Wing refuses keys and ciphertexts of the wrong size", () => {
    const n = shim as unknown as Sodium;
    expect(() => n.crypto_kem_xwing_enc(new Uint8Array(32))).toThrow();
    expect(() => n.crypto_kem_xwing_dec(new Uint8Array(1119), new Uint8Array(32))).toThrow();
  });

  it("the official X-Wing vectors (draft-connolly-cfrg-xwing-kem-11) through the stand-in: seed → pk/sk, eseed → ct/ss, ct → ss", () => {
    const n = shim as unknown as Sodium;
    expect(official.length).toBe(3);
    for (const o of official) {
      const kp = n.crypto_kem_xwing_seed_keypair(hex(o.seed));
      expect(sodium.to_hex(kp.publicKey)).toBe(o.pk);
      expect(sodium.to_hex(kp.privateKey)).toBe(o.sk);
      const e = n.crypto_kem_xwing_enc_deterministic(kp.publicKey, hex(o.eseed));
      expect(sodium.to_hex(e.ciphertext)).toBe(o.ct);
      expect(sodium.to_hex(e.sharedSecret)).toBe(o.ss);
      expect(sodium.to_hex(n.crypto_kem_xwing_dec(hex(o.ct), kp.privateKey))).toBe(o.ss);
    }
  });

  it("the stand-in refuses an all-zero X25519 shared secret", () => {
    const n = shim as unknown as Sodium;
    for (const lo of [0, 1]) { // X25519 low-order points
      const ct = hex(official[0].ct);
      ct.fill(0, 1088); ct[1088] = lo;
      expect(() => n.crypto_kem_xwing_dec(ct, hex(official[0].sk))).toThrow();
    }
  });

  it("without the master key: only version 3, to the X-Wing key; what an earlier version sealed with version 2 still opens", () => {
    const x = sodium.crypto_box_keypair();
    const kp = kemKeyPair(s, master);
    const key = sodium.randombytes_buf(32);
    const v3 = sealItemKeyTo(s, key, { kemPk: kp.pk }, id);
    expect(v3[0]).toBe(3);
    // there is no version 2 to choose: without an X-Wing key nothing is sealed
    expect(() => sealItemKeyTo(s, key, { kemPk: null as never }, id)).toThrow();
    const v2 = sealItemKey(s, key, x.publicKey, id); // as an earlier version stored it (test-only writer)
    expect([v2[0], v2.length]).toEqual([2, 97]);
    // both open with what the unlocked app has
    const pair = { pk: x.publicKey, sk: x.privateKey };
    expect(sodium.memcmp(openAnyItemKey(s, v2, master, () => pair, noPair, id), key)).toBe(true);
    expect(sodium.memcmp(openAnyItemKey(s, v3, master, noPair, () => kp, id), key)).toBe(true);
    const entry = { v: 1 as const, m: "laionb32/f", clip: "AQ" };
    expect(sealIndexEntryTo(s, entry, { kemPk: kp.pk }, id)[0]).toBe(3);
    expect(() => sealIndexEntryTo(s, entry, { kemPk: null as never }, id)).toThrow();
    expect(openAnyIndexEntry(s, sealIndexEntry(s, entry, x.publicKey, id), () => pair, noPair, id)).toEqual(entry);
    expect(openAnyIndexEntry(s, sealIndexEntryTo(s, entry, { kemPk: kp.pk }, id), noPair, () => kp, id)).toEqual(entry);
    // a version 1 key still opens under the master key
    expect(sodium.memcmp(openAnyItemKey(s, wrapItemKey(s, key, master, id), master, noPair, noPair, id), key)).toBe(true);
    expect(sodium.memcmp(openAnyItemKey(s, sealItemKey(s, key, x.publicKey, id), master, () => pair, noPair, id), key)).toBe(true);
  });
});

describe("pinning", () => {
  const master = hex(v.master_key);

  it("pins the key computed from the master key, never the server's", () => {
    // the server has the right one: nothing to set
    expect(pinnableKem(s, master, v.kem_pubkey)).toEqual({ kemPubkey: v.kem_pubkey, differs: false });
    // missing (a server or account from before version 3): pinned all the same, and set on the server
    expect(pinnableKem(s, master, "")).toEqual({ kemPubkey: v.kem_pubkey, differs: true });
    expect(pinnableKem(s, master, undefined)).toEqual({ kemPubkey: v.kem_pubkey, differs: true });
    // another key (a server that wants uploads sealed to a key of its own): refused, the own one pinned
    const theirs = sodium.to_base64(kemKeyPair(s, new Uint8Array(32).fill(1)).pk, sodium.base64_variants.URLSAFE_NO_PADDING);
    expect(pinnableKem(s, master, theirs)).toEqual({ kemPubkey: v.kem_pubkey, differs: true });
    expect(pinnableKem(s, master, "not base64!")).toEqual({ kemPubkey: v.kem_pubkey, differs: true });
    expect(pinnableKem(s, master, "AAAA")).toEqual({ kemPubkey: v.kem_pubkey, differs: true });
  });

  it("only for a server that knows version 3: its bundle has kem_pubkey at all, even empty", () => {
    expect(serverHasKem({ user: {}, kem_pubkey: "" })).toBe(true);
    expect(serverHasKem({ user: {}, kem_pubkey: v.kem_pubkey })).toBe(true);
    expect(serverHasKem({ user: {}, pubkey: "x" })).toBe(false); // a server from before version 3
    expect(serverHasKem(null)).toBe(false);
    expect(kemToPin(s, master, { kem_pubkey: "" })).toBe(v.kem_pubkey);
    expect(kemToPin(s, master, {})).toBeUndefined();
  });

  it("the background: version 3 with a pinned key on a server that knows it; otherwise paused with the reason, never version 2", () => {
    expect((backgroundSealTo(s, v.kem_pubkey, { kem_pubkey: "" }) as { kemPk: Uint8Array }).kemPk.length).toBe(1216);
    expect(backgroundSealTo(s, undefined, { kem_pubkey: "" })).toBe("unpinned"); // the next unlock pins it
    expect(backgroundSealTo(s, "AAAA", { kem_pubkey: "" })).toBe("unpinned"); // an unusable pin: not version 2 either
    expect(backgroundSealTo(s, undefined, {})).toBe("server"); // a server from before version 3
    expect(backgroundSealTo(s, v.kem_pubkey, { user: {} })).toBe("server"); // the bundle dropped kem_pubkey
  });

  it("a pinned key is used only when it has the right length", () => {
    expect(pinnedKem(s, v.kem_pubkey)?.length).toBe(1216);
    expect(pinnedKem(s, undefined)).toBeNull();
    expect(pinnedKem(s, "")).toBeNull();
    expect(pinnedKem(s, "AAAA")).toBeNull();
    expect(pinnedKem(s, "%%%")).toBeNull();
  });
});
