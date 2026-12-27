import { describe, expect, it } from "vitest";
import { keepable, keepMeta } from "./keep";

// "Save to my library" (docs/SHARING.md §18): the copy's details come from the share, never more than it shared.
const read = { name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 5, capture_ts: 111, gps: { lat: 9, lon: 9 }, gps_read: true as const, make: "x" };

describe("saving a shared photo", () => {
  it("takes the shared date, and the place only where the share has one", () => {
    const withPlace = keepMeta({ ...read }, { capture_ts: 222, gps: { lat: 1, lon: 2 } }, true);
    expect(withPlace.capture_ts).toBe(222);
    expect(withPlace.gps).toEqual({ lat: 1, lon: 2 });
    const noPlace = keepMeta({ ...read }, { capture_ts: 333 }, true);
    expect(noPlace.capture_ts).toBe(333);
    expect(noPlace.gps).toBeUndefined(); // read from the file but not shared: left out
    expect(noPlace.gps_read).toBeUndefined(); // and the copy counts as maybe holding one
  });

  it("an edit goes along only with the original; folders and versions never", () => {
    const edit = { rot: 1 } as never;
    expect(keepMeta({ ...read }, { capture_ts: 1, edit }, true).edit).toEqual(edit);
    expect(keepMeta({ ...read }, { capture_ts: 1, edit }, false).edit).toBeUndefined();
    const m = keepMeta({ ...read, archived: true, locked: true, mv: 4 } as never, { capture_ts: 1 }, true) as unknown as Record<string, unknown>;
    expect([m.archived, m.locked, m.mv]).toEqual([undefined, undefined, undefined]);
  });

  it("a bad shared date keeps the file's", () => {
    expect(keepMeta({ ...read }, { capture_ts: Number.NaN }, true).capture_ts).toBe(111);
    expect(keepMeta({ ...read }, undefined, true).capture_ts).toBe(111);
  });

  it("only someone else's readable shared item can be saved", () => {
    const base = { id: "x", kind: "image", created_at: 1, src: { key: "s" }, itemKey: new Uint8Array(32), meta: read } as never as Parameters<typeof keepable>[0];
    expect(keepable({ ...base, addedBy: "them" }, "me")).toBe(true);
    expect(keepable({ ...base, addedBy: "me" }, "me")).toBe(false);
    expect(keepable({ ...base, src: undefined, addedBy: "them" }, "me")).toBe(false);
    expect(keepable({ ...base, broken: true, addedBy: "them" }, "me")).toBe(false);
  });
});
