import type { Sodium } from "./sodium";
import { CTX, subkey } from "./kdf";

// Sealed blobs, version 3 (docs/CRYPTO.md section 3): sealed to the account's X-Wing key (X25519 combined with
// ML-KEM-768), so a blob stays closed while either of the two holds. The key pair is derived from the master key, not
// stored; the server keeps only the public half (kem_pubkey).
//   version(3) || ct(1120) || nonce(24) || XChaCha20-Poly1305(plaintext, ad = label, key = KDF(ss, "SEALEDV3", 1))

export const SEALED_V3 = 3;
export const KEM_PK_LEN = 1216;
const KEM_CT = 1120;
const NONCE = 24;
const TAG = 16;
/** Bytes a version 3 blob adds to its plaintext. */
export const SEALED_V3_OVERHEAD = 1 + KEM_CT + NONCE + TAG;

export const SEALED_LABEL = { item: "sealed/item", index: "sealed/index", prf: "sealed/prf", pair: "sealed/pair" } as const;

export interface KemPair { pk: Uint8Array; sk: Uint8Array }

/** The account's X-Wing key pair, computed from the master key. */
export function kemKeyPair(s: Sodium, masterKey: Uint8Array): KemPair {
  const seed = subkey(s, masterKey, CTX.kemSeed, 1);
  try {
    const kp = s.crypto_kem_xwing_seed_keypair(seed);
    return { pk: kp.publicKey, sk: kp.privateKey };
  } finally {
    s.memzero(seed);
  }
}

/** For the test vectors only: a fixed encapsulation seed and nonce give the exact bytes of a committed blob. */
export interface Fixed { encSeed: Uint8Array; nonce: Uint8Array }

export function sealV3(s: Sodium, plaintext: Uint8Array, kemPk: Uint8Array, label: string, fixed?: Fixed): Uint8Array {
  return sealV3Ad(s, plaintext, kemPk, s.from_string(label), fixed);
}

/** sealV3 with associated data of its own: a label followed by more that the blob is bound to (a pairing's, crypto/
 *  pair.ts). The extra bytes start with a 0 byte after the label, so they never read as another label. */
export function sealV3Ad(s: Sodium, plaintext: Uint8Array, kemPk: Uint8Array, ad: Uint8Array, fixed?: Fixed): Uint8Array {
  if (kemPk.length !== KEM_PK_LEN) throw new Error("bad public key");
  const { ciphertext, sharedSecret } = fixed ? s.crypto_kem_xwing_enc_deterministic(kemPk, fixed.encSeed) : s.crypto_kem_xwing_enc(kemPk);
  const key = subkey(s, sharedSecret, CTX.sealedV3, 1);
  s.memzero(sharedSecret);
  const nonce = fixed ? fixed.nonce : s.randombytes_buf(NONCE);
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, ad, null, nonce, key);
  s.memzero(key);
  if (ciphertext.length !== KEM_CT) throw new Error("unexpected ciphertext length");
  const out = new Uint8Array(1 + KEM_CT + NONCE + ct.length);
  out[0] = SEALED_V3;
  out.set(ciphertext, 1);
  out.set(nonce, 1 + KEM_CT);
  out.set(ct, 1 + KEM_CT + NONCE);
  return out;
}

export function openV3(s: Sodium, blob: Uint8Array, kemSk: Uint8Array, label: string): Uint8Array {
  return openV3Ad(s, blob, kemSk, s.from_string(label));
}

export function openV3Ad(s: Sodium, blob: Uint8Array, kemSk: Uint8Array, ad: Uint8Array): Uint8Array {
  if (blob.length < SEALED_V3_OVERHEAD || blob[0] !== SEALED_V3) throw new Error("bad blob");
  const ss = s.crypto_kem_xwing_dec(blob.subarray(1, 1 + KEM_CT), kemSk);
  const key = subkey(s, ss, CTX.sealedV3, 1);
  s.memzero(ss);
  try {
    return s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, blob.subarray(1 + KEM_CT + NONCE), ad, blob.subarray(1 + KEM_CT, 1 + KEM_CT + NONCE), key);
  } finally {
    s.memzero(key);
  }
}
