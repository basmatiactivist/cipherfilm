import { describe, expect, it, vi } from "vitest";

// "Save to my library" of a shared motion photo on the phone (keepShared.ts, docs/MOTION.md): the share's linked video
// is decrypted and uploaded with the copy, linked to it; nothing is cut out of the file again.
const env = vi.hoisted(() => ({ calls: [] as { f: any; link: any }[], parts: new Map<string, any>(), deleted: [] as string[] }));
vi.mock("expo-file-system", () => {
  class Entry { path: string; constructor(...a: unknown[]) { this.path = a.map(String).join("/"); } create() {} delete() {} get exists() { return false; } }
  return { Directory: Entry, File: Entry, Paths: { document: "doc", cache: "cache" } };
});
vi.mock("./outbox", () => ({
  OUT: () => "out",
  decryptTo: async (_d: unknown, it: any) => ({ uri: `file://${it.id}`, name: it.meta.name, size: it.size, delete() { env.deleted.push(it.id); } }),
  previewTo: async (_d: unknown, it: any) => ({ uri: `file://p${it.id}`, name: "p.jpg", size: 1, delete() { env.deleted.push("p" + it.id); } }),
  sweepLater: () => {},
}));
vi.mock("./upload", () => ({ uploadShared: async (f: any, _p: unknown, _s: unknown, link: any) => { env.calls.push({ f, link }); return "c".repeat(32); } }));
vi.mock("./motionParts", () => ({ motionPart: (it: any) => env.parts.get(it.id) }));
vi.mock("./libraryStore", () => ({ refreshLibrary: async () => {} }));
vi.mock("./i18n", () => ({ t: (s: string) => s, tn: (_n: number, s: string) => s }));

import { keepShared, keptPart } from "./keepShared";

const share = (orig: boolean) => ({ id: "5".repeat(32), own: false, orig });
const item = (id: string, kind: "image" | "video", orig = true, meta: Record<string, unknown> = {}) =>
  ({ id: id.repeat(32), kind, size: 7, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, itemKey: new Uint8Array(32), share: share(orig),
    meta: { name: kind === "image" ? "PXL.MP.jpg" : "PXL.MP.mp4", mime: kind === "image" ? "image/jpeg" : "video/mp4", size: 7, lastModified: 1, capture_ts: 500, ...meta } }) as any;

describe("saving a shared motion photo", () => {
  it("uploads the share's video with the copy, as the share links it, and never searches the file", async () => {
    const photo = item("a", "image", true, { motion: { id: "b".repeat(32), from: "file" } });
    const video = item("b", "video", true, { capture_ts: 501 });
    env.parts.set(photo.id, video);
    const r = await keepShared([photo]);
    expect(r.saved).toBe(1);
    const { f, link } = env.calls[0];
    expect(f.uri).toBe(`file://${photo.id}`);
    expect(link.noMotion).toBe(true);
    expect(link.pair).toMatchObject({ uri: `file://${video.id}`, name: "PXL.MP.mp4", mime: "video/mp4" });
    expect(link.pairFrom).toBe("file");
    expect(link.pairMeta({ name: "x", mime: "video/mp4", size: 7, lastModified: 1, capture_ts: 1, motion_of: "9".repeat(32) })).toMatchObject({ capture_ts: 501, name: "PXL.MP.mp4" });
    expect(link.pairMeta({ name: "x", mime: "video/mp4", size: 7, lastModified: 1, capture_ts: 1, motion_of: "9".repeat(32) }).motion_of).toBeUndefined();
    expect(env.deleted.sort()).toEqual([photo.id, video.id].sort()); // both decrypted files go after the upload
  });

  it("only with originals: a still or a withheld video copies the photo alone", () => {
    const photo = item("a", "image"), video = item("b", "video");
    expect(keptPart(photo, video)).toBe(video);
    expect(keptPart(item("a", "image", false), video)).toBeUndefined();
    expect(keptPart(photo, item("b", "video", false))).toBeUndefined();
    expect(keptPart(photo, undefined)).toBeUndefined();
  });
});
