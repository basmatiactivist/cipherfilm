import type { Sodium } from "./sodium";
import { b64, unb64 } from "./sodium";
import { CTX, DEFAULT_KDF, isKdfMemoryError, KdfParams, newKdfParams, subkey } from "./kdf";
import { deriveAsync } from "./kdf-async";
import { LABEL, open, seal } from "./wrap";
import { keyToWords, wordsToKey } from "./recovery";
import { kemKeyPair } from "./sealed";

/** Wire format shared with the server. The server never sees anything that can decrypt. */
export interface KeyBundle {
  kdf: KdfParams;
  auth: string;
  wrapped_master_pw: string;
  wrapped_master_recovery: string;
  wrapped_privkey: string;
  pubkey: string;
  recovery_verifier: string;
  /** The account's X-Wing public key, computed from the master key (crypto/sealed.ts): a new account has it from the
   *  start, so the phone's background backup seals to it (version 3) at once. */
  kem_pubkey?: string;
}

export interface NewAccount {
  bundle: KeyBundle;
  masterKey: Uint8Array;
  recoveryWords: string[];
}

/** Owner binding for wrapped keys: the normalised e-mail (immutable in v1). */
export const normEmail = (e: string): string => e.trim().toLowerCase();

function recoveryParts(s: Sodium, recoveryKey: Uint8Array) {
  return { recAuth: subkey(s, recoveryKey, CTX.recAuth, 1), recWrap: subkey(s, recoveryKey, CTX.recWrap, 2) };
}

/** Create all key material for a brand-new account (setup / invite acceptance). */
export async function createAccount(s: Sodium, email: string, password: string, kdf: KdfParams = newKdfParams(s)): Promise<NewAccount> {
  const owner = normEmail(email);
  const { authKey, kek } = await deriveAsync(password, kdf);
  const masterKey = s.randombytes_buf(32);
  const recoveryKey = s.randombytes_buf(32);
  const { recAuth, recWrap } = recoveryParts(s, recoveryKey);
  const kp = s.crypto_box_keypair();
  const kem = kemKeyPair(s, masterKey);
  const bundle: KeyBundle = {
    kdf,
    auth: b64(s, authKey),
    wrapped_master_pw: b64(s, seal(s, masterKey, kek, LABEL.masterPw, owner)),
    wrapped_master_recovery: b64(s, seal(s, masterKey, recWrap, LABEL.masterRecovery, owner)),
    wrapped_privkey: b64(s, seal(s, kp.privateKey, masterKey, LABEL.privkey, owner)),
    pubkey: b64(s, kp.publicKey),
    recovery_verifier: b64(s, recAuth),
    kem_pubkey: b64(s, kem.pk),
  };
  const recoveryWords = await keyToWords(recoveryKey);
  for (const k of [authKey, kek, recoveryKey, recWrap, kp.privateKey, kem.sk]) s.memzero(k);
  return { bundle, masterKey, recoveryWords };
}

/** Login: derive keys from the password; returns the login proof and (after server reply) the master key. */
export async function loginProof(s: Sodium, password: string, kdf: KdfParams) {
  const { authKey, kek } = await deriveAsync(password, kdf);
  return { auth: b64(s, authKey), kek };
}

export function unlockMasterKey(s: Sodium, email: string, kek: Uint8Array, wrappedMasterPw: string): Uint8Array {
  return open(s, unb64(s, wrappedMasterPw), kek, LABEL.masterPw, normEmail(email));
}

/** Re-wrap the master key under a new password. Data is not re-encrypted. */
export async function rewrapForPassword(s: Sodium, email: string, masterKey: Uint8Array, newPassword: string, kdf: KdfParams = newKdfParams(s)) {
  const { authKey, kek } = await deriveAsync(newPassword, kdf);
  const out = {
    new_kdf: kdf,
    new_auth: b64(s, authKey),
    new_wrapped_master_pw: b64(s, seal(s, masterKey, kek, LABEL.masterPw, normEmail(email))),
  };
  s.memzero(authKey);
  s.memzero(kek);
  return out;
}

// ---- raising the password hash's settings at sign-in (server/kdfupgrade.go, docs/CRYPTO.md section 1) ----

/** The settings an account below the default is raised to: the default where it is weaker, its own where it is
 *  stronger, with a new salt. null when the account isn't below the default (nothing to raise). */
export function raisedKdf(s: Sodium, k: KdfParams): KdfParams | null {
  if (k.ops >= DEFAULT_KDF.ops && k.mem >= DEFAULT_KDF.mem) return null;
  return newKdfParams(s, Math.max(k.ops, DEFAULT_KDF.ops), Math.max(k.mem, DEFAULT_KDF.mem));
}

/** A raise to send with a sign-in: the stronger settings and the proof made with them from the same password (body),
 *  and the key that wraps the master key under them (kek, zeroed by the caller). */
export interface Raise { body: { new_kdf: KdfParams; new_auth: string }; kek: Uint8Array }

/** The sign-in's proof and, for an account below the default, its raise (derived side by side where it can). The
 *  raise never fails a sign-in: a device that can't run the stronger settings (out of memory) or both at once signs
 *  in without it, with the account's own settings alone, and tries again the next time. */
export async function loginProofs(s: Sodium, password: string, kdf: KdfParams): Promise<{ auth: string; kek: Uint8Array; raise: Raise | null }> {
  const up = raisedKdf(s, kdf);
  const [first, second] = await Promise.allSettled([deriveAsync(password, kdf), up ? deriveAsync(password, up) : Promise.resolve(null)]);
  let cur: { authKey: Uint8Array; kek: Uint8Array };
  let next: { authKey: Uint8Array; kek: Uint8Array } | null = null;
  if (first.status === "fulfilled") {
    cur = first.value;
    if (second.status === "fulfilled") next = second.value;
  } else {
    if (second.status === "fulfilled" && second.value) { s.memzero(second.value.authKey); s.memzero(second.value.kek); }
    // perhaps short of memory for both at once: the account's own settings alone, without the raise
    if (!up || !isKdfMemoryError(first.reason)) throw first.reason;
    cur = await deriveAsync(password, kdf);
  }
  const auth = b64(s, cur.authKey);
  s.memzero(cur.authKey);
  if (!next || !up) return { auth, kek: cur.kek, raise: null };
  const raise = { body: { new_kdf: up, new_auth: b64(s, next.authKey) }, kek: next.kek };
  s.memzero(next.authKey);
  return { auth, kek: cur.kek, raise };
}

/** The master key wrapped under the raised settings' key, checked by opening it again before it is sent. */
export function wrapForRaise(s: Sodium, email: string, masterKey: Uint8Array, kek: Uint8Array): string {
  const owner = normEmail(email);
  const blob = seal(s, masterKey, kek, LABEL.masterPw, owner);
  const back = open(s, blob, kek, LABEL.masterPw, owner);
  const same = back.length === masterKey.length && s.memcmp(back, masterKey);
  s.memzero(back);
  if (!same) throw new Error("the new wrap didn't check out");
  return b64(s, blob);
}

/** Step 1 of recovery: the proof sent to the server. */
export async function recoveryProof(s: Sodium, words: string) {
  const recoveryKey = await wordsToKey(words);
  const { recAuth, recWrap } = recoveryParts(s, recoveryKey);
  const proof = b64(s, recAuth);
  s.memzero(recAuth);
  s.memzero(recoveryKey);
  return { recovery_auth: proof, recWrap }; // the caller zeroes recWrap once it opened the master key
}

export function unlockWithRecovery(s: Sodium, email: string, recWrap: Uint8Array, wrappedMasterRecovery: string): Uint8Array {
  return open(s, unb64(s, wrappedMasterRecovery), recWrap, LABEL.masterRecovery, normEmail(email));
}

/** Recovery step 2: new password and a rotated recovery key (shown to the user once again). */
export async function finishRecovery(s: Sodium, email: string, masterKey: Uint8Array, newPassword: string, kdf: KdfParams = newKdfParams(s)) {
  const owner = normEmail(email);
  const newRecoveryKey = s.randombytes_buf(32);
  const { recAuth, recWrap } = recoveryParts(s, newRecoveryKey);
  try {
    const body = {
      ...(await rewrapForPassword(s, email, masterKey, newPassword, kdf)),
      new_wrapped_master_recovery: b64(s, seal(s, masterKey, recWrap, LABEL.masterRecovery, owner)),
      new_recovery_verifier: b64(s, recAuth),
    };
    return { body, recoveryWords: await keyToWords(newRecoveryKey) };
  } finally {
    for (const k of [newRecoveryKey, recAuth, recWrap]) s.memzero(k);
  }
}

/** A fresh recovery key for an existing account: new wrap of the master key plus a new verifier. The old key stops working. */
export async function newRecoveryKit(s: Sodium, email: string, masterKey: Uint8Array) {
  const recoveryKey = s.randombytes_buf(32);
  const { recAuth, recWrap } = recoveryParts(s, recoveryKey);
  const kit = {
    wrapped_master_recovery: b64(s, seal(s, masterKey, recWrap, LABEL.masterRecovery, normEmail(email))),
    recovery_verifier: b64(s, recAuth),
    words: await keyToWords(recoveryKey),
  };
  for (const k of [recoveryKey, recAuth, recWrap]) s.memzero(k);
  return kit;
}

// ---- passkey unlock (server/passkeyunlock.go, docs/CRYPTO.md §1) ----

/** The PRF salt every passkey is asked to evaluate (version 1): SHA-256("cipherfilm prf unlock v1"), as the server's. */
export function prfSalt(s: Sodium): Uint8Array {
  return s.from_hex("d757ad769808103354e16da42935cfb32d6d33fc8ffc579765a0a027087ddc19");
}

/** The owner a passkey's copy of the master key is bound to: the e-mail and the credential id (base64url). */
const prfOwner = (email: string, credId: string) => normEmail(email) + "\0" + credId;

/** The wrapping key from a passkey's PRF output (32 bytes). The caller zeroes both. */
export function prfWrapKey(s: Sodium, prf: Uint8Array): Uint8Array {
  if (prf.length !== 32) throw new Error("this passkey gave no usable secret");
  return subkey(s, prf, CTX.prfWrap, 1);
}

/** The master key wrapped for one passkey (wrapped_master_prf), checked by opening it again before it is sent. */
export function wrapForPasskey(s: Sodium, email: string, credId: string, masterKey: Uint8Array, prf: Uint8Array): string {
  const key = prfWrapKey(s, prf);
  try {
    const blob = seal(s, masterKey, key, LABEL.masterPrf, prfOwner(email, credId));
    const back = open(s, blob, key, LABEL.masterPrf, prfOwner(email, credId));
    let diff = back.length ^ masterKey.length;
    for (let i = 0; i < Math.min(back.length, masterKey.length); i++) diff |= back[i] ^ masterKey[i];
    if (diff !== 0) throw new Error("the passkey copy didn't check out");
    s.memzero(back);
    return b64(s, blob);
  } finally {
    s.memzero(key);
  }
}

/** Opens a passkey's copy of the master key with that passkey's PRF output. */
export function unlockWithPasskey(s: Sodium, email: string, credId: string, prf: Uint8Array, wrapped: string): Uint8Array {
  const key = prfWrapKey(s, prf);
  try {
    return open(s, unb64(s, wrapped), key, LABEL.masterPrf, prfOwner(email, credId));
  } finally {
    s.memzero(key);
  }
}
