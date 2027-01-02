import { beforeAll, describe, expect, it } from "vitest";
import { getSodium, type Sodium } from "../crypto/sodium";
import { encryptSharedMeta, newShareKey, sharedMetaOf, wrapShareItemKey, type SharedMeta } from "../crypto/share";
import { newItemKey } from "../crypto/item";
import { b64 } from "../crypto/sodium";
import { checkRecord, openShareRow, sharedItemMeta, wellFormed, WHOLE_MS, type RecordMeta } from "./record";

// The checks both apps run on a record before showing it (web items.ts and shares/photos.ts, the phone's library.ts
// and shareItems.ts): one rule, the stricter of the two copies they had.
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const meta = (o: Partial<RecordMeta> = {}): RecordMeta => ({ name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 5, capture_ts: 7, ...o });

describe("the library's metadata", () => {
  it("replaces what has the wrong type and keeps times a Date can hold", () => {
    const m = wellFormed({ name: 5, mime: null, size: 1, lastModified: 3, capture_ts: 1e300 } as unknown as RecordMeta, 9);
    expect([m.name, m.mime, m.capture_ts]).toEqual(["item", "", 3]);
    expect(wellFormed(meta({ lastModified: NaN, capture_ts: "2020" as never }), 9).capture_ts).toBe(9000);
    for (const bad of [null, [], "x"]) expect(() => wellFormed(bad as never)).toThrow();
  });
  it("keeps whole milliseconds where the app asks for it (the phone)", () => {
    expect(wellFormed(meta({ capture_ts: 1.6 })).capture_ts).toBe(1.6);
    expect(wellFormed(meta({ capture_ts: 1.6 }), 0, WHOLE_MS).capture_ts).toBe(2);
  });
  it("drops an edit, a checksum or a version that doesn't make sense", () => {
    const m = wellFormed(meta({ edit: { turn: 45 }, sha256: "0F".repeat(32), mv: 1.5 }));
    expect(m).not.toHaveProperty("edit");
    expect(m).not.toHaveProperty("sha256");
    expect(m).not.toHaveProperty("mv");
  });
});

describe("a shared album's copy", () => {
  const shared = (o: Record<string, unknown>) => ({ ...meta(), ...o }) as unknown as SharedMeta;
  it("takes only the allowed fields, each of the expected type", () => {
    const m = sharedItemMeta(shared({ name: "x".repeat(300), size: "10", lastModified: 1e300, width: "4", height: 3, duration: null, gps: { lat: 1, lon: "2" }, locked: true, sha256: "ab" }));
    expect(m.name).toHaveLength(255);
    expect([m.size, m.lastModified, m.width, m.height, m.duration, m.gps]).toEqual([0, 0, undefined, 3, undefined, undefined]);
    expect(m).not.toHaveProperty("locked");
    expect(m).not.toHaveProperty("sha256");
    expect(sharedItemMeta(shared({ name: 5 })).name).toBe("item");
  });
  it("checks an edit and the version as the library does, and keeps the motion link only in its checked form", () => {
    const m = sharedItemMeta(shared({ edit: { turn: 45 }, mv: -1, motion: { id: "nope", from: "pair" }, motion_of: "a".repeat(32) }));
    expect(m).not.toHaveProperty("edit");
    expect(m).not.toHaveProperty("mv");
    expect(m).not.toHaveProperty("motion");
    expect(m.motion_of).toBe("a".repeat(32));
  });
});

describe("the server's record against the metadata", () => {
  it("gives the kind from the metadata when size and segments match, else throws", () => {
    expect(checkRecord({ size: 10, segment_count: 1 }, meta({ mime: "video/mp4" }))).toBe("video");
    for (const r of [{ size: 9, segment_count: 1 }, { size: 10, segment_count: 2 }, { size: "10", segment_count: 1 }]) expect(() => checkRecord(r, meta())).toThrow("size mismatch");
  });
});

describe("a shared album's row", () => {
  const SHARE = "c".repeat(32), ID = "d".repeat(32);
  const row = (key: Uint8Array, m: object, o: Record<string, unknown> = {}) => {
    const itemKey = newItemKey(s);
    return { id: ID, size: 10, segment_count: 1, created_at: 1, key_wrap: b64(s, wrapShareItemKey(s, itemKey, key, SHARE, 1, ID)), meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(m as Record<string, unknown>, false), itemKey, SHARE, ID)), ...o };
  };
  it("opens with the share's key, its kind from the metadata", () => {
    const key = newShareKey(s);
    const o = openShareRow(s, key, SHARE, 1, row(key, meta()));
    expect([o.kind, o.meta.name, o.itemKey.length]).toEqual(["image", "a.jpg", 32]);
  });
  it("throws for another id, share or epoch, or a record that doesn't match", () => {
    const key = newShareKey(s);
    const r = row(key, meta());
    expect(() => openShareRow(s, key, SHARE, 1, { ...r, id: "../x" })).toThrow("bad item id");
    expect(() => openShareRow(s, key, SHARE, 2, r)).toThrow();
    expect(() => openShareRow(s, key, "e".repeat(32), 1, r)).toThrow();
    expect(() => openShareRow(s, key, SHARE, 1, { ...r, size: 11 })).toThrow("size mismatch");
    // a size that isn't a number doesn't become an empty item's
    const empty = row(key, meta({ size: "x" as never }), { size: 0, segment_count: 1 });
    expect(() => openShareRow(s, key, SHARE, 1, empty)).toThrow("size mismatch");
  });
});
