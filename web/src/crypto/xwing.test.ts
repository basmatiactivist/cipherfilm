// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Version 3 sealed blobs (docs/CRYPTO.md section 3): the committed vectors (tools/decrypt/testdata/xwing.json, made
// with libsodium by xwing-gen.c) must come out of the web's code byte for byte, and open as the spec says.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, Sodium, unb64 } from "./sodium";
import { CTX, subkey } from "./kdf";
import { kemKeyPair, openV3, sealV3, SEALED_LABEL, SEALED_V3 } from "./sealed";
import { openSealedItemKeyV3, sealItemKeyV3, SEALED_V3_ITEM_KEY_LEN, unwrapAnyItemKey, wrapItemKey } from "./item";
import { openIndexEntry, sealIndexEntryV3 } from "./search";
import { sealIndexEntry, sealItemKey } from "./v2fixture";

const v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/xwing.json", import.meta.url), "utf8"));
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
let s: Sodium;
let master: Uint8Array;
beforeAll(async () => {
  s = await getSodium();
  master = s.from_hex(v.master_key);
});
const never = () => { throw new Error("no X25519 pair needed"); };

describe("version 3 vectors", () => {
  test("the X-Wing pair comes from the master key", () => {
    expect(hex(subkey(s, master, CTX.kemSeed, 1))).toBe(v.kem_seed);
    const kp = kemKeyPair(s, master);
    expect(hex(kp.sk)).toBe(v.kem_sk);
    expect(s.to_base64(kp.pk, s.base64_variants.URLSAFE_NO_PADDING)).toBe(v.kem_pubkey);
    expect(kp.pk.length).toBe(1216);
    expect(hex(s.crypto_kem_xwing_dec(s.from_hex(v.kem_ct), kp.sk))).toBe(v.kem_ss);
  });

  test("the item key opens, and only for its own item", () => {
    const blob = unb64(s, v.wrapped_item_key);
    expect(blob.length).toBe(SEALED_V3_ITEM_KEY_LEN);
    expect(SEALED_V3_ITEM_KEY_LEN).toBe(1209);
    expect(blob[0]).toBe(3);
    expect(hex(unwrapAnyItemKey(s, blob, master, never, v.item_id))).toBe(v.item_key);
    let asked = 0;
    const kem = () => { asked++; return kemKeyPair(s, master); };
    expect(hex(unwrapAnyItemKey(s, blob, master, never, v.item_id, kem))).toBe(v.item_key);
    expect(asked).toBe(1);
    expect(() => unwrapAnyItemKey(s, blob, master, never, "f" + v.item_id.slice(1))).toThrow();
    // made again from the same seed and nonce: the same bytes
    const again = sealItemKeyV3(s, s.from_hex(v.item_key), unb64(s, v.kem_pubkey), v.item_id, { encSeed: s.from_hex(v.kem_enc_seed), nonce: s.from_hex(v.item_nonce) });
    expect(hex(again)).toBe(hex(blob));
  });

  test("the index entry opens to its JSON, and only for its own item", () => {
    const blob = unb64(s, v.index_entry);
    expect(blob[0]).toBe(3);
    const kem = kemKeyPair(s, master);
    expect(openIndexEntry(s, blob, never, v.item_id, kem)).toEqual(JSON.parse(v.index_json));
    expect(openIndexEntry(s, blob, never, v.item_id, () => kem)).toEqual(JSON.parse(v.index_json));
    expect(() => openIndexEntry(s, blob, never, "f" + v.item_id.slice(1), kem)).toThrow();
    expect(() => openIndexEntry(s, blob, never, v.item_id)).toThrow(); // no X-Wing pair given
    const pt = new Uint8Array([...s.from_hex(v.item_id), ...s.pad(s.from_string(v.index_json), 512)]);
    const again = sealV3(s, pt, kem.pk, SEALED_LABEL.index, { encSeed: s.from_hex(v.index_enc_seed), nonce: s.from_hex(v.index_nonce) });
    expect(hex(again)).toBe(hex(blob));
  });
});

describe("version 3 sealing", () => {
  test("any changed byte, another label, another key, a cut blob: nothing opens", () => {
    const kem = kemKeyPair(s, master);
    const blob = unb64(s, v.wrapped_item_key);
    for (const at of [1, 600, 1120, 1121, 1144, 1145, blob.length - 1]) {
      const bad = blob.slice(); bad[at] ^= 1;
      expect(() => openSealedItemKeyV3(s, bad, kem, v.item_id), `byte ${at}`).toThrow();
    }
    expect(() => openSealedItemKeyV3(s, blob.subarray(0, blob.length - 1), kem, v.item_id)).toThrow();
    expect(() => openSealedItemKeyV3(s, new Uint8Array([...blob, 0]), kem, v.item_id)).toThrow();
    const two = blob.slice(); two[0] = 2;
    expect(() => openSealedItemKeyV3(s, two, kem, v.item_id)).toThrow();
    // an index entry is no item key, and the other way round
    expect(() => openV3(s, blob, kem.sk, SEALED_LABEL.index)).toThrow();
    expect(() => openV3(s, unb64(s, v.index_entry), kem.sk, SEALED_LABEL.item)).toThrow();
    const otherKem = kemKeyPair(s, s.randombytes_buf(32));
    expect(() => openSealedItemKeyV3(s, blob, otherKem, v.item_id)).toThrow();
    const entry = unb64(s, v.index_entry);
    const badEntry = entry.slice(); badEntry[entry.length - 5] ^= 1;
    expect(() => openIndexEntry(s, badEntry, never, v.item_id, kem)).toThrow();
    expect(() => openIndexEntry(s, entry.subarray(0, entry.length - 1), never, v.item_id, kem)).toThrow();
  });

  test("seal and open round trip; every reader takes versions 1, 2 and 3", () => {
    const m = s.randombytes_buf(32);
    const kem = kemKeyPair(s, m);
    const id = "0123456789abcdef0123456789abcdef";
    const key = s.randombytes_buf(32);
    const a = sealItemKeyV3(s, key, kem.pk, id), b = sealItemKeyV3(s, key, kem.pk, id);
    expect(a.length).toBe(1209);
    expect(a[0]).toBe(SEALED_V3);
    expect(hex(a)).not.toBe(hex(b)); // a fresh encapsulation and nonce each time
    expect(hex(openSealedItemKeyV3(s, a, kem, id))).toBe(hex(key));
    const box = s.crypto_box_keypair();
    const pair = { pk: box.publicKey, sk: box.privateKey };
    expect(hex(unwrapAnyItemKey(s, wrapItemKey(s, key, m, id), m, never, id))).toBe(hex(key));
    expect(hex(unwrapAnyItemKey(s, sealItemKey(s, key, pair.pk, id), m, () => pair, id))).toBe(hex(key));
    expect(hex(unwrapAnyItemKey(s, a, m, never, id))).toBe(hex(key));
    // the pair of another master key doesn't open it
    expect(() => unwrapAnyItemKey(s, a, s.randombytes_buf(32), never, id)).toThrow();

    const entry = { v: 1 as const, m: "test", clip: "AAAA", faces: [{ box: [0.1, 0.2, 0.3, 0.4], score: 0.9, emb: "BBBB" }] };
    const e3 = sealIndexEntryV3(s, entry, kem.pk, id);
    expect((e3.length - 1 - 1120 - 24 - 16 - 16) % 512).toBe(0);
    expect(openIndexEntry(s, e3, never, id, kem)).toEqual(entry);
    let boxAsked = 0, kemAsked = 0;
    const lazyBox = () => { boxAsked++; return pair; }, lazyKem = () => { kemAsked++; return kem; };
    expect(openIndexEntry(s, sealIndexEntry(s, entry, pair.pk, id), lazyBox, id, lazyKem)).toEqual(entry);
    expect([boxAsked, kemAsked]).toEqual([1, 0]);
    expect(openIndexEntry(s, e3, lazyBox, id, lazyKem)).toEqual(entry);
    expect([boxAsked, kemAsked]).toEqual([1, 1]);
    expect(() => sealItemKeyV3(s, key, kem.pk.subarray(1), id)).toThrow();
  });
});

// The official X-Wing vectors (draft-connolly-cfrg-xwing-kem-11; tools/decrypt/testdata/xwing-official.txt says where
// from): the web's libsodium gives the draft's key pair, ciphertext and shared secret, and the sealed format's own
// code path (sealV3 / openV3) runs on top of exactly that.
const official: { seed: string; eseed: string; ss: string; sk: string; pk: string; ct: string }[] =
  JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/xwing-official.json", import.meta.url), "utf8"));

describe("official X-Wing vectors", () => {
  test("three vectors, each: seed → pk/sk, eseed → ct/ss, ct → ss", () => {
    expect(official.length).toBe(3);
    for (const v of official) {
      const kp = s.crypto_kem_xwing_seed_keypair(s.from_hex(v.seed));
      expect(hex(kp.publicKey)).toBe(v.pk);
      expect(hex(kp.privateKey)).toBe(v.sk);
      const e = s.crypto_kem_xwing_enc_deterministic(kp.publicKey, s.from_hex(v.eseed));
      expect(hex(e.ciphertext)).toBe(v.ct);
      expect(hex(e.sharedSecret)).toBe(v.ss);
      expect(hex(s.crypto_kem_xwing_dec(s.from_hex(v.ct), kp.privateKey))).toBe(v.ss);
      // the sealed format seals with that very encapsulation, and opens with that very decapsulation
      const nonce = s.from_hex("33".repeat(24));
      const blob = sealV3(s, s.from_hex("66".repeat(32)), kp.publicKey, SEALED_LABEL.prf, { encSeed: s.from_hex(v.eseed), nonce });
      expect(hex(blob.subarray(1, 1121))).toBe(v.ct);
      expect(hex(openV3(s, blob, kp.privateKey, SEALED_LABEL.prf))).toBe("66".repeat(32));
    }
  });

  test("a ciphertext of the wrong length is refused", () => {
    const v = official[0];
    const ct = s.from_hex(v.ct), sk = s.from_hex(v.sk);
    for (const bad of [new Uint8Array(0), ct.subarray(0, 1088), ct.subarray(0, 1119), new Uint8Array([...ct, 0])]) {
      expect(() => s.crypto_kem_xwing_dec(bad, sk), `${bad.length} bytes`).toThrow();
    }
  });

  test("an all-zero X25519 shared secret is refused", () => {
    const v = official[0];
    for (const lo of [0, 1]) { // X25519 low-order points: the shared secret comes out all zeros
      const ct = s.from_hex(v.ct);
      ct.fill(0, 1088); ct[1088] = lo;
      expect(() => s.crypto_kem_xwing_dec(ct, s.from_hex(v.sk)), `point ${lo}`).toThrow();
      const blob = new Uint8Array(1 + 1120 + 24 + 48);
      blob[0] = SEALED_V3; blob.set(ct, 1);
      expect(() => openV3(s, blob, s.from_hex(v.sk), SEALED_LABEL.prf)).toThrow();
    }
  });
});
