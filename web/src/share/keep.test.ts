import { describe, expect, it } from "vitest";
import { keepable, keepMeta, keptPart } from "./keep";

// "Save to my library" (docs/SHARING.md §19): the copy's details come from the share, never more than it shared.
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

  it("a motion photo's video is copied with its original only, and its links are written anew", () => {
    const photo = { id: "p", kind: "image", created_at: 1, src: { key: "s" }, itemKey: new Uint8Array(32), meta: read } as never as Parameters<typeof keptPart>[0];
    const video = { id: "v", kind: "video", created_at: 1, src: { key: "s" }, itemKey: new Uint8Array(32), meta: { ...read, name: "v.mp4", mime: "video/mp4" } } as never as Parameters<typeof keptPart>[0];
    expect(keptPart(photo, video)).toBe(video);
    expect(keptPart(photo, undefined)).toBeUndefined();
    expect(keptPart({ ...photo, noOriginal: true }, video)).toBeUndefined(); // a preview doesn't move
    expect(keptPart(photo, { ...video, noOriginal: true })).toBeUndefined();
    expect(keptPart(photo, { ...video, broken: true })).toBeUndefined();
    const m = keepMeta({ ...read, motion: { id: "1".repeat(32), from: "file" }, motion_of: "2".repeat(32) } as never, { capture_ts: 1 }, true) as unknown as Record<string, unknown>;
    expect([m.motion, m.motion_of]).toEqual([undefined, undefined]);
  });
});
