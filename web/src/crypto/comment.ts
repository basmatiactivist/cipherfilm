import type { Sodium } from "./sodium";
import { CTX, subkey } from "./kdf";
import { open, seal } from "./wrap";
import { id16, sign, verify, type SigningKeys } from "./sign";
import { MAX_EPOCH, SHARE_KEY_LEN } from "./share";

// Comments in shared albums (docs/SHARING.md section 18). A comment's text is encrypted on the device under a key of
// the share's epoch, and signed by its author's sharing key over everything that places it, so the server can't
// forge, move, date anew or alter one. Hearts carry no content (plain rows on the server). Shared by the web app and
// Android (@crypto/comment). Integers big-endian, "epoch" in an associated data string decimal.
//   K_C(e)  = KDF(K_S(e), "SHARECMT", e)
//   ct      = wrap(pad(UTF-8 text, 64), K_C(e), "share/comment", share_id ":" e ":" target ":" comment_id ":" author_id)
//             target = the item id, or "album"
//   P       = id16(share_id) || u32(e) || u8(1 album, 2 item) || id16(item_id; zeros for the album) || id16(comment_id)
//             || id16(author_id) || u64(ts, unix seconds) || H(ct)                                       109 bytes
//   sig     = sign("cipherfilm/comment/v1", P)
// Comments outlive the epoch they were written in: at a new epoch the owner's device leaves the comment key of the
// old epoch wrapped under the new one (`prev`), so whoever holds the current share key walks back to every older
// comment key, and nothing else (never an old share key, so no old item key wrap):
//   prev(e) = wrap(K_C(e), K_C(e+1), "wrap/share/cprev", share_id ":" e)

export const COMMENT_LABEL = { sign: "cipherfilm/comment/v1", text: "share/comment", prev: "wrap/share/cprev" } as const;
/** Characters (Unicode code points) a comment may have. */
export const MAX_COMMENT_CHARS = 1000;
const PAD = 64;
const NONCE = 24;
const TAG = 16;
/** The longest ciphertext: 1000 code points of at most 4 UTF-8 bytes, padded to 64. The server takes no more. */
export const MAX_COMMENT_CT = 1 + NONCE + TAG + Math.ceil((4 * MAX_COMMENT_CHARS + 1) / PAD) * PAD; // 4073
export const COMMENT_PAYLOAD_LEN = 16 + 4 + 1 + 16 + 16 + 16 + 8 + 32; // 109
export const ALBUM_TARGET = "album";

export interface CommentPlace {
  shareId: string;
  epoch: number;
  /** the photo or video commented on; null: the album as a whole */
  itemId: string | null;
  commentId: string;
  authorId: string;
  /** when the author wrote it, unix seconds (signed; the server refuses one far from its own clock) */
  ts: number;
}

const utf8 = new TextEncoder();

function checkEpoch(epoch: number): void {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_EPOCH) throw new Error("bad epoch");
}

function checkPlace(p: CommentPlace): void {
  checkEpoch(p.epoch);
  id16(p.shareId); id16(p.commentId); id16(p.authorId);
  if (p.itemId !== null) id16(p.itemId);
  if (!Number.isSafeInteger(p.ts) || p.ts < 0) throw new Error("bad time");
}

const textAd = (p: CommentPlace) => `${p.shareId}:${p.epoch}:${p.itemId ?? ALBUM_TARGET}:${p.commentId}:${p.authorId}`;

/** The comment key of an epoch, from that epoch's share key. */
export function commentKey(s: Sodium, shareKey: Uint8Array, epoch: number): Uint8Array {
  if (shareKey.length !== SHARE_KEY_LEN) throw new Error("bad share key");
  checkEpoch(epoch);
  return subkey(s, shareKey, CTX.shareComment, epoch);
}

/**
 * A comment's text as it may be sent and shown: trimmed, 1 to 1000 characters, valid text, no control characters
 * but line breaks, no text-direction marks (they could make a comment read as something else). null if not.
 */
export function cleanCommentText(text: string): string | null {
  const t = text.replace(/\r\n?/g, "\n").trim();
  if (!t || /\p{Cs}/u.test(t)) return null; // a lone surrogate isn't text
  let n = 0;
  for (const ch of t) {
    n++;
    const c = ch.codePointAt(0)!;
    if (ch !== "\n" && (c < 0x20 || (c >= 0x7f && c < 0xa0) || c === 0x2028 || c === 0x2029 || c === 0x061c || c === 0x200e || c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069))) return null;
  }
  return n <= MAX_COMMENT_CHARS ? t : null;
}

/** Encrypts a comment (already cleaned) under the epoch's comment key. A fixed nonce only for the test vectors. */
export function encryptComment(s: Sodium, text: string, ck: Uint8Array, p: CommentPlace, nonce?: Uint8Array): Uint8Array {
  checkPlace(p);
  if (cleanCommentText(text) !== text) throw new Error("bad comment text");
  const padded = s.pad(utf8.encode(text), PAD);
  try {
    return seal(s, padded, ck, COMMENT_LABEL.text, textAd(p), nonce);
  } finally {
    s.memzero(padded);
  }
}

/** Opens a comment; anything that isn't a well-formed comment for this place throws. */
export function decryptComment(s: Sodium, ct: Uint8Array, ck: Uint8Array, p: CommentPlace): string {
  checkPlace(p);
  if (ct.length > MAX_COMMENT_CT || (ct.length - 1 - NONCE - TAG) % PAD !== 0) throw new Error("bad comment");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(s.unpad(open(s, ct, ck, COMMENT_LABEL.text, textAd(p)), PAD));
  if (cleanCommentText(text) !== text) throw new Error("bad comment text");
  return text;
}

function u32(n: number): Uint8Array {
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

/** What the author signs: every field that places the comment, and the ciphertext's hash. */
export function commentPayload(s: Sodium, p: CommentPlace, ct: Uint8Array): Uint8Array {
  checkPlace(p);
  const out = new Uint8Array(COMMENT_PAYLOAD_LEN);
  let o = 0;
  const put = (b: Uint8Array) => { out.set(b, o); o += b.length; };
  put(id16(p.shareId));
  put(u32(p.epoch));
  put(Uint8Array.of(p.itemId === null ? 1 : 2));
  put(p.itemId === null ? new Uint8Array(16) : id16(p.itemId));
  put(id16(p.commentId));
  put(id16(p.authorId));
  put(u32(Math.floor(p.ts / 2 ** 32)));
  put(u32(p.ts >>> 0));
  put(s.crypto_generichash(32, ct, null));
  return out;
}

export function signComment(s: Sodium, keys: SigningKeys, p: CommentPlace, ct: Uint8Array): Uint8Array {
  return sign(s, keys, COMMENT_LABEL.sign, commentPayload(s, p, ct));
}

/** Both halves of the author's signature verify for this place and ciphertext. Never throws. */
export function verifyComment(s: Sodium, authorSigPubkey: Uint8Array, p: CommentPlace, ct: Uint8Array, sig: Uint8Array): boolean {
  let payload: Uint8Array;
  try { payload = commentPayload(s, p, ct); } catch { return false; }
  return verify(s, authorSigPubkey, COMMENT_LABEL.sign, payload, sig);
}

// ---- comment keys of older epochs ----

const prevAd = (shareId: string, epoch: number) => { id16(shareId); checkEpoch(epoch); return `${shareId}:${epoch}`; };

/** The old epoch's comment key under the new epoch's, sent with a new epoch's commit (rotate/commit `prev_wrap`). */
export function wrapPrevCommentKey(s: Sodium, oldCk: Uint8Array, newCk: Uint8Array, shareId: string, oldEpoch: number, nonce?: Uint8Array): Uint8Array {
  if (oldCk.length !== 32 || newCk.length !== 32) throw new Error("bad comment key");
  return seal(s, oldCk, newCk, COMMENT_LABEL.prev, prevAd(shareId, oldEpoch), nonce);
}

export function openPrevCommentKey(s: Sodium, blob: Uint8Array, newCk: Uint8Array, shareId: string, oldEpoch: number): Uint8Array {
  const k = open(s, blob, newCk, COMMENT_LABEL.prev, prevAd(shareId, oldEpoch));
  if (k.length !== 32) throw new Error("bad comment key");
  return k;
}

/**
 * Every comment key that can be reached from the current epoch's: the current one, then back one epoch at a time
 * through the chain the server keeps (`chain`: epoch e -> K_C(e) wrapped under K_C(e+1)). Stops at the first gap or
 * a link that doesn't open (a new epoch made by an app before comments existed): comments of epochs before that show
 * as unreadable. The caller wipes the keys.
 */
export function commentKeys(s: Sodium, shareKey: Uint8Array, shareId: string, epoch: number, chain: Map<number, Uint8Array>): Map<number, Uint8Array> {
  const out = new Map<number, Uint8Array>();
  let k = commentKey(s, shareKey, epoch);
  out.set(epoch, k);
  for (let e = epoch - 1; e >= 1; e--) {
    const w = chain.get(e);
    if (!w) break;
    try { k = openPrevCommentKey(s, w, k, shareId, e); } catch { break; }
    out.set(e, k);
  }
  return out;
}
