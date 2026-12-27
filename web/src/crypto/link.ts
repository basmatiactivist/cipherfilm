import type { Sodium } from "./sodium";
import { b64, unb64 } from "./sodium";
import { CTX, DEFAULT_KDF, kdfInRange, subkey } from "./kdf";
import { pwhashAsync } from "./kdf-async";
import { open, seal } from "./wrap";
import { id16 } from "./sign";
import { MAX_EPOCH } from "./share";

// Share links (docs/SHARING.md section 4.2). The link secret f is only in the URL's fragment; the server stores
// SHA-256 of the lookup and access values and hands out the share key only, wrapped under K_L.
//   lookup     = KDF(f, "LINKLOOK", 1)
//   base       = KDF(f, "LINKKEY1", 1)
//   K_L        = base                                          without a password
//   K_L        = BLAKE2b-256("cipherfilm link password v1" || pw, key = base),
//                pw = Argon2id(32, NFC(password), salt(16), ops, mem)   with one
//   access     = KDF(K_L, "LINKAUTH", 1)
//   wrapped    = wrap(K_S, K_L, "wrap/link/key", link_id ":" epoch)
//   owner copy = wrap(f || K_L, master, "wrap/link/own", link_id)   105 B with a password; without: f alone, 73 B
// Shared by the web app and Android (@crypto/link).

export const LINK_SECRET_LEN = 32;
export const LINK_LABEL = { key: "wrap/link/key", own: "wrap/link/own" } as const;
const PW_LABEL = "cipherfilm link password v1";
/** Argon2id for a new link's password: the sign-in defaults (kdf.ts DEFAULT_KDF; 3, 64 MiB before 2.18). A link keeps
 *  the settings it was made with (they come with it, POST /api/link/params). */
export const LINK_KDF = DEFAULT_KDF;
const SALT_LEN = 16;

/** The kdf a link with a password carries (POST /api/link/params): salt base64url, mem in bytes. */
export interface LinkKdf { salt: string; ops: number; mem: number }

export function newLinkSecret(s: Sodium): Uint8Array {
  return s.randombytes_buf(LINK_SECRET_LEN);
}

export function newLinkKdf(s: Sodium, ops: number = LINK_KDF.ops, mem: number = LINK_KDF.mem): LinkKdf {
  return { salt: b64(s, s.randombytes_buf(SALT_LEN)), ops, mem };
}

function checkSecret(f: Uint8Array): void {
  if (f.length !== LINK_SECRET_LEN) throw new Error("bad link secret");
}

/** What the page sends to find the link; the server keeps only its SHA-256. */
export function linkLookup(s: Sodium, f: Uint8Array): Uint8Array {
  checkSecret(f);
  return subkey(s, f, CTX.linkLookup, 1);
}

/** K_L once the password's Argon2id output is known (or without a password: pw undefined). */
export function linkKeyFrom(s: Sodium, f: Uint8Array, pw?: Uint8Array): Uint8Array {
  checkSecret(f);
  const base = subkey(s, f, CTX.linkKey, 1);
  if (!pw) return base;
  if (pw.length !== 32) throw new Error("bad password hash");
  const m = new Uint8Array(PW_LABEL.length + pw.length);
  m.set(s.from_string(PW_LABEL));
  m.set(pw, PW_LABEL.length);
  try {
    return s.crypto_generichash(32, m, base);
  } finally {
    s.memzero(m);
    s.memzero(base);
  }
}

export function checkLinkKdf(kdf: LinkKdf): boolean {
  try {
    return kdfInRange(kdf.ops, kdf.mem) && typeof kdf.salt === "string" && /^[A-Za-z0-9_-]{22}$/.test(kdf.salt);
  } catch {
    return false;
  }
}

/** The link key K_L. A link with a password (kdf set) needs it; Argon2id runs off the main thread (kdf-async.ts). */
export async function linkKey(s: Sodium, f: Uint8Array, password?: string, kdf?: LinkKdf | null): Promise<Uint8Array> {
  checkSecret(f);
  if (!kdf) {
    if (password) throw new Error("this link has no password");
    return linkKeyFrom(s, f);
  }
  if (!password) throw new Error("this link needs its password");
  if (!checkLinkKdf(kdf)) throw new Error("unsupported kdf params");
  const pw = await pwhashAsync(password.normalize("NFC"), unb64(s, kdf.salt), kdf.ops, kdf.mem);
  try {
    return linkKeyFrom(s, f, pw);
  } finally {
    s.memzero(pw);
  }
}

/** The proof that opens the link (both f and, if set, the password); the server keeps only its SHA-256. */
export function linkAccess(s: Sodium, linkKey: Uint8Array): Uint8Array {
  if (linkKey.length !== 32) throw new Error("bad link key");
  return subkey(s, linkKey, CTX.linkAuth, 1);
}

function keyAd(linkId: string, epoch: number): string {
  id16(linkId);
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_EPOCH) throw new Error("bad epoch");
  return `${linkId}:${epoch}`;
}

/** The share key as the link's holders get it. */
export function wrapLinkKey(s: Sodium, shareKey: Uint8Array, linkKey: Uint8Array, linkId: string, epoch: number, nonce?: Uint8Array): Uint8Array {
  if (shareKey.length !== 32 || linkKey.length !== 32) throw new Error("bad key");
  return seal(s, shareKey, linkKey, LINK_LABEL.key, keyAd(linkId, epoch), nonce);
}

export function openLinkKey(s: Sodium, blob: Uint8Array, linkKey: Uint8Array, linkId: string, epoch: number): Uint8Array {
  const k = open(s, blob, linkKey, LINK_LABEL.key, keyAd(linkId, epoch));
  if (k.length !== 32) throw new Error("bad share key");
  return k;
}

/** The owner's copy of a password link: 1 + 24 + 64 + 16 bytes, f || K_L under the master key (without a password:
 *  73 bytes, f alone). The same layout as mobile/src/linkOwnerCopy.ts. */
export const LINK_OWNER_COPY_LEN = 105;

/**
 * The owner's copy of a link, under the master key, so the owner's devices can copy the link again (f) and re-wrap the
 * share key for it at a new epoch (K_L). With linkKey: f || K_L, the form every link is made with: a link with a
 * password needs K_L, which only f and the password make, and no device keeps the password. Without: f alone (73
 * bytes), what a link without a password gets (its K_L comes from f), and what older password links have. The
 * password itself is never stored.
 */
export function wrapLinkOwnerCopy(s: Sodium, f: Uint8Array, masterKey: Uint8Array, linkId: string, nonce?: Uint8Array, linkKey?: Uint8Array): Uint8Array {
  checkSecret(f);
  id16(linkId);
  if (!linkKey) return seal(s, f, masterKey, LINK_LABEL.own, linkId, nonce);
  if (linkKey.length !== 32) throw new Error("bad link key");
  const pt = new Uint8Array(64);
  pt.set(f);
  pt.set(linkKey, 32);
  try {
    return seal(s, pt, masterKey, LINK_LABEL.own, linkId, nonce);
  } finally {
    s.memzero(pt);
  }
}

/** f and K_L from the owner's copy. The 73-byte form has no K_L: it is made from f, which is right for a link without
 *  a password; for an older password link in that form it throws (the link is revoked at the next rotation). */
export function openLinkOwnerKeys(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, linkId: string, hasPassword: boolean): { f: Uint8Array; linkKey: Uint8Array } {
  id16(linkId);
  const pt = open(s, blob, masterKey, LINK_LABEL.own, linkId);
  try {
    if (pt.length === 64) return { f: pt.slice(0, 32), linkKey: pt.slice(32) };
    checkSecret(pt);
    if (hasPassword) throw new Error("this link's owner copy has no link key");
    return { f: pt.slice(), linkKey: linkKeyFrom(s, pt) };
  } finally {
    s.memzero(pt);
  }
}

/** f alone from the owner's copy (either form). */
export function openLinkOwnerCopy(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, linkId: string): Uint8Array {
  id16(linkId);
  const pt = open(s, blob, masterKey, LINK_LABEL.own, linkId);
  try {
    if (pt.length !== 32 && pt.length !== 64) throw new Error("bad link secret");
    return pt.slice(0, 32);
  } finally {
    s.memzero(pt);
  }
}

/** https://<server>/s#<base64url(f)>: 43 characters after the '#'. origin without a trailing slash. */
export function linkUrl(s: Sodium, origin: string, f: Uint8Array): string {
  checkSecret(f);
  if (!/^https?:\/\/[^/?#]+$/.test(origin)) throw new Error("bad origin");
  return `${origin}/s#${b64(s, f)}`;
}

/** f from a location's hash ("#..." or the bare fragment); null for anything that isn't exactly one link secret. */
export function parseLinkFragment(s: Sodium, hash: string): Uint8Array | null {
  const h = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!/^[A-Za-z0-9_-]{43}$/.test(h)) return null;
  try {
    const f = unb64(s, h);
    return f.length === LINK_SECRET_LEN && b64(s, f) === h ? f : null;
  } catch {
    return null;
  }
}
