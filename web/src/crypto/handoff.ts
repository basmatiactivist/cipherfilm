import type { Sodium } from "./sodium";
import { KEM_PK_LEN, openV3, sealV3, SEALED_LABEL, SEALED_V3_OVERHEAD, type Fixed, type KemPair } from "./sealed";

// The Android app's passkey hand-off through the browser (docs/CRYPTO.md section 5, "Sign-in passkeys"): the app makes
// a one-time X-Wing key pair for the one request and puts its public half in the /passkey address (`xpk`); the page
// seals the passkey's PRF secret to it with the version 3 sealed format (label "sealed/prf") and returns it as
// `sealed_prf3`. The app opens it with the one-time secret key and forgets that key. X-Wing only: the X25519 form of
// 2.15.0 and older (`pk`, `sealed_prf = crypto_box_seal(secret, pk)`) is gone since 2.17.0; the page tells such an
// app to update (passkeys.ts readHandoff, `tooOld`).

/** The base64url length (no padding) of a one-time X-Wing public key. */
export const HANDOFF_XPK_B64_LEN = Math.ceil((KEM_PK_LEN * 4) / 3);
/** The PRF secret's length, and the sealed one's. */
export const PRF_LEN = 32;
export const SEALED_PRF3_LEN = SEALED_V3_OVERHEAD + PRF_LEN;

/** A one-time X-Wing key pair (from fresh random bytes; the seed is wiped). The caller wipes `sk` when done. */
export function handoffKeyPair(s: Sodium): KemPair {
  const seed = s.randombytes_buf(32);
  try {
    const kp = s.crypto_kem_xwing_seed_keypair(seed);
    return { pk: kp.publicKey, sk: kp.privateKey };
  } finally {
    s.memzero(seed);
  }
}

/** The page: the PRF secret sealed to the app's one-time X-Wing key. */
export function sealPrf(s: Sodium, secret: Uint8Array, xpk: Uint8Array, fixed?: Fixed): Uint8Array {
  if (secret.length !== PRF_LEN) throw new Error("bad secret");
  return sealV3(s, secret, xpk, SEALED_LABEL.prf, fixed);
}

/** The app: the PRF secret opened with the one-time secret key, or null when it doesn't open (or is no secret). */
export function openPrf(s: Sodium, blob: Uint8Array, sk: Uint8Array): Uint8Array | null {
  if (blob.length !== SEALED_PRF3_LEN) return null;
  try {
    const secret = openV3(s, blob, sk, SEALED_LABEL.prf);
    return secret.length === PRF_LEN ? secret : null;
  } catch { return null; }
}

/** The page: what goes back with the answer, sealed to the app's one-time X-Wing key. Never anything else: an app
 *  that sent only an X25519 key (2.15.0 and older) is told to update before a passkey is asked for. */
export function handoffSeal(s: Sodium, secret: Uint8Array, keys: { xpk?: Uint8Array }): Record<string, Uint8Array> {
  if (keys.xpk) return { sealed_prf3: sealPrf(s, secret, keys.xpk) };
  throw new Error("no key");
}
