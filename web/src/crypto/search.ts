import { CTX, subkey } from "./kdf";
import { open, seal } from "./wrap";
import { b64, unb64, type Sodium } from "./sodium";
import type { KeyPair } from "./item";
import { openV3, sealV3, SEALED_LABEL, SEALED_V3, SEALED_V3_OVERHEAD, type Fixed, type KemPair } from "./sealed";

// The search index (docs/SEARCH.md). One entry per item: what the phone found in it (an image vector, the faces with
// their positions and vectors). Entries are sealed to the account's public key, like the background backup's item
// keys, so the phone can index in the background without the master key; only the account's private key opens them.
// The item id is sealed in, so an entry can't be moved to another item.
//   version(2) || crypto_box_seal(item id as 16 bytes || padded JSON)
// Version 3 seals the same plaintext to the account's X-Wing key instead (crypto/sealed.ts, label "sealed/index").

const VERSION = 2;
const PAD = 512;

export interface IndexEntry {
  v: 1;
  /** which models made it: entries from older models are made again */
  m: string;
  /** image vector, float16 little-endian, base64url */
  clip?: string;
  /** faces: box (x, y, w, h in 0..1 of the image), detector score, face vector (float16, base64url) */
  faces?: { box: number[]; score: number; emb: string }[];
  /** Which text model read the text (OCR_TAG); set even when it found none. Missing in entries made before text in
   *  photos (2.8.0): the indexing device reads their text again, little by little. */
  o?: string;
  /** The text in the photo (textSlot): whitespace collapsed, padded with spaces to a fixed length. Readers trim. */
  t?: string;
  /** Made by an unlocked device of the account from what it computed itself: a tag under a key derived from the master
   *  key, over the item id, model tag, image vector and faces (indexEntryTag). Missing in entries of the background
   *  indexer (no master key) and of apps before it. Only faces in entries whose tag checks decide what a partner share
   *  limited to people adds (docs/SEARCH.md "Vouched faces"); search uses every entry. */
  a?: string;
}

/** The text model's tag (docs/MODELS.md): PP-OCRv3's detector and PP-OCRv5's Latin recogniser, steps version 1. */
export const OCR_TAG = "ppocr3det+ppocr5latin/1";
/** The text's fixed length in the entry, in UTF-8 bytes: every entry with text in it (`o`) is the same size whatever
 *  the photo says, so the sealed entry's length tells the server nothing about it (docs/SEARCH.md). */
export const TEXT_BYTES = 1022;

/** Text ready for an entry: characters JSON would escape (quotes, backslash, slash, control characters) become
 *  spaces, so the stored value is exactly TEXT_BYTES bytes in every app's JSON; cut at a word to fit, then padded. */
export function textSlot(text: string): string {
  const words = text.replace(/["\\/\u0000-\u001f\u007f\u2028\u2029]/g, " ").split(/\s+/).filter(Boolean);
  const enc = new TextEncoder();
  let out = "", n = 0;
  for (const w of words) {
    const add = (out ? 1 : 0) + enc.encode(w).length;
    if (n + add > TEXT_BYTES) break;
    out += (out ? " " : "") + w;
    n += add;
  }
  return out + " ".repeat(TEXT_BYTES - n);
}

/** The text an entry holds, or "" (none found, or an entry from before text in photos). */
export const entryText = (e: IndexEntry): string => (e.t ?? "").trim();

// Version 2 (VERSION ‖ crypto_box_seal to the X25519 key) is only read: no app writes it any more (docs/CRYPTO.md
// section 3), and the server refuses a new one. The writer is kept for tests only (v2fixture.ts).

/** The plaintext of an index entry, either version: the item id, then the padded JSON. */
export function indexPlaintext(s: Sodium, entry: IndexEntry, itemId: string): Uint8Array {
  const json = s.pad(s.from_string(JSON.stringify(entry)), PAD);
  const id = s.from_hex(itemId);
  if (id.length !== 16) throw new Error("bad item id");
  const pt = new Uint8Array(16 + json.length);
  pt.set(id);
  pt.set(json, 16);
  return pt;
}

/** Version 3: sealed to the account's X-Wing public key (kem_pubkey). */
export const sealIndexEntryV3 = (s: Sodium, entry: IndexEntry, kemPk: Uint8Array, itemId: string, fixed?: Fixed): Uint8Array =>
  sealV3(s, indexPlaintext(s, entry, itemId), kemPk, SEALED_LABEL.index, fixed);

type Lazy<T> = T | (() => T);
const get = <T>(x: Lazy<T>): T => (typeof x === "function" ? (x as () => T)() : x);

/** Opens a version 2 entry with the X25519 pair, a version 3 one with the X-Wing pair (kem); either may be given as a
 *  function, asked only when an entry of its version turns up. */
export function openIndexEntry(s: Sodium, blob: Uint8Array, pair: Lazy<KeyPair>, itemId: string, kem?: Lazy<KemPair>): IndexEntry {
  let pt: Uint8Array;
  if (blob[0] === SEALED_V3) {
    const n = blob.length - SEALED_V3_OVERHEAD - 16;
    if (!kem || n < PAD || n % PAD !== 0) throw new Error("bad blob");
    pt = openV3(s, blob, get(kem).sk, SEALED_LABEL.index);
  } else {
    if (blob.length < 1 + 48 + 16 || blob[0] !== VERSION) throw new Error("bad blob");
    const p = get(pair);
    pt = s.crypto_box_seal_open(blob.subarray(1), p.pk, p.sk);
  }
  const id = s.from_hex(itemId);
  if (pt.length < 16 || id.length !== 16 || !s.memcmp(pt.subarray(0, 16), id)) throw new Error("index entry belongs to another item");
  const e = JSON.parse(s.to_string(s.unpad(pt.subarray(16), PAD))) as IndexEntry;
  if (e.v !== 1) throw new Error("unknown index version");
  return e;
}

// ---- the tag of entries an unlocked device computed (docs/CRYPTO.md, "Search index entries and the people list") ----

/** The key of the entries' tags: only devices with the master key have it. The caller wipes it. */
export const indexAuthKey = (s: Sodium, masterKey: Uint8Array): Uint8Array => subkey(s, masterKey, CTX.indexAuth, 1);

const TAG_LABEL = "cipherfilm/index-auth/v1";

/** BLAKE2b-256 keyed with the tag key over the label, a zero byte, the item id (16 bytes) and the JSON of
 *  [m, clip, faces as [box, score, emb]] (null for a missing part). The text (`o`, `t`) is not covered: it only
 *  feeds search, and the phone reads it again into a vouched entry without looking at its faces again. */
export function indexEntryTag(s: Sodium, entry: IndexEntry, key: Uint8Array, itemId: string): string {
  const id = s.from_hex(itemId);
  if (id.length !== 16) throw new Error("bad item id");
  const label = s.from_string(TAG_LABEL);
  const body = s.from_string(JSON.stringify([entry.m, entry.clip ?? null, entry.faces ? entry.faces.map((f) => [f.box, f.score, f.emb]) : null]));
  const msg = new Uint8Array(label.length + 1 + 16 + body.length);
  msg.set(label); msg.set(id, label.length + 1); msg.set(body, label.length + 17);
  return b64(s, s.crypto_generichash(32, msg, key));
}

/** The entry with this device's tag: only for what it computed itself (or took from an entry whose tag checked),
 *  never for an entry it only received. */
export function vouchIndexEntry(s: Sodium, entry: IndexEntry, key: Uint8Array, itemId: string): IndexEntry {
  const rest = { ...entry };
  delete rest.a;
  return { ...rest, a: indexEntryTag(s, rest, key, itemId) };
}

/** Whether the entry carries a good tag: made by an unlocked device of this account, for this item. */
export function indexEntryVouched(s: Sodium, entry: IndexEntry, key: Uint8Array, itemId: string): boolean {
  if (typeof entry.a !== "string") return false;
  try {
    const want = unb64(s, indexEntryTag(s, entry, key, itemId));
    const got = unb64(s, entry.a);
    return got.length === want.length && s.memcmp(got, want);
  } catch { return false; }
}

/** The people list (names, which faces belong to whom): one document per account, under a subkey of the master key. */
export const encryptPeople = (s: Sodium, data: unknown, masterKey: Uint8Array, userId: string) =>
  seal(s, s.pad(s.from_string(JSON.stringify(data)), 1024), subkey(s, masterKey, CTX.people, 0), "blob/people", userId);

export function decryptPeople<T>(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, userId: string): T {
  return JSON.parse(s.to_string(s.unpad(open(s, blob, subkey(s, masterKey, CTX.people, 0), "blob/people", userId), 1024))) as T;
}

/** The custom reviews (saved searches played as stories, docs/MEMORIES.md): one document per account, under a subkey
 *  of its own, padded to 4096 bytes so its size says little about how many reviews and how much history it holds. */
export const REVIEWS_PAD = 4096;
export const encryptReviews = (s: Sodium, data: unknown, masterKey: Uint8Array, userId: string) =>
  seal(s, s.pad(s.from_string(JSON.stringify(data)), REVIEWS_PAD), subkey(s, masterKey, CTX.reviews, 0), "blob/reviews", userId);

export function decryptReviews<T>(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, userId: string): T {
  return JSON.parse(s.to_string(s.unpad(open(s, blob, subkey(s, masterKey, CTX.reviews, 0), "blob/reviews", userId), REVIEWS_PAD))) as T;
}
