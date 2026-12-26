import type { Sodium } from "./sodium";
import { CTX, subkey } from "./kdf";
import { normEmail } from "./account";
import { KEM_PK_LEN } from "./sealed";

// The account's signing key and its hybrid signature, Ed25519 + ML-DSA-44 (docs/SHARING.md section 2.2). Both halves
// come from the master key, like the X-Wing pair: derived, never stored, the same on every device. A signature counts
// only when both halves verify against one sig_pubkey, so it holds while either scheme holds.
//   sig_pubkey = 0x01 || edPk(32) || mlPk(1312)
//   M          = label || 0x00 || payload
//   sig        = 0x01 || Ed25519(M)(64) || ML-DSA-44(M, context "cipherfilm")(2420)
// Integers in the payloads are big-endian, as in the segment associated data (docs/CRYPTO.md).

export const SIG_VERSION = 1;
export const ED_PK_LEN = 32;
export const ML_PK_LEN = 1312;
export const ED_SIG_LEN = 64;
export const ML_SIG_LEN = 2420;
export const SIG_PUBKEY_LEN = 1 + ED_PK_LEN + ML_PK_LEN; // 1345
export const SIG_LEN = 1 + ED_SIG_LEN + ML_SIG_LEN; // 2485
export const FP_LEN = 32;
/** ML-DSA's own context string (FIPS 204), on top of the label inside the message. */
export const ML_CONTEXT = "cipherfilm";
export const SIGN_LABEL = { identity: "cipherfilm/identity/v1", roster: "cipherfilm/roster/v1" } as const;
const POSSESSION_LABEL = "cipherfilm/sigkey-possession/v1";
const KEM_POSSESSION_LABEL = "cipherfilm/kem-possession/v1";
const FP_LABEL = "cipherfilm/fp/v1";
const PAIR_LABEL = "cipherfilm/pair/v1";
const X25519_PK_LEN = 32;

export interface SigningKeys {
  /** sig_pubkey, the published half (1345 bytes) */
  pk: Uint8Array;
  /** libsodium's Ed25519 secret key (seed || public key, 64 bytes) */
  edSk: Uint8Array;
  /** ML-DSA-44 secret key (2560 bytes) */
  mlSk: Uint8Array;
}

const utf8 = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** The account's signing key pair, computed from the master key. */
export function signingKeys(s: Sodium, masterKey: Uint8Array): SigningKeys {
  const edSeed = subkey(s, masterKey, CTX.signEd, 1);
  const mlSeed = subkey(s, masterKey, CTX.signMl, 1);
  try {
    const ed = s.crypto_sign_seed_keypair(edSeed);
    const ml = s.crypto_pqsign_mldsa44_seed_keypair(mlSeed);
    if (ed.publicKey.length !== ED_PK_LEN || ml.publicKey.length !== ML_PK_LEN) throw new Error("unexpected signing key size");
    return { pk: concat(Uint8Array.of(SIG_VERSION), ed.publicKey, ml.publicKey), edSk: ed.privateKey, mlSk: ml.privateKey };
  } finally {
    s.memzero(edSeed);
    s.memzero(mlSeed);
  }
}

export function wipeSigningKeys(s: Sodium, k: SigningKeys): void {
  s.memzero(k.edSk);
  s.memzero(k.mlSk);
}

/** The bytes both halves sign: label || 0x00 || payload. A label is printable ASCII without NUL. */
export function signedMessage(label: string, payload: Uint8Array): Uint8Array {
  if (!/^[\x21-\x7e]+$/.test(label)) throw new Error("bad signature label");
  return concat(utf8.encode(label), Uint8Array.of(0), payload);
}

export function sign(s: Sodium, keys: SigningKeys, label: string, payload: Uint8Array): Uint8Array {
  const m = signedMessage(label, payload);
  const ed = s.crypto_sign_detached(m, keys.edSk);
  const ml = s.crypto_pqsign_mldsa44_detached_ctx(m, ML_CONTEXT, keys.mlSk);
  if (ed.length !== ED_SIG_LEN || ml.length !== ML_SIG_LEN) throw new Error("unexpected signature size");
  return concat(Uint8Array.of(SIG_VERSION), ed, ml);
}

/** True only when the format is right and both the Ed25519 and the ML-DSA-44 half verify. Never throws. */
export function verify(s: Sodium, sigPubkey: Uint8Array, label: string, payload: Uint8Array, sig: Uint8Array): boolean {
  if (sigPubkey.length !== SIG_PUBKEY_LEN || sigPubkey[0] !== SIG_VERSION) return false;
  if (sig.length !== SIG_LEN || sig[0] !== SIG_VERSION) return false;
  try {
    const m = signedMessage(label, payload);
    const edPk = sigPubkey.subarray(1, 1 + ED_PK_LEN);
    const mlPk = sigPubkey.subarray(1 + ED_PK_LEN);
    const edSig = sig.subarray(1, 1 + ED_SIG_LEN);
    const mlSig = sig.subarray(1 + ED_SIG_LEN);
    // both are always checked, so the time taken doesn't tell which half failed
    const edOk = s.crypto_sign_verify_detached(edSig, m, edPk);
    const mlOk = s.crypto_pqsign_mldsa44_verify_detached_ctx(mlSig, m, ML_CONTEXT, mlPk);
    return edOk === true && mlOk === true;
  } catch {
    return false;
  }
}

/** The account's fingerprint: H("cipherfilm/fp/v1" || sig_pubkey), 32 bytes. */
export function fingerprint(s: Sodium, sigPubkey: Uint8Array): Uint8Array {
  if (sigPubkey.length !== SIG_PUBKEY_LEN) throw new Error("bad signing key");
  return s.crypto_generichash(FP_LEN, concat(utf8.encode(FP_LABEL), sigPubkey), null);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/**
 * The safety code two people compare (docs/SHARING.md section 2.6): H("cipherfilm/pair/v1" || min(fp) || max(fp));
 * its first 30 bytes as 6 groups of 5 digits, each a big-endian 40-bit number mod 100000. The same for both sides.
 */
export function safetyCode(s: Sodium, fpA: Uint8Array, fpB: Uint8Array): string[] {
  if (fpA.length !== FP_LEN || fpB.length !== FP_LEN) throw new Error("bad fingerprint");
  const [lo, hi] = compareBytes(fpA, fpB) <= 0 ? [fpA, fpB] : [fpB, fpA];
  const h = s.crypto_generichash(32, concat(utf8.encode(PAIR_LABEL), lo, hi), null);
  const groups: string[] = [];
  for (let g = 0; g < 6; g++) {
    let n = 0;
    for (let i = 0; i < 5; i++) n = n * 256 + h[g * 5 + i]; // at most 2**40, exact in a double
    groups.push(String(n % 100000).padStart(5, "0"));
  }
  return groups;
}

/** 16 raw bytes of a server id (32 lowercase hex characters). */
export function id16(id: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("bad id");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(id.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/**
 * What the identity statement signs (docs/SHARING.md section 2.3):
 * id16(user_id) || u16(len(email)) || email (normalised, UTF-8) || sig_pubkey(1345) || pubkey(32) || kem_pubkey(1216)
 */
export function identityPayload(userId: string, email: string, sigPubkey: Uint8Array, pubkey: Uint8Array, kemPubkey: Uint8Array): Uint8Array {
  const e = utf8.encode(normEmail(email));
  if (e.length === 0 || e.length > 0xffff) throw new Error("bad e-mail");
  if (sigPubkey.length !== SIG_PUBKEY_LEN || pubkey.length !== X25519_PK_LEN || kemPubkey.length !== KEM_PK_LEN) throw new Error("bad public key");
  return concat(id16(userId), Uint8Array.of(e.length >> 8, e.length & 0xff), e, sigPubkey, pubkey, kemPubkey);
}

/** The answer to the server's possession challenge (POST /api/me/sig-pubkey/challenge, server/sharekeys.go
 *  possessionMAC): BLAKE2b-256 keyed with the secret, over the label, the user id and the signing key published. */
export function possessionMac(s: Sodium, secret: Uint8Array, userId: string, sigPubkey: Uint8Array): Uint8Array {
  return macFor(s, POSSESSION_LABEL, secret, userId, sigPubkey);
}

/** The same for the X-Wing key being set (POST /api/me/kem-pubkey/challenge, server/handlers_auth.go putKEMPubkey). */
export function kemPossessionMac(s: Sodium, secret: Uint8Array, userId: string, kemPubkey: Uint8Array): Uint8Array {
  return macFor(s, KEM_POSSESSION_LABEL, secret, userId, kemPubkey);
}

function macFor(s: Sodium, label: string, secret: Uint8Array, userId: string, key: Uint8Array): Uint8Array {
  const zero = new Uint8Array(1);
  return s.crypto_generichash(32, concat(utf8.encode(label), zero, utf8.encode(userId), zero, key), secret);
}

/** Opens the challenge (a secret sealed to the account's X25519 key, which only the master key opens) and answers it
 *  for this signing key: a first publication needs it, so a stolen session alone can't publish a key of its own
 *  (docs/SHARING.md section 2.3). Throws when the challenge isn't sealed to this key pair. */
export function possessionProof(s: Sodium, challenge: Uint8Array, pair: { pk: Uint8Array; sk: Uint8Array }, userId: string, sigPubkey: Uint8Array): Uint8Array {
  return answerChallenge(s, challenge, pair, (secret) => possessionMac(s, secret, userId, sigPubkey));
}

/** Opens the X-Wing key's challenge and answers it for this key: setting or replacing the key takes it, so a stolen
 *  session alone can't put in a key of its own that the background backup would seal new photos to. */
export function kemPossessionProof(s: Sodium, challenge: Uint8Array, pair: { pk: Uint8Array; sk: Uint8Array }, userId: string, kemPubkey: Uint8Array): Uint8Array {
  return answerChallenge(s, challenge, pair, (secret) => kemPossessionMac(s, secret, userId, kemPubkey));
}

/** The secret of a possession challenge is exactly 32 bytes (server/sharekeys.go): anything else is refused, never
 *  used as a MAC key (a short one would be guessable, and such a challenge isn't the server's). */
export const POSSESSION_SECRET_LEN = 32;

function answerChallenge(s: Sodium, challenge: Uint8Array, pair: { pk: Uint8Array; sk: Uint8Array }, mac: (secret: Uint8Array) => Uint8Array): Uint8Array {
  const secret = s.crypto_box_seal_open(challenge, pair.pk, pair.sk);
  try {
    if (secret.length !== POSSESSION_SECRET_LEN) throw new Error("bad possession challenge");
    return mac(secret);
  } finally { s.memzero(secret); }
}
