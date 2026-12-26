// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// The account's signing key and hybrid signature (docs/SHARING.md section 2.2): round trips, every failure path, and
// the committed vectors (tools/decrypt/testdata/sharing.json, "sign"), which the Go tools and Android check too.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, Sodium, unb64 } from "./sodium";
import { CTX, subkey } from "./kdf";
import { kemKeyPair } from "./sealed";
import {
  ED_SIG_LEN, fingerprint, id16, identityPayload, ML_CONTEXT, SIG_LEN, SIG_PUBKEY_LEN, SIGN_LABEL, safetyCode, sign, signedMessage,
  kemPossessionMac, kemPossessionProof, possessionMac, possessionProof, signingKeys, verify, wipeSigningKeys,
} from "./sign";

const v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/sharing.json", import.meta.url), "utf8")).sign;
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

describe("signing key", () => {
  test("comes from the master key: the same every time, another for another key", () => {
    const m = s.randombytes_buf(32);
    const a = signingKeys(s, m);
    const b = signingKeys(s, m);
    expect(a.pk.length).toBe(SIG_PUBKEY_LEN);
    expect(a.pk[0]).toBe(1);
    expect(hex(a.pk)).toBe(hex(b.pk));
    expect(a.edSk.length).toBe(64);
    expect(a.mlSk.length).toBe(2560);
    expect(hex(signingKeys(s, s.randombytes_buf(32)).pk)).not.toBe(hex(a.pk));
  });

  test("wipe zeroes both secret halves", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    wipeSigningKeys(s, k);
    expect(k.edSk.every((b) => b === 0)).toBe(true);
    expect(k.mlSk.every((b) => b === 0)).toBe(true);
  });
});

describe("hybrid signature", () => {
  const P = new Uint8Array([1, 2, 3, 0, 255]);
  test("round trip", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    const sig = sign(s, k, SIGN_LABEL.roster, P);
    expect(sig.length).toBe(SIG_LEN);
    expect(sig[0]).toBe(1);
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, sig)).toBe(true);
  });

  test("fails for another payload, label, key, or a changed byte anywhere", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    const sig = sign(s, k, SIGN_LABEL.roster, P);
    expect(verify(s, k.pk, SIGN_LABEL.roster, new Uint8Array([1, 2, 3, 0, 254]), sig)).toBe(false);
    expect(verify(s, k.pk, SIGN_LABEL.identity, P, sig)).toBe(false);
    expect(verify(s, signingKeys(s, s.randombytes_buf(32)).pk, SIGN_LABEL.roster, P, sig)).toBe(false);
    for (const at of [0, 1, 40, 64, 65, 66, 1000, SIG_LEN - 1]) {
      const bad = sig.slice();
      bad[at] ^= 1;
      expect(verify(s, k.pk, SIGN_LABEL.roster, P, bad), `sig byte ${at}`).toBe(false);
    }
    for (const at of [0, 1, 32, 33, 500, SIG_PUBKEY_LEN - 1]) {
      const bad = k.pk.slice();
      bad[at] ^= 1;
      expect(verify(s, bad, SIGN_LABEL.roster, P, sig), `key byte ${at}`).toBe(false);
    }
  });

  test("needs both halves: a valid Ed25519 half with a foreign ML-DSA half fails, and the other way round", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    const other = signingKeys(s, s.randombytes_buf(32));
    const mine = sign(s, k, SIGN_LABEL.roster, P);
    const theirs = sign(s, other, SIGN_LABEL.roster, P);
    const edMineMlTheirs = new Uint8Array([1, ...mine.subarray(1, 1 + ED_SIG_LEN), ...theirs.subarray(1 + ED_SIG_LEN)]);
    const edTheirsMlMine = new Uint8Array([1, ...theirs.subarray(1, 1 + ED_SIG_LEN), ...mine.subarray(1 + ED_SIG_LEN)]);
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, edMineMlTheirs)).toBe(false);
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, edTheirsMlMine)).toBe(false);
    // a key made of my Ed25519 half and their ML-DSA half accepts neither signature
    const mixed = new Uint8Array([1, ...k.pk.subarray(1, 33), ...other.pk.subarray(33)]);
    expect(verify(s, mixed, SIGN_LABEL.roster, P, mine)).toBe(false);
    expect(verify(s, mixed, SIGN_LABEL.roster, P, theirs)).toBe(false);
  });

  test("the ML-DSA half is bound to the context \"cipherfilm\"", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    const m = signedMessage(SIGN_LABEL.roster, P);
    const noCtx = s.crypto_pqsign_mldsa44_detached(m, k.mlSk);
    const otherCtx = s.crypto_pqsign_mldsa44_detached_ctx(m, "cipherfilX", k.mlSk);
    const ed = s.crypto_sign_detached(m, k.edSk);
    for (const ml of [noCtx, otherCtx]) expect(verify(s, k.pk, SIGN_LABEL.roster, P, new Uint8Array([1, ...ed, ...ml]))).toBe(false);
    const good = s.crypto_pqsign_mldsa44_detached_ctx(m, ML_CONTEXT, k.mlSk);
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, new Uint8Array([1, ...ed, ...good]))).toBe(true);
  });

  test("wrong lengths and versions are refused without throwing", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    const sig = sign(s, k, SIGN_LABEL.roster, P);
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, sig.subarray(0, SIG_LEN - 1))).toBe(false);
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, new Uint8Array([...sig, 0]))).toBe(false);
    expect(verify(s, k.pk.subarray(0, 100), SIGN_LABEL.roster, P, sig)).toBe(false);
    expect(verify(s, new Uint8Array(0), SIGN_LABEL.roster, P, new Uint8Array(0))).toBe(false);
    const v2 = sig.slice(); v2[0] = 2;
    expect(verify(s, k.pk, SIGN_LABEL.roster, P, v2)).toBe(false);
    expect(verify(s, k.pk, "bad\0label", P, sig)).toBe(false);
  });

  test("the label can't be stretched into the payload", () => {
    expect(() => signedMessage("a\0b", P)).toThrow();
    expect(() => signedMessage("", P)).toThrow();
    expect(() => signedMessage("ü", P)).toThrow();
    expect(hex(signedMessage("ab", new Uint8Array([7])))).toBe("61620007");
  });
});

describe("fingerprint, safety code, identity payload", () => {
  test("the safety code is the same for both sides and 6 groups of 5 digits", () => {
    const a = fingerprint(s, signingKeys(s, s.randombytes_buf(32)).pk);
    const b = fingerprint(s, signingKeys(s, s.randombytes_buf(32)).pk);
    const ab = safetyCode(s, a, b);
    expect(ab).toEqual(safetyCode(s, b, a));
    expect(ab.length).toBe(6);
    ab.forEach((g) => expect(g).toMatch(/^\d{5}$/));
    expect(safetyCode(s, a, a)).not.toEqual(ab);
    expect(() => safetyCode(s, a.subarray(1), b)).toThrow();
  });

  test("the identity payload refuses bad ids, e-mails and key sizes", () => {
    const k = signingKeys(s, s.randombytes_buf(32));
    const pub = new Uint8Array(32);
    const kem = new Uint8Array(1216);
    expect(identityPayload("0123456789abcdef0123456789abcdef", " A@B.c ", k.pk, pub, kem).length).toBe(16 + 2 + 5 + 1345 + 32 + 1216);
    expect(() => identityPayload("0123456789ABCDEF0123456789abcdef", "a@b.c", k.pk, pub, kem)).toThrow();
    expect(() => identityPayload("0123", "a@b.c", k.pk, pub, kem)).toThrow();
    expect(() => identityPayload("0123456789abcdef0123456789abcdef", "  ", k.pk, pub, kem)).toThrow();
    expect(() => identityPayload("0123456789abcdef0123456789abcdef", "a@b.c", k.pk.subarray(1), pub, kem)).toThrow();
    expect(() => identityPayload("0123456789abcdef0123456789abcdef", "a@b.c", k.pk, pub.subarray(1), kem)).toThrow();
    expect(() => identityPayload("0123456789abcdef0123456789abcdef", "a@b.c", k.pk, pub, kem.subarray(1))).toThrow();
    expect(hex(id16("00ff00ff00ff00ff00ff00ff00ff00ff"))).toBe("00ff00ff00ff00ff00ff00ff00ff00ff");
  });
});

describe("vectors (tools/decrypt/testdata/sharing.json)", () => {
  test("the master key gives the committed seeds, keys and fingerprint, byte for byte", () => {
    const master = s.from_hex(v.master_key);
    expect(hex(subkey(s, master, CTX.signEd, 1))).toBe(v.ed_seed);
    expect(hex(subkey(s, master, CTX.signMl, 1))).toBe(v.ml_seed);
    const k = signingKeys(s, master);
    expect(s.to_base64(k.pk, s.base64_variants.URLSAFE_NO_PADDING)).toBe(v.sig_pubkey);
    expect(hex(fingerprint(s, k.pk))).toBe(v.fp);
  });

  test("the identity payload is byte-exact and its signature verifies", () => {
    const master = s.from_hex(v.master_key);
    const k = signingKeys(s, master);
    const kem = kemKeyPair(s, master).pk;
    expect(s.to_base64(kem, s.base64_variants.URLSAFE_NO_PADDING)).toBe(v.identity.kem_pubkey);
    const p = identityPayload(v.identity.user_id, v.identity.email, k.pk, unb64(s, v.identity.pubkey), kem);
    expect(s.to_base64(p, s.base64_variants.URLSAFE_NO_PADDING)).toBe(v.identity.payload);
    const sig = unb64(s, v.identity.sig);
    expect(verify(s, k.pk, SIGN_LABEL.identity, p, sig)).toBe(true);
    // Ed25519 is deterministic: that half is byte-exact; ML-DSA in libsodium is hedged (randomised), so only verified
    expect(hex(sign(s, k, SIGN_LABEL.identity, p).subarray(0, 1 + ED_SIG_LEN))).toBe(hex(sig.subarray(0, 1 + ED_SIG_LEN)));
    expect(verify(s, k.pk, SIGN_LABEL.roster, p, sig)).toBe(false);
  });

  test("the plain message and its signature verify; the safety code is the committed one", () => {
    const k = signingKeys(s, s.from_hex(v.master_key));
    expect(verify(s, k.pk, v.message.label, s.from_hex(v.message.payload), unb64(s, v.message.sig))).toBe(true);
    expect(safetyCode(s, s.from_hex(v.pair.fp_a), s.from_hex(v.pair.fp_b))).toEqual(v.pair.code);
  });
});

describe("the possession proof of a first signing key (section 2.3)", () => {
  // the same vector as server/shares_test.go TestPossessionMAC
  test("matches the server's MAC", () => {
    const secret = new Uint8Array(32).map((_, i) => i);
    expect(s.to_hex(possessionMac(s, secret, "a".repeat(32), new Uint8Array(1345).fill(7)))).toBe("cb408c6cecc416e3b82066f753ca28a6d18d3e41cd7728b04c7137f3658c1eed");
    // the X-Wing key's, under its own label (server/shares_test.go TestPossessionMAC too)
    expect(s.to_hex(kemPossessionMac(s, secret, "a".repeat(32), new Uint8Array(1216).fill(7)))).toBe("6f7d6a4a743f1ce39ffdb73ca5beb986bb7688ac8b7aa7c2bf45a4c9fa61c12e");
  });

  test("the X-Wing key's answer opens the challenge and is for that key only", () => {
    const pair = s.crypto_box_keypair();
    const kp = { pk: pair.publicKey, sk: pair.privateKey };
    const secret = s.randombytes_buf(32);
    const kem = new Uint8Array(1216).fill(5);
    const answer = kemPossessionProof(s, s.crypto_box_seal(secret, kp.pk), kp, "b".repeat(32), kem);
    expect(answer).toEqual(kemPossessionMac(s, secret, "b".repeat(32), kem));
    expect(answer).not.toEqual(possessionMac(s, secret, "b".repeat(32), kem)); // never the signing key's
    expect(() => kemPossessionProof(s, s.crypto_box_seal(new Uint8Array(16), kp.pk), kp, "b".repeat(32), kem)).toThrow(/possession challenge/);
  });

  test("opens only with the account's private key and binds the signing key", () => {
    const pair = s.crypto_box_keypair();
    const kp = { pk: pair.publicKey, sk: pair.privateKey };
    const secret = s.randombytes_buf(32);
    const sp = new Uint8Array(1345).fill(3);
    const answer = possessionProof(s, s.crypto_box_seal(secret, kp.pk), kp, "b".repeat(32), sp);
    expect(answer).toEqual(possessionMac(s, secret, "b".repeat(32), sp));
    expect(answer).not.toEqual(possessionMac(s, secret, "b".repeat(32), new Uint8Array(1345).fill(4)));
    const other = s.crypto_box_keypair();
    expect(() => possessionProof(s, s.crypto_box_seal(secret, other.publicKey), kp, "b".repeat(32), sp)).toThrow();
  });

  test("a challenge whose secret isn't exactly 32 bytes is refused, never answered", () => {
    const pair = s.crypto_box_keypair();
    const kp = { pk: pair.publicKey, sk: pair.privateKey };
    const sp = new Uint8Array(1345).fill(3);
    for (const n of [0, 1, 16, 31, 33, 64]) {
      expect(() => possessionProof(s, s.crypto_box_seal(new Uint8Array(n).fill(9), kp.pk), kp, "b".repeat(32), sp)).toThrow(/possession challenge/);
    }
  });
});
