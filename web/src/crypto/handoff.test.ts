// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// The passkey hand-off's one-time key (crypto/handoff.ts, docs/CRYPTO.md section 5): the PRF secret sealed to an X-Wing
// key with the version 3 format and the label "sealed/prf". tools/decrypt/testdata/handoff.json is checked here and by
// the Android app's tests (mobile/src/passkeys.test.ts); it is written once by this file with
// WRITE_HANDOFF_VECTORS=/path/handoff.json, from the X-Wing key pair of xwing.json (made with libsodium in C).
import { readFileSync, writeFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, Sodium, b64, unb64 } from "./sodium";
import { kemKeyPair, openV3, SEALED_LABEL } from "./sealed";
import { handoffKeyPair, handoffSeal, HANDOFF_XPK_B64_LEN, openPrf, sealPrf, SEALED_PRF3_LEN } from "./handoff";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const xw = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/xwing.json", import.meta.url), "utf8"));
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

describe("the hand-off's one-time X-Wing key", () => {
  test("a fresh pair each time, of the size the page expects", () => {
    const a = handoffKeyPair(s), b = handoffKeyPair(s);
    expect(a.pk.length).toBe(1216);
    expect(b64(s, a.pk).length).toBe(HANDOFF_XPK_B64_LEN);
    expect(HANDOFF_XPK_B64_LEN).toBe(1622);
    expect(s.memcmp(a.pk, b.pk)).toBe(false);
  });

  test("round trip, and only with its own key and label", () => {
    const kp = handoffKeyPair(s);
    const secret = s.randombytes_buf(32);
    const blob = sealPrf(s, secret, kp.pk);
    expect(blob.length).toBe(SEALED_PRF3_LEN);
    expect(blob[0]).toBe(3);
    expect(hex(openPrf(s, blob, kp.sk)!)).toBe(hex(secret));
    expect(openPrf(s, blob, handoffKeyPair(s).sk)).toBeNull();
    // not an item key or an index entry: another label doesn't open it
    expect(() => openV3(s, blob, kp.sk, SEALED_LABEL.item)).toThrow();
    const bad = blob.slice(); bad[bad.length - 1] ^= 1;
    expect(openPrf(s, bad, kp.sk)).toBeNull();
    expect(openPrf(s, blob.subarray(0, blob.length - 1), kp.sk)).toBeNull();
    expect(() => sealPrf(s, s.randombytes_buf(16), kp.pk)).toThrow();
  });

  test("the page seals with X-Wing whenever the app sent that key, with X25519 only for an app from before", () => {
    const secret = s.randombytes_buf(32);
    const x = handoffKeyPair(s), c = s.crypto_box_keypair();
    const both = handoffSeal(s, secret, { pk: c.publicKey, xpk: x.pk });
    expect(Object.keys(both)).toEqual(["sealed_prf3"]);
    expect(hex(openPrf(s, both.sealed_prf3, x.sk)!)).toBe(hex(secret));
    const old = handoffSeal(s, secret, { pk: c.publicKey });
    expect(Object.keys(old)).toEqual(["sealed_prf"]);
    expect(hex(s.crypto_box_seal_open(old.sealed_prf, c.publicKey, c.privateKey))).toBe(hex(secret));
    expect(() => handoffSeal(s, secret, {})).toThrow();
  });

  test.skipIf(!process.env.WRITE_HANDOFF_VECTORS)("write vectors", () => {
    const kp = kemKeyPair(s, s.from_hex(xw.master_key));
    const secret = s.randombytes_buf(32);
    const enc_seed = s.randombytes_buf(64), nonce = s.randombytes_buf(24);
    writeFileSync(process.env.WRITE_HANDOFF_VECTORS!, JSON.stringify({
      comment: "Passkey hand-off (docs/CRYPTO.md section 5): the PRF secret sealed to a one-time X-Wing key (version 3 format, label sealed/prf). The key pair is xwing.json's.",
      kem_sk: xw.kem_sk, kem_pubkey: xw.kem_pubkey, prf: hex(secret), enc_seed: hex(enc_seed), nonce: hex(nonce),
      sealed_prf3: b64(s, sealPrf(s, secret, kp.pk, { encSeed: enc_seed, nonce })),
    }, null, 1) + "\n");
  });

  test("the committed vectors", () => {
    const v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/handoff.json", import.meta.url), "utf8"));
    const pk = unb64(s, v.kem_pubkey);
    expect(b64(s, sealPrf(s, s.from_hex(v.prf), pk, { encSeed: s.from_hex(v.enc_seed), nonce: s.from_hex(v.nonce) }))).toBe(v.sealed_prf3);
    expect(hex(openPrf(s, unb64(s, v.sealed_prf3), s.from_hex(v.kem_sk))!)).toBe(v.prf);
  });
});
