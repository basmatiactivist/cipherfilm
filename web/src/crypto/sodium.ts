import sodium from "libsodium-wrappers";

// libsodium's standard build: everything the app needs but Argon2, which only the kdf worker runs (sodium-sumo.ts).
// Both builds share one API type; sodium.test.ts checks that every function called outside the worker exists here.
// libsodium 1.0.23 (libsodium.js 0.9.0) passes 64-bit arguments to WebAssembly as BigInt, but the wrappers convert
// plain numbers themselves (crypto_kdf_derive_from_key's subkey id, crypto_pwhash's opslimit, the lengths), so the
// shared code, and Android's native stand-in (mobile/src/crypto/libsodium.ts), keep passing numbers; no adapter is
// needed. sodium.test.ts pins this.
export type Sodium = typeof sodium;

/** Resolves once libsodium's WASM is initialised. */
export async function getSodium(): Promise<Sodium> {
  await sodium.ready;
  return sodium;
}

export const b64 = (s: Sodium, u: Uint8Array): string => s.to_base64(u, s.base64_variants.URLSAFE_NO_PADDING);
export const unb64 = (s: Sodium, t: string): Uint8Array => s.from_base64(t, s.base64_variants.URLSAFE_NO_PADDING);
