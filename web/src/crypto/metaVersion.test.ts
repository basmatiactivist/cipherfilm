import { describe, expect, it } from "vitest";
import { HighWater, metaDigest, metaVersion, nextVersion, versionStoreId } from "./metaVersion";

const A = "a".repeat(32), B = "b".repeat(32), C = "c".repeat(32);

describe("metadata versions", () => {
  it("reads and raises the version, ignoring what isn't one", () => {
    expect(metaVersion({})).toBe(0);
    expect(metaVersion({ mv: 3 })).toBe(3);
    for (const mv of [-1, 1.5, "4", null, Number.MAX_SAFE_INTEGER + 2]) expect(metaVersion({ mv })).toBe(0);
    expect(nextVersion({ name: "x" })).toEqual({ name: "x", mv: 1 });
    expect(nextVersion({ name: "x", mv: 4 }).mv).toBe(5);
  });

  it("refuses an older version than one seen before, accepts the same or newer", () => {
    const h = new HighWater();
    expect(h.check(A, 2)).toBe(true);
    expect(h.check(A, 1)).toBe(false); // a replayed older copy
    expect(h.check(A, 0)).toBe(false); // the upload's metadata, after an edit
    expect(h.check(A, 2)).toBe(true);
    expect(h.check(A, 3)).toBe(true);
    expect(h.highest(A)).toBe(3);
    expect(h.check(B, 0)).toBe(true); // never changed: nothing kept
    expect(h.highest(B)).toBe(0);
  });

  it("is kept across restarts and reads only well-formed entries", () => {
    let saved: [string, number, string?, 1?][] = [];
    const h = new HighWater((e) => { saved = e; });
    h.check(A, 1); h.check(B, 2, "0123456789abcdef".repeat(4)); h.check(C, 0);
    h.flush();
    expect(saved).toEqual([[A, 1], [B, 2, "0123456789abcdef"]]); // ids, numbers and a short digest only
    const again = new HighWater(undefined, JSON.parse(JSON.stringify(saved)));
    expect(again.check(B, 1)).toBe(false);
    expect(again.check(B, 2, "f".repeat(64))).toBe(false); // another copy at the version seen
    expect(new HighWater(undefined, [["x", 5], [A, -1], [A, "2"], null, [B, 4]]).highest(B)).toBe(4);
    expect(new HighWater(undefined, "junk").highest(A)).toBe(0);
    // the format from before digests
    expect(new HighWater(undefined, [[A, 3]]).check(A, 3, "a".repeat(64))).toBe(true);
  });

  it("never forgets an owner's item to make room for another's check: a full store can't check further items", () => {
    // a server could list thousands of items it made itself (sealed to the account's public key) to push a real
    // item out of the store, then hand out that item's older metadata
    const h = new HighWater(undefined, undefined, 3);
    h.check(A, 2);
    for (let i = 0; i < 10; i++) h.check(i.toString(16).padStart(32, "0"), 1);
    expect(h.check(A, 1)).toBe(false); // still remembered
    expect(h.check(A, 0)).toBe(false);
    expect(h.highest(A)).toBe(2);
    expect(h.check("f".repeat(32), 1)).toBe(false); // can't be noted: handled as stale
    expect(h.check("e".repeat(32), 0)).toBe(true); // never changed: nothing to remember
    expect(h.check(A, 3)).toBe(true); // a known item still moves on
  });

  it("items sealed only to the public key take at most their share of the store, and make room (audit #36)", () => {
    // a server lists many items it made itself, sealed to the account's public key, each with mv > 0: they only push
    // out each other, never an entry of the owner's own items, and never keep further owner items from being checked
    const id = (n: number) => n.toString(16).padStart(32, "0");
    let saved: [string, number, string?, 1?][] = [];
    const h = new HighWater((e) => { saved = e; }, undefined, 5, undefined, 2);
    h.check(A, 2);
    for (let i = 0; i < 20; i++) expect(h.check(id(i), 1, undefined, true)).toBe(true);
    expect(h.highest(A)).toBe(2);
    expect(h.highest(id(19))).toBe(1); // the newest two inserted ones are kept
    expect(h.highest(id(18))).toBe(1);
    expect(h.highest(id(0))).toBe(0); // the older ones made room
    // further owner items are still checked and noted
    expect(h.check(B, 1)).toBe(true);
    expect(h.check(C, 1)).toBe(true);
    // a full store: an owner item pushes out an inserted one, never the reverse
    const D = "d".repeat(32), E = "e".repeat(32);
    expect(h.check(D, 1)).toBe(true);
    expect(h.check(E, 1)).toBe(true);
    expect(h.highest(id(18)) + h.highest(id(19))).toBe(0);
    expect(h.check("9".repeat(32), 1, undefined, true)).toBe(false); // full of owner items: stale, as before
    expect([A, B, C, D, E].map((x) => h.highest(x))).toEqual([2, 1, 1, 1, 1]);
    // the sealed mark is kept across restarts, so the rule holds after one too
    h.check(id(30), 0, undefined, true);
    const g = new HighWater(undefined, [[id(40), 1, "", 1], [id(41), 1, "", 1], [id(42), 1, "", 1], [A, 3]], 5, undefined, 2);
    expect([id(40), id(41), id(42)].map((x) => g.highest(x))).toEqual([0, 1, 1]);
    h.flush();
    expect(saved.every((e) => e.length < 4)).toBe(true);
  });

  it("always notes this device's own change, also when the store is full", () => {
    // full of entries the owner's other devices made: the own change still counts, the oldest entry makes room
    const h = new HighWater(undefined, undefined, 2, undefined, 1);
    h.check(A, 1); h.check(B, 1);
    expect(h.accepts(C, 1)).toBe(false);
    h.wrote(C, 1, "1".repeat(64));
    expect(h.highest(C)).toBe(1);
    expect(h.check(C, 0)).toBe(false); // the copy from before the change is never taken again
    expect(h.highest(A)).toBe(0); // the oldest made room
    // with an inserted item's entry there, that one goes first
    const g = new HighWater(undefined, undefined, 2, undefined, 1);
    g.check(A, 1); g.check(B, 1, undefined, true);
    g.wrote(C, 2, "2".repeat(64));
    expect([g.highest(A), g.highest(B), g.highest(C)]).toEqual([1, 0, 2]);
    // an item the person changed here is no longer one that makes room
    g.wrote(A, 2, "3".repeat(64));
    const k = new HighWater(undefined, undefined, 3, undefined, 1);
    k.check(B, 1, undefined, true);
    k.wrote(B, 2, "4".repeat(64));
    k.check(C, 1, undefined, true);
    expect([k.highest(B), k.highest(C)]).toEqual([2, 1]);
  });

  it("refuses another copy at the version seen (two changes made from the same older copy)", () => {
    const d1 = "1".repeat(64), d2 = "2".repeat(64);
    const h = new HighWater();
    expect(h.check(A, 1, d1)).toBe(true);
    expect(h.check(A, 1, d1)).toBe(true);
    expect(h.accepts(A, 1, d2)).toBe(false);
    expect(h.check(A, 1, d2)).toBe(false);
    expect(h.check(A, 1)).toBe(true); // no digest to compare (a caller that has none)
    expect(h.check(A, 2, d2)).toBe(true); // a newer change from it is fine
    // this device's own change is noted with its copy
    h.wrote(B, 1, d2);
    expect(h.check(B, 1, d1)).toBe(false);
  });

  it("names a sealed copy by the SHA-256 of its text", () => {
    expect(metaDigest("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("every change raises the version", () => {
  it("edits, new dates and places and a revert all keep it and write it one higher", async () => {
    const { reverted, withDate, withPicture, withPlace } = await import("../edit/edit");
    const m = { capture_ts: 1, gps: { lat: 1, lon: 2 }, mv: 3 };
    for (const changed of [withDate(m, 5), withPlace(m, null), withPicture(m, { rot: 90 }, "v1"), reverted(withPlace(m, null))]) {
      expect(nextVersion(changed).mv).toBe(4);
    }
  });

  it("names the record by the first 16 bytes of the SHA-256 of the account's public key, as hex", () => {
    expect(versionStoreId(new Uint8Array(32))).toBe("66687aadf862bd776c8fc18b8e9f8e20");
    expect(versionStoreId(new Uint8Array(32).fill(1))).toBe("72cd6e8422c407fb6d098690f1130b7d");
    expect(() => versionStoreId(new Uint8Array(31))).toThrow();
  });

  it("merges what another tab stored before saving: the higher version of each item stays", () => {
    const D1 = "1".repeat(64), D2 = "2".repeat(64);
    let stored: unknown = [[A, 5, D1], [B, 1]];
    const h = new HighWater((e) => { stored = e; }, [], undefined, () => stored);
    h.check(B, 3, D2); h.check(C, 2);
    h.flush();
    expect(stored).toEqual(expect.arrayContaining([[A, 5, D1.slice(0, 16)], [B, 3, D2.slice(0, 16)], [C, 2]]));
    expect(h.accepts(A, 4)).toBe(false); // learnt from the other tab
    stored = [[C, 9], ["not an id", 3], [B, "x"]];
    h.check(A, 6);
    h.flush();
    expect(h.highest(C)).toBe(9);
    expect((stored as unknown[]).length).toBe(3);
  });
});
