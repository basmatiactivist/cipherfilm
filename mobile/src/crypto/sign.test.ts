import { beforeAll, describe, expect, it, vi } from "vitest";

// The account's signing key on the phone (docs/SHARING.md section 2.2): the web's sign.ts runs unchanged on the app's
// libsodium stand-in (crypto/libsodium.ts), here backed by libsodium.js in place of the Kotlin module, with the same
// size checks as CfNativeModule.kt. The same seeds give the committed public keys (tools/decrypt/testdata/
// sharing.json), the committed signatures verify, and what the phone signs verifies.
vi.mock("../../modules/cf-native/src/CfNativeModule", async () => {
  const s = (await import("libsodium-wrappers-sumo")).default;
  await s.ready;
  const fail = (what: string) => { throw new Error(`${what} failed`); };
  return {
    default: {
      randombytes_buf: (n: number) => s.randombytes_buf(n),
      memcmp: (a: Uint8Array, b: Uint8Array) => a.length === b.length && s.memcmp(a, b),
      crypto_generichash: (len: number, m: Uint8Array, key: Uint8Array | null) => s.crypto_generichash(len, m, key),
      crypto_kdf_derive_from_key: (len: number, id: number, ctx: string, key: Uint8Array) => s.crypto_kdf_derive_from_key(len, id, ctx, key),
      crypto_kem_xwing_seed_keypair: (seed: Uint8Array) => {
        const k = s.crypto_kem_xwing_seed_keypair(seed);
        return { publicKey: k.publicKey, privateKey: k.privateKey };
      },
      // as CfNativeModule.kt: sizes checked before the buffers are made, the C function's results as a map, the
      // bridge's copy of a seed or secret key wiped
      crypto_sign_seed_keypair: (seed: Uint8Array) => {
        if (seed.length !== 32) fail("sign_seed_keypair");
        const k = s.crypto_sign_seed_keypair(seed);
        seed.fill(0);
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
        seed.fill(0);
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

import sodium from "libsodium-wrappers-sumo";
import type { Sodium } from "@crypto/sodium";
import { fingerprint, identityPayload, ML_CONTEXT, sign, SIG_LEN, SIGN_LABEL, signingKeys, verify } from "@crypto/sign";
import { kemKeyPair } from "@crypto/sealed";
import { checkScan, readVerifyCode, safetyNumber, verifyCode } from "@crypto/verify";
import shim from "./libsodium";
import vectors from "../../../tools/decrypt/testdata/sharing.json";

const v = vectors.sign;
const s = shim as unknown as Sodium;
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
const unb64 = (t: string) => shim.from_base64(t, shim.base64_variants.URLSAFE_NO_PADDING);
let web: Sodium;

beforeAll(async () => {
  await sodium.ready;
  web = sodium as unknown as Sodium;
});

describe("signing key on the phone", () => {
  it("the same seeds give the committed public keys and fingerprint", () => {
    const k = signingKeys(s, shim.from_hex(v.master_key));
    expect(shim.to_base64(k.pk, shim.base64_variants.URLSAFE_NO_PADDING)).toBe(v.sig_pubkey);
    expect(hex(fingerprint(s, k.pk))).toBe(v.fp);
    expect(k.edSk.length).toBe(64);
    expect(k.mlSk.length).toBe(2560);
  });

  it("the committed signatures verify, and fail for another label", () => {
    const pk = unb64(v.sig_pubkey);
    const kem = kemKeyPair(s, shim.from_hex(v.master_key)).pk;
    const p = identityPayload(v.identity.user_id, v.identity.email, pk, unb64(v.identity.pubkey), kem);
    expect(hex(p)).toBe(hex(unb64(v.identity.payload)));
    expect(verify(s, pk, SIGN_LABEL.identity, p, unb64(v.identity.sig))).toBe(true);
    expect(verify(s, pk, v.message.label, shim.from_hex(v.message.payload), unb64(v.message.sig))).toBe(true);
    expect(verify(s, pk, SIGN_LABEL.roster, p, unb64(v.identity.sig))).toBe(false);
  });

  it("the safety number and the QR code are the committed ones (the same as the web's)", () => {
    const a = { userId: v.pair.user_a, fp: shim.from_hex(v.pair.fp_a) };
    const b = { userId: v.pair.user_b, fp: shim.from_hex(v.pair.fp_b) };
    expect(safetyNumber(s, a.fp, b.fp)).toEqual(v.pair.number);
    expect(safetyNumber(s, b.fp, a.fp)).toEqual(v.pair.number);
    expect(verifyCode(s, a, b)).toBe(v.pair.qr);
    expect(verifyCode(s, b, a)).toBe(v.pair.qr);
    expect(readVerifyCode(s, v.pair.qr)?.map((x) => x.userId)).toEqual([v.pair.user_b, v.pair.user_a]);
    expect(checkScan(s, v.pair.qr, a, b)).toBe("match");
    expect(checkScan(s, v.pair.qr, b, a)).toBe("match");
    const other = { ...b, fp: shim.from_hex(v.pair.fp_a) };
    expect(checkScan(s, v.pair.qr, a, other)).toBe("mismatch");
  });

  it("what the phone signs verifies on the web, and the other way round", () => {
    const master = shim.randombytes_buf(32);
    const phone = signingKeys(s, master);
    const webKeys = signingKeys(web, master);
    expect(hex(phone.pk)).toBe(hex(webKeys.pk));
    const P = new Uint8Array([9, 8, 7]);
    const fromPhone = sign(s, phone, SIGN_LABEL.roster, P);
    expect(fromPhone.length).toBe(SIG_LEN);
    expect(verify(web, webKeys.pk, SIGN_LABEL.roster, P, fromPhone)).toBe(true);
    expect(verify(s, phone.pk, SIGN_LABEL.roster, P, sign(web, webKeys, SIGN_LABEL.roster, P))).toBe(true);
    const bad = fromPhone.slice();
    bad[2000] ^= 1;
    expect(verify(s, phone.pk, SIGN_LABEL.roster, P, bad)).toBe(false);
  });

  it("the stand-in passes the context as bytes, so it matches libsodium.js's string context", () => {
    const k = signingKeys(s, shim.randombytes_buf(32));
    const m = new Uint8Array([1, 2, 3]);
    const sig = shim.crypto_pqsign_mldsa44_detached_ctx(m, ML_CONTEXT, k.mlSk);
    expect(web.crypto_pqsign_mldsa44_verify_detached_ctx(sig, m, ML_CONTEXT, k.pk.subarray(33))).toBe(true);
    expect(shim.crypto_pqsign_mldsa44_verify_detached_ctx(sig, m, "other", k.pk.subarray(33))).toBe(false);
  });

  it("wrong sizes are refused by the native side; verify turns that into false", () => {
    const k = signingKeys(s, shim.randombytes_buf(32));
    expect(() => shim.crypto_sign_seed_keypair(new Uint8Array(31))).toThrow();
    expect(() => shim.crypto_pqsign_mldsa44_seed_keypair(new Uint8Array(33))).toThrow();
    expect(() => shim.crypto_sign_detached(new Uint8Array(1), k.edSk.subarray(1))).toThrow();
    expect(() => shim.crypto_pqsign_mldsa44_detached_ctx(new Uint8Array(1), new Uint8Array(256), k.mlSk)).toThrow();
    expect(() => shim.crypto_sign_verify_detached(new Uint8Array(63), new Uint8Array(1), k.pk.subarray(1, 33))).toThrow();
    const sig = sign(s, k, SIGN_LABEL.roster, new Uint8Array(0));
    expect(verify(s, k.pk, SIGN_LABEL.roster, new Uint8Array(0), sig)).toBe(true);
    expect(verify(s, k.pk, SIGN_LABEL.roster, new Uint8Array(0), sig.subarray(1))).toBe(false);
  });
});
