import { describe, expect, it, vi } from "vitest";

// "Save to my library" of a shared motion photo (share/keep.ts, docs/MOTION.md): the share's linked video is fetched
// and uploaded with the copy, linked to it; nothing is cut out of the file again.
const up = vi.hoisted(() => ({ calls: [] as { f: File; opts: any }[], parts: new Map<string, any>() }));
vi.mock("../items", () => ({
  uploadFile: async (f: File, _p: unknown, _s: unknown, opts: any) => { up.calls.push({ f, opts }); return "c".repeat(32); },
  fetchOriginal: async (it: any) => new Blob([new Uint8Array(it.size)]),
  motionPart: (it: any) => up.parts.get(it.id),
}));

import { saveToLibrary } from "./keep";

const meta = (over: Record<string, unknown> = {}) => ({ name: "PXL.MP.jpg", mime: "image/jpeg", size: 5, lastModified: 1, capture_ts: 777, ...over });
const shared = (id: string, kind: string, over: Record<string, unknown> = {}, m: Record<string, unknown> = {}) =>
  ({ id: id.repeat(32), kind, size: 5, created_at: 1, src: { key: "s" }, itemKey: new Uint8Array(32), addedBy: "them", meta: meta(m), ...over }) as any;

describe("saving a shared motion photo", () => {
  it("copies the share's video with it, as the share links it, and doesn't search the file", async () => {
    const photo = shared("a", "image", {}, { motion: { id: "b".repeat(32), from: "pair" } });
    const video = shared("b", "video", { size: 9 }, { name: "IMG.MOV", mime: "video/quicktime", capture_ts: 778, gps: { lat: 1, lon: 2 } });
    up.calls = []; up.parts.set(photo.id, video);
    await saveToLibrary(photo);
    const { f, opts } = up.calls[0];
    expect(f.name).toBe("PXL.MP.jpg");
    expect(opts.noMotion).toBe(true);
    expect(opts.pair.name).toBe("IMG.MOV");
    expect(opts.pair.size).toBe(9);
    expect(opts.pairFrom).toBe("pair");
    // the video's details as the share has them: its date, and no place it didn't share
    const vm = opts.pairMeta({ name: "IMG.MOV", mime: "video/quicktime", size: 9, lastModified: 1, capture_ts: 1, gps: { lat: 5, lon: 5 } });
    expect(vm.capture_ts).toBe(778);
    expect(vm.gps).toEqual({ lat: 1, lon: 2 });
  });

  it("a photo whose share left the video out stays a still", async () => {
    const photo = shared("d", "image");
    up.calls = [];
    await saveToLibrary(photo);
    expect(up.calls[0].opts.noMotion).toBe(true);
    expect(up.calls[0].opts.pair).toBeUndefined();
  });
});
