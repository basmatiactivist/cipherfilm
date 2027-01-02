// The tag of index entries an unlocked device computed (docs/CRYPTO.md, "Search index entries and the people list"):
// only the account's master key makes one, and it binds the item and the faces, so an entry made with the public key
// alone (by the background indexer, or by a server inserting one) is never taken for the owner's own.
import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, type Sodium } from "./sodium";
import { kemKeyPair } from "./sealed";
import { indexAuthKey, indexEntryTag, indexEntryVouched, openIndexEntry, sealIndexEntryV3, vouchIndexEntry, type IndexEntry } from "./search";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const ITEM = "11".repeat(16), OTHER = "22".repeat(16);
const entry = (): IndexEntry => ({ v: 1, m: "laionb32+yunet23+sface21/1", clip: "AAEC", faces: [{ box: [0.1, 0.2, 0.3, 0.4], score: 0.93, emb: "AwQF" }] });

describe("vouched index entries", () => {
  test("a tag made with the master key checks, also after sealing and opening", () => {
    const master = s.randombytes_buf(32);
    const key = indexAuthKey(s, master);
    const kem = kemKeyPair(s, master);
    const e = vouchIndexEntry(s, entry(), key, ITEM);
    expect(typeof e.a).toBe("string");
    expect(indexEntryVouched(s, e, key, ITEM)).toBe(true);
    const opened = openIndexEntry(s, sealIndexEntryV3(s, e, kem.pk, ITEM), () => { throw new Error("no v2"); }, ITEM, kem);
    expect(indexEntryVouched(s, opened, key, ITEM)).toBe(true);
  });

  test("entries without a tag, or with one of another account, another item or other faces, are not vouched", () => {
    const key = indexAuthKey(s, s.randombytes_buf(32));
    const e = vouchIndexEntry(s, entry(), key, ITEM);
    expect(indexEntryVouched(s, entry(), key, ITEM)).toBe(false); // the background's (or an inserted one)
    expect(indexEntryVouched(s, e, indexAuthKey(s, s.randombytes_buf(32)), ITEM)).toBe(false);
    expect(indexEntryVouched(s, e, key, OTHER)).toBe(false);
    expect(indexEntryVouched(s, { ...e, faces: [...e.faces!, { box: [0, 0, 0.5, 0.5], score: 0.99, emb: "BwgJ" }] }, key, ITEM)).toBe(false);
    expect(indexEntryVouched(s, { ...e, faces: [{ ...e.faces![0], emb: "BwgJ" }] }, key, ITEM)).toBe(false);
    expect(indexEntryVouched(s, { ...e, faces: [] }, key, ITEM)).toBe(false);
    expect(indexEntryVouched(s, { ...e, clip: "CQoL" }, key, ITEM)).toBe(false);
    expect(indexEntryVouched(s, { ...e, m: "laionb32/1" }, key, ITEM)).toBe(false);
    expect(indexEntryVouched(s, { ...e, a: "not base64!" }, key, ITEM)).toBe(false);
    expect(indexEntryVouched(s, { ...e, a: e.a!.slice(0, 20) }, key, ITEM)).toBe(false);
  });

  test("the text read in the photo isn't covered (only search uses it), and a new tag replaces an old one", () => {
    const key = indexAuthKey(s, s.randombytes_buf(32));
    const e = vouchIndexEntry(s, entry(), key, ITEM);
    expect(indexEntryVouched(s, { ...e, o: "ppocr3det+ppocr5latin/1", t: "hello" }, key, ITEM)).toBe(true);
    const again = vouchIndexEntry(s, { ...e, a: "AAAA" }, key, ITEM);
    expect(again.a).toBe(e.a);
  });

  test("the key is the master key's own subkey, and the tag is fixed for fixed input", () => {
    const master = new Uint8Array(32).fill(7);
    const key = indexAuthKey(s, master);
    expect(s.to_hex(key)).toBe(s.to_hex(s.crypto_kdf_derive_from_key(32, 1, "IDXAUTH1", master)));
    expect(indexEntryTag(s, entry(), key, ITEM)).toBe(indexEntryTag(s, JSON.parse(JSON.stringify(entry())), key, ITEM));
    expect(indexEntryTag(s, entry(), key, ITEM)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
