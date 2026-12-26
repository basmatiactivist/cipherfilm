import { describe, expect, test } from "vitest";
import { getSodium } from "./sodium";

// The main thread, the Service Worker and the other workers load libsodium's standard build; only the kdf worker
// loads sumo. Both share one type, so the compiler can't tell when code calls something only sumo has.
const SUMO_ONLY = new Set(["crypto_pwhash", "crypto_pwhash_ALG_ARGON2ID13"]); // deriveFromPassword in kdf.ts, run in the kdf worker

const sources = (import.meta as unknown as { glob(p: string[], o: object): Record<string, string> })
  .glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.ts"], { query: "?raw", import: "default", eager: true });

describe("libsodium standard build", () => {
  test("has every function the app calls outside the kdf worker", async () => {
    const s = (await getSodium()) as unknown as Record<string, unknown>;
    const used = new Set<string>();
    for (const src of Object.values(sources)) {
      for (const m of src.matchAll(/\bs\.((?:crypto|randombytes)_\w+|memzero|memcmp|pad|unpad|to_\w+|from_\w+|base64_variants)\b/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(20);
    const missing = [...used].filter((n) => !SUMO_ONLY.has(n) && s[n] === undefined);
    expect(missing).toEqual([]);
  });
});

// libsodium 1.0.23 / libsodium.js 0.9.0: the signing functions (docs/SHARING.md section 11.1), and 64-bit arguments
// that the WebAssembly side now takes as BigInt still accept the plain numbers the shared code and Android's native
// stand-in pass.
describe("libsodium 1.0.23", () => {
  test("is the version in use", async () => {
    const s = await getSodium();
    expect(s.sodium_version_string()).toBe("1.0.23");
  });

  test("has the signing functions with the expected sizes", async () => {
    const s = (await getSodium()) as unknown as Record<string, unknown>;
    for (const n of ["crypto_sign_seed_keypair", "crypto_sign_detached", "crypto_sign_verify_detached", "crypto_pqsign_mldsa44_seed_keypair", "crypto_pqsign_mldsa44_detached_ctx", "crypto_pqsign_mldsa44_verify_detached_ctx"]) {
      expect(typeof s[n], n).toBe("function");
    }
    expect(s.crypto_pqsign_mldsa44_PUBLICKEYBYTES).toBe(1312);
    expect(s.crypto_pqsign_mldsa44_SECRETKEYBYTES).toBe(2560);
    expect(s.crypto_pqsign_mldsa44_BYTES).toBe(2420);
    expect(s.crypto_pqsign_mldsa44_SEEDBYTES).toBe(32);
    expect(s.crypto_pqsign_mldsa44_CONTEXTBYTES_MAX).toBe(255);
  });

  test("crypto_kdf_derive_from_key takes a plain number id, the same as the BigInt", async () => {
    const s = await getSodium();
    const key = new Uint8Array(32).fill(7);
    for (const id of [0, 1, 2, 0x7fffffff]) {
      expect(s.to_hex(s.crypto_kdf_derive_from_key(32, id, "ITEMMETA", key))).toBe(s.to_hex(s.crypto_kdf_derive_from_key(32, BigInt(id), "ITEMMETA", key)));
    }
    // libsodium 1.0.22's known answer (docs/CRYPTO.md: keyed BLAKE2b, id as little-endian salt), so nothing moved
    expect(s.to_hex(s.crypto_kdf_derive_from_key(32, 5, "ITEMMETA", key)).slice(0, 16)).toBe("e4a9c8f091bdd1d0");
  });

  test("crypto_pwhash (sumo, the kdf worker) takes plain numbers for opslimit and memlimit", async () => {
    const { getSumo } = await import("./sodium-sumo");
    const s = await getSumo();
    const out = s.crypto_pwhash(32, "pw", new Uint8Array(16), 2, 8 * 1024 * 1024, s.crypto_pwhash_ALG_ARGON2ID13);
    expect(s.to_hex(out).slice(0, 16)).toBe("f4cfcb8c75925c50");
  });
});
