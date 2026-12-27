// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Comments in shared albums (crypto/comment.ts): round trips, every refusal, and the vectors
// (tools/decrypt/testdata/comments.json) byte for byte, but the hedged ML-DSA halves, which are verified.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, unb64, b64, type Sodium } from "./sodium";
import { signingKeys } from "./sign";
import {
  cleanCommentText, commentKey, commentKeys, commentPayload, decryptComment, encryptComment, MAX_COMMENT_CHARS, MAX_COMMENT_CT,
  openPrevCommentKey, signComment, verifyComment, wrapPrevCommentKey, type CommentPlace,
} from "./comment";
import { CTX } from "./kdf";

const v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/comments.json", import.meta.url), "utf8"));
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
const id = (c: string) => c.repeat(32);
const place = (o: Partial<CommentPlace> = {}): CommentPlace => ({ shareId: id("a"), epoch: 2, itemId: id("b"), commentId: id("c"), authorId: id("d"), ts: 1767225600, ...o });

describe("comment text", () => {
  test("cleaned and checked", () => {
    expect(cleanCommentText("  hello\r\nthere ")).toBe("hello\nthere");
    expect(cleanCommentText("")).toBeNull();
    expect(cleanCommentText("   \n ")).toBeNull();
    expect(cleanCommentText("a".repeat(MAX_COMMENT_CHARS))).toBe("a".repeat(MAX_COMMENT_CHARS));
    expect(cleanCommentText("a".repeat(MAX_COMMENT_CHARS + 1))).toBeNull();
    expect(cleanCommentText("🌅".repeat(MAX_COMMENT_CHARS))).not.toBeNull(); // code points, not UTF-16 units
    for (const bad of ["a\u0000b", "a\tb", "a\u202eb", "a\u2066b", "a\u200fb", "a\u2028b", "a\u0085b", "a\ud800b"]) expect(cleanCommentText(bad)).toBeNull();
  });
});

describe("encryption", () => {
  test("round trip; the longest text fits the server's cap", () => {
    const ck = commentKey(s, seq(1, 32), 2);
    const long = "🌅".repeat(MAX_COMMENT_CHARS);
    const ct = encryptComment(s, long, ck, place());
    expect(ct.length).toBeLessThanOrEqual(MAX_COMMENT_CT);
    expect(decryptComment(s, ct, ck, place())).toBe(long);
    // the length shows only in 64-byte steps
    expect(encryptComment(s, "a", ck, place()).length).toBe(encryptComment(s, "a".repeat(60), ck, place()).length);
  });
  test("a fresh nonce each time", () => {
    const ck = commentKey(s, seq(1, 32), 2);
    expect(b64(s, encryptComment(s, "same", ck, place()))).not.toBe(b64(s, encryptComment(s, "same", ck, place())));
  });
  test("opens only for its own place and key", () => {
    const ck = commentKey(s, seq(1, 32), 2);
    const ct = encryptComment(s, "hi", ck, place());
    for (const o of [{ shareId: id("e") }, { epoch: 3 }, { itemId: null }, { itemId: id("f") }, { commentId: id("e") }, { authorId: id("e") }]) {
      expect(() => decryptComment(s, ct, ck, place(o))).toThrow();
    }
    expect(() => decryptComment(s, ct, commentKey(s, seq(1, 32), 3), place())).toThrow();
    const flipped = ct.slice(); flipped[30] ^= 1;
    expect(() => decryptComment(s, flipped, ck, place())).toThrow();
  });
  test("refuses text that isn't clean", () => {
    const ck = commentKey(s, seq(1, 32), 2);
    expect(() => encryptComment(s, " padded ", ck, place())).toThrow();
    expect(() => encryptComment(s, "a\u202eb", ck, place())).toThrow();
  });
  test("the comment key is its own: not the share key nor the name key", () => {
    const k = seq(1, 32);
    const ck = commentKey(s, k, 2);
    expect(b64(s, ck)).not.toBe(b64(s, k));
    expect(b64(s, ck)).not.toBe(b64(s, s.crypto_kdf_derive_from_key(32, 2, CTX.shareName, k)));
    expect(() => commentKey(s, k, 0)).toThrow();
  });
});

describe("signature", () => {
  test("binds every field and the ciphertext", () => {
    const keys = signingKeys(s, seq(9, 32));
    const ck = commentKey(s, seq(1, 32), 2);
    const p = place();
    const ct = encryptComment(s, "hi", ck, p);
    const sig = signComment(s, keys, p, ct);
    expect(verifyComment(s, keys.pk, p, ct, sig)).toBe(true);
    for (const o of [{ shareId: id("e") }, { epoch: 3 }, { itemId: null }, { commentId: id("e") }, { authorId: id("e") }, { ts: p.ts + 1 }]) {
      expect(verifyComment(s, keys.pk, place(o), ct, sig)).toBe(false);
    }
    expect(verifyComment(s, keys.pk, p, encryptComment(s, "hi", ck, p), sig)).toBe(false);
    expect(verifyComment(s, signingKeys(s, seq(10, 32)).pk, p, ct, sig)).toBe(false);
    const bad = sig.slice(); bad[10] ^= 1; // the Ed25519 half alone
    expect(verifyComment(s, keys.pk, p, ct, bad)).toBe(false);
    const bad2 = sig.slice(); bad2[200] ^= 1; // the ML-DSA half alone
    expect(verifyComment(s, keys.pk, p, ct, bad2)).toBe(false);
    expect(verifyComment(s, keys.pk, { ...p, shareId: "nope" }, ct, sig)).toBe(false); // never throws
  });
  test("album and item comments differ", () => {
    const ct = new Uint8Array(105);
    expect(b64(s, commentPayload(s, place({ itemId: null }), ct))).not.toBe(b64(s, commentPayload(s, place({ itemId: "0".repeat(32) }), ct)));
  });
});

describe("older epochs", () => {
  test("the chain walks back and stops at a gap or a bad link", () => {
    const ks = [1, 2, 3, 4].map((e) => commentKey(s, seq(e * 16, 32), e));
    const share = id("a");
    const chain = new Map<number, Uint8Array>([
      [3, wrapPrevCommentKey(s, ks[2], ks[3], share, 3)],
      [2, wrapPrevCommentKey(s, ks[1], ks[2], share, 2)],
      [1, wrapPrevCommentKey(s, ks[0], ks[1], share, 1)],
    ]);
    const all = commentKeys(s, seq(64, 32), share, 4, chain);
    expect([...all.keys()]).toEqual([4, 3, 2, 1]);
    for (const e of [1, 2, 3, 4]) expect(b64(s, all.get(e)!)).toBe(b64(s, ks[e - 1]));
    chain.delete(2);
    expect([...commentKeys(s, seq(64, 32), share, 4, chain).keys()]).toEqual([4, 3]);
    chain.set(2, wrapPrevCommentKey(s, ks[1], ks[0], share, 2)); // wrapped under the wrong key
    expect([...commentKeys(s, seq(64, 32), share, 4, chain).keys()]).toEqual([4, 3]);
    expect(() => openPrevCommentKey(s, chain.get(3)!, ks[3], id("b"), 3)).toThrow(); // another share
    expect(() => openPrevCommentKey(s, chain.get(3)!, ks[3], share, 2)).toThrow(); // another epoch
  });
});

describe("vectors (tools/decrypt/testdata/comments.json)", () => {
  test("keys, ciphertexts and payloads byte for byte; signatures verify", () => {
    const ck = commentKey(s, hex(v.share_key), v.epoch);
    expect(Buffer.from(ck).toString("hex")).toBe(v.comment_key);
    const prevCk = commentKey(s, hex(v.prev.share_key), v.prev.epoch);
    expect(Buffer.from(prevCk).toString("hex")).toBe(v.prev.comment_key);
    expect(b64(s, wrapPrevCommentKey(s, prevCk, ck, v.share_id, v.prev.epoch, seq(0x2c, 24)))).toBe(v.prev.wrap);
    const keys = commentKeys(s, hex(v.share_key), v.share_id, v.epoch, new Map([[v.prev.epoch, unb64(s, v.prev.wrap)]]));
    const pk = unb64(s, v.author_sig_pubkey);
    expect(b64(s, signingKeys(s, seq(0x81, 32)).pk)).toBe(v.author_sig_pubkey);
    for (const [c, n] of [[v.item, 0x3c], [v.album, 0x4c], [v.old, 0x5c]] as const) {
      const p: CommentPlace = { shareId: v.share_id, epoch: c.epoch, itemId: c.item_id, commentId: c.comment_id, authorId: v.author_id, ts: c.ts };
      const key = keys.get(c.epoch)!;
      expect(b64(s, encryptComment(s, c.text, key, p, seq(n, 24)))).toBe(c.ct);
      expect(decryptComment(s, unb64(s, c.ct), key, p)).toBe(c.text);
      expect(b64(s, commentPayload(s, p, unb64(s, c.ct)))).toBe(c.payload);
      expect(verifyComment(s, pk, p, unb64(s, c.ct), unb64(s, c.sig))).toBe(true);
      // the first 65 bytes of a signature (version and Ed25519) are deterministic
      expect(b64(s, signComment(s, signingKeys(s, seq(0x81, 32)), p, unb64(s, c.ct)).slice(0, 65))).toBe(b64(s, unb64(s, c.sig).slice(0, 65)));
    }
  });
});
