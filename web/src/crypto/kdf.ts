import type { Sodium } from "./sodium";
import { b64, unb64 } from "./sodium";

/** Fixed 8-byte contexts for crypto_kdf. Every label must be unique (tested). */
export const CTX = {
  auth: "AUTHKEY1",
  kek: "KEKWRAP1",
  recAuth: "RECAUTH1",
  recWrap: "RECWRAP1",
  albumName: "ALBUMNAM",
  itemMeta: "ITEMMETA",
  itemThumb: "ITEMTHMB",
  itemPrev: "ITEMPREV",
  itemSeg: "ITEMSEGM",
  people: "PEOPLEST",
  reviews: "REVIEWST",
  prfWrap: "PRFWRAP1",
  kemSeed: "KEMSEED1",
  sealedV3: "SEALEDV3",
  // sharing (docs/SHARING.md section 2.1)
  signEd: "SIGNED25", // master key, id 1: the Ed25519 seed of the account's signing key
  signMl: "SIGNMLDS", // master key, id 1: the ML-DSA-44 seed of the account's signing key
  contacts: "CONTACTS", // master key, id 0: the contacts document
  shareName: "SHARENAM", // share key, id = epoch: the share's name
  shareMeta: "SHAREMET", // item key, id 0: the shared copy of an item's metadata
  linkLookup: "LINKLOOK", // link secret, id 1: the link's lookup value
  linkKey: "LINKKEY1", // link secret, id 1: the link key's base
  linkAuth: "LINKAUTH", // link key, id 1: the link's access proof
  shareComment: "SHARECMT", // share key, id = epoch: the key of the comments written at that epoch (crypto/comment.ts)
  partner: "PARTNERS", // master key, id 0: what the partner share holds (docs/SHARING.md section 19)
  // connecting a phone (docs/CRYPTO.md section 5, crypto/pair.ts): from the QR code's secret, id 1 each
  pairJoin: "PAIRJOIN", // the phone's request (its key and name)
  pairCode: "PAIRCODE", // the confirmation code both screens show
  pairSeal: "PAIRSEAL", // the sealed hand-over's binding
} as const;

export interface KdfParams {
  alg: "argon2id13";
  v: 1;
  ops: number;
  /** bytes */
  mem: number;
  /** base64url, 16 bytes */
  salt: string;
}

/** Defaults: ~1-2 s on a mid-range phone, to be tuned on devices. Server enforces a floor. */
export const DEFAULT_KDF = { ops: 3, mem: 64 * 1024 * 1024 } as const;

/** crypto_pwhash_SALTBYTES; the standard libsodium build on the main thread has no crypto_pwhash constants. */
const SALT_BYTES = 16;

export function newKdfParams(s: Sodium, ops: number = DEFAULT_KDF.ops, mem: number = DEFAULT_KDF.mem): KdfParams {
  return { alg: "argon2id13", v: 1, ops, mem, salt: b64(s, s.randombytes_buf(SALT_BYTES)) };
}

/** id: 0 to 2**31 - 1 as a plain number (libsodium.js takes larger ids only as BigInt; no caller needs one). */
export function subkey(s: Sodium, key: Uint8Array, ctx: string, id: number): Uint8Array {
  return s.crypto_kdf_derive_from_key(32, id, ctx, key);
}

/** Argon2id over an already normalised password, 32 bytes (share link passwords, crypto/link.ts). Needs the sumo
 *  build. The parameters are checked against the sign-in range, so a server can't make a device run a huge one. */
export function pwhash32(s: Sodium, password: string, salt: Uint8Array, ops: number, mem: number): Uint8Array {
  if (salt.length !== SALT_BYTES || !kdfInRange(ops, mem)) throw new Error("unsupported kdf params");
  return s.crypto_pwhash(32, password, salt, ops, mem, s.crypto_pwhash_ALG_ARGON2ID13);
}

/** The range the server accepts for password hashing (server/keys.go minOps..maxMem). */
export const kdfInRange = (ops: number, mem: number): boolean =>
  Number.isInteger(ops) && Number.isInteger(mem) && ops >= 2 && ops <= 10 && mem >= 32 * 1024 * 1024 && mem <= 1024 * 1024 * 1024;

/** password -> Argon2id(32 B) -> authKey + KEK (two independent subkeys). Needs the sumo build (getSumo). */
export function deriveFromPassword(s: Sodium, password: string, p: KdfParams): { authKey: Uint8Array; kek: Uint8Array } {
  if (p.alg !== "argon2id13" || p.v !== 1) throw new Error("unsupported kdf params");
  const root = s.crypto_pwhash(32, password.normalize("NFKC"), unb64(s, p.salt), p.ops, p.mem, s.crypto_pwhash_ALG_ARGON2ID13);
  const authKey = subkey(s, root, CTX.auth, 1);
  const kek = subkey(s, root, CTX.kek, 2);
  s.memzero(root);
  return { authKey, kek };
}
