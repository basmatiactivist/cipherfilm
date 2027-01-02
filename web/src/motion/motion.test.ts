import { describe, expect, it } from "vitest";
import { findMotion, findMotionInTail, motionName, mp4End } from "./motion";
import { baseName, makerNoteId, movieContentId, pairLive, photoContentId } from "./pair";
import { linkMotion, motionGoesAlong, motionOf, motionRef, withParts } from "./link";
import { sharedMetaOf } from "../crypto/share";
import { appleExif, appleMov, box, cat, jpeg, microVideo, motionPhoto, mp4, reader, samsung, xmp } from "./fixtures";

const find = (b: Uint8Array) => findMotion(b.length, reader(b));
const same = (b: Uint8Array, f: { offset: number; length: number } | null, video: Uint8Array) => {
  expect(f).not.toBeNull();
  expect(b.slice(f!.offset, f!.offset + f!.length)).toEqual(video);
};

describe("embedded motion photos", () => {
  it("finds Google's MicroVideo by its offset from the end", async () => {
    const v = mp4(500), f = microVideo(v);
    same(f, await find(f), v);
  });
  it("finds Google's MotionPhoto by its container directory, with padding", async () => {
    const v = mp4(900), f = motionPhoto(v, 16);
    same(f, await find(f), v);
  });
  it("finds Samsung's trailer and leaves the SEFT block out", async () => {
    const v = mp4(300), f = samsung(v);
    same(f, await find(f), v);
  });
  it("falls back to a search from the end when the offset doesn't check out", async () => {
    const v = mp4(400);
    const f = cat(jpeg(xmp(`GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${v.length + 77}"`)), v);
    same(f, await find(f), v);
  });
  it("is nothing for a plain JPEG, a JPEG with just an MP4 appended (no markers), or garbage", async () => {
    expect(await find(jpeg())).toBeNull();
    expect(await find(cat(jpeg(), mp4()))).toBeNull();
    expect(await find(new Uint8Array(5000).fill(9))).toBeNull();
  });
  it("never takes a HEIF brand for a video, nor the HEIC file itself", async () => {
    const heicLike = mp4(100, "heic");
    expect(mp4End(heicLike, 0)).toBe(-1);
    expect(await find(cat(jpeg(xmp(`GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${heicLike.length}"`)), heicLike))).toBeNull();
    // a HEIC (starts with ftyp) without markers: never searched
    expect(await find(mp4(100, "mif1"))).toBeNull();
  });
  it("a HEIC motion photo with XMP and an appended MP4", async () => {
    const v = mp4(200);
    const heic = cat(box("ftyp", Uint8Array.from("heic", (c) => c.charCodeAt(0)), new Uint8Array(4)), box("meta", xmp(`GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${v.length}"`)), box("mdat", new Uint8Array(50)));
    const f = cat(heic, v);
    same(f, await find(f), v);
  });
  it("needs a moov box and well-formed boxes", () => {
    const noMoov = cat(box("ftyp", Uint8Array.from("isom", (c) => c.charCodeAt(0)), new Uint8Array(4)), box("mdat", new Uint8Array(10)));
    expect(mp4End(noMoov, 0)).toBe(-1);
    expect(mp4End(mp4(10), 0)).toBe(mp4(10).length);
  });
  it("finds it in the decrypted end of an older upload", () => {
    const v = mp4(1000), f = microVideo(v);
    const base = f.length - v.length - 30;
    const found = findMotionInTail(f.slice(base), base, f.length);
    same(f, found, v);
    const s = samsung(v);
    same(s, findMotionInTail(s, 0, s.length), v);
    expect(findMotionInTail(jpeg(), 0, jpeg().length)).toBeNull();
  });
  it("searches a tail of many tiny ftyp boxes without moov in bounded time", () => {
    // back to back: one chain, walked once
    const one = box("ftyp", Uint8Array.from("isom", (c) => c.charCodeAt(0)), new Uint8Array(4));
    const n = (8 * 1024 * 1024) / one.length;
    const chain = new Uint8Array(n * one.length);
    for (let i = 0; i < n; i++) chain.set(one, i * one.length);
    const f = cat(jpeg(xmp(`GCamera:MicroVideo="1"`)), chain);
    let t = Date.now();
    expect(findMotionInTail(f, 0, f.length)).toBeNull();
    expect(Date.now() - t).toBeLessThan(5000);
    // overlapping: a 1600-byte ftyp box header every 16 bytes makes 100 separate chains
    const over = new Uint8Array(8 * 1024 * 1024);
    for (let p = 0; p + 16 <= over.length; p += 16) over.set([0, 0, 0x06, 0x40, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], p);
    const g = cat(jpeg(xmp(`GCamera:MicroVideo="1"`)), over);
    t = Date.now();
    expect(findMotionInTail(g, 0, g.length)).toBeNull();
    expect(Date.now() - t).toBeLessThan(5000);
    // a real video after the photo is still found
    const v = mp4(400), h = cat(jpeg(xmp(`GCamera:MicroVideo="1"`)), v);
    same(h, findMotionInTail(h, 0, h.length), v);
  });
  it("names the extracted video after the photo", () => {
    expect(motionName("PXL_20240501_101010.MP.jpg")).toBe("PXL_20240501_101010.MP.mp4");
    expect(motionName("photo")).toBe("photo.mp4");
  });
});

describe("Live Photos", () => {
  const ID = "0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9";
  it("reads the content identifier from Apple's MakerNote", async () => {
    const f = jpeg(appleExif(ID));
    expect(makerNoteId(f)).toBe(ID);
    expect(await photoContentId(f.length, reader(f))).toBe(ID);
    expect(makerNoteId(jpeg())).toBeUndefined();
  });
  it("reads the content identifier from a QuickTime movie, moov last or first", async () => {
    for (const first of [false, true]) {
      const m = appleMov(ID, first);
      expect(await movieContentId(m.length, reader(m))).toBe(ID);
    }
    expect(await movieContentId(mp4().length, reader(mp4()))).toBeUndefined();
  });
  it("pairs by content identifier, whatever the names", () => {
    expect(pairLive([
      { kind: "video", name: "a.mov", contentId: ID },
      { kind: "image", name: "b.heic", contentId: ID },
      { kind: "image", name: "c.heic", contentId: "OTHER-ID-1" },
    ])).toEqual([[1, 0]]);
  });
  it("pairs by base name within 1 second, not further apart, not with differing identifiers", () => {
    const t = 1_700_000_000_000;
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC", ts: t }, { kind: "video", name: "img_1.mov", ts: t + 900 }])).toEqual([[0, 1]]);
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC", ts: t }, { kind: "video", name: "IMG_1.MOV", ts: t + 1500 }])).toEqual([]);
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC", ts: t, contentId: "AAAA-1111" }, { kind: "video", name: "IMG_1.MOV", ts: t, contentId: "BBBB-2222" }])).toEqual([]);
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC" }, { kind: "video", name: "IMG_1.MOV", ts: t }])).toEqual([]);
  });
  it("never pairs a long video, and pairs one to one", () => {
    const t = 1_700_000_000_000;
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC", ts: t }, { kind: "video", name: "IMG_1.MOV", ts: t, duration: 40 }])).toEqual([]);
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC", ts: t }, { kind: "image", name: "IMG_1.JPG", ts: t }, { kind: "video", name: "IMG_1.MOV", ts: t }])).toEqual([[0, 2]]);
    expect(pairLive([{ kind: "image", name: "IMG_1.HEIC", ts: t }, { kind: "video", name: "IMG_1.MOV", ts: t }, { kind: "video", name: "IMG_1.mov", ts: t }])).toEqual([]);
  });
  it("base names drop the folder and the extension", () => {
    expect(baseName("dir/IMG_0001.HEIC")).toBe("img_0001");
  });
});

describe("linking", () => {
  const P = "a".repeat(32), V = "b".repeat(32), W = "c".repeat(32);
  const photo = (motion?: unknown) => ({ id: P, kind: "image", meta: { name: "p.jpg", motion } });
  const video = (of?: string, id = V) => ({ id, kind: "video", meta: { name: "v.mp4", motion_of: of } });
  it("hides a video only when both sides name each other", () => {
    const r = linkMotion([photo({ id: V, from: "file" }), video(P)]);
    expect(r.shown.map((x) => x.id)).toEqual([P]);
    expect(r.parts.get(P)?.id).toBe(V);
    // the photo doesn't name it: an ordinary video
    expect(linkMotion([photo(), video(P)]).shown.length).toBe(2);
    // the video names another photo
    expect(linkMotion([photo({ id: V }), video(W)]).shown.length).toBe(2);
    // the video alone
    expect(linkMotion([video(P)]).shown.length).toBe(1);
    // a broken video or a photo pointing at a photo
    expect(linkMotion([photo({ id: V }), { ...video(P), broken: true }]).shown.length).toBe(2);
    expect(linkMotion([photo({ id: V }), { ...video(P), kind: "image" }]).shown.length).toBe(2);
  });
  it("doesn't link a photo and a video of which only one is in the locked folder", () => {
    const locked = <T extends { meta: object }>(x: T): T => ({ ...x, meta: { ...x.meta, locked: true } });
    const both = linkMotion([locked(photo({ id: V })), locked(video(P))]);
    expect(both.shown.map((x) => x.id)).toEqual([P]);
    expect(both.parts.get(P)?.id).toBe(V);
    for (const list of [[photo({ id: V }), locked(video(P))], [locked(photo({ id: V })), video(P)]]) {
      const r = linkMotion(list);
      expect(r.shown.length).toBe(2);
      expect(r.parts.size).toBe(0);
    }
  });
  it("checks the fields' forms", () => {
    expect(motionRef({ motion: { id: "nope" } })).toBeUndefined();
    expect(motionRef({ motion: { id: V, from: "pair" } })).toEqual({ id: V, from: "pair" });
    expect(motionRef({ motion: { id: V, from: "x" } })).toEqual({ id: V, from: "file" });
    expect(motionOf({ motion_of: 5 })).toBeUndefined();
  });
  it("adds the linked videos to a selection", () => {
    const { parts } = linkMotion([photo({ id: V }), video(P)]);
    expect(withParts([P, W], parts).sort()).toEqual([P, V, W].sort());
  });
});

describe("sharing", () => {
  it("the video goes along only with its original, and never after the photo's place or date changed", () => {
    const clean = { gps_read: true as const };
    expect(motionGoesAlong({}, clean, false)).toBe(true);
    expect(motionGoesAlong({}, { gps: { lat: 1, lon: 2 }, gps_read: true }, false)).toBe(false);
    expect(motionGoesAlong({}, { gps: { lat: 1, lon: 2 }, gps_read: true }, true)).toBe(true);
    // never read for a place: may hold one
    expect(motionGoesAlong({}, {}, false)).toBe(false);
    expect(motionGoesAlong({}, {}, true)).toBe(true);
    // the photo's place removed or date changed: its video's file still holds the old values
    expect(motionGoesAlong({ orig: { gps: { lat: 1, lon: 2 } } }, clean, true)).toBe(false);
    expect(motionGoesAlong({ orig: { capture_ts: 5 } }, clean, false)).toBe(false);
  });
  it("the shared copy keeps the link fields, checked", () => {
    const V = "b".repeat(32);
    expect(sharedMetaOf({ name: "p", motion: { id: V, from: "pair", extra: 1 } }, false).motion).toEqual({ id: V, from: "pair" });
    expect(sharedMetaOf({ name: "p", motion: { id: "../x" } }, false).motion).toBeUndefined();
    expect(sharedMetaOf({ name: "v", motion_of: V }, false).motion_of).toBe(V);
  });
});

describe("pairs in a batch", () => {
  it("reads content identifiers and dates and pairs", async () => {
    const { findLivePairs } = await import("./pair");
    const ID = "0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9";
    const f = (name: string, mime: string, b: Uint8Array, ts?: number) => ({ name, mime, size: b.length, read: reader(b), date: async () => ts });
    const t = 1_700_000_000_000;
    const files = [
      f("x.jpg", "image/jpeg", jpeg()),
      f("IMG_9.HEIC", "image/heic", jpeg(appleExif(ID))),
      f("clip.mov", "video/quicktime", appleMov(ID)),
      f("IMG_7.JPG", "image/jpeg", jpeg(), t),
      f("IMG_7.MOV", "video/quicktime", appleMov("FFFF-0000-1111"), t + 400),
      f("other.mp4", "video/mp4", mp4()),
    ];
    expect(await findLivePairs(files)).toEqual([[1, 2], [3, 4]]);
    // no movie in the batch: nothing read at all
    let reads = 0;
    expect(await findLivePairs([{ name: "a.heic", mime: "image/heic", size: 10, read: async () => { reads++; return new Uint8Array(10); }, date: async () => 1 }])).toEqual([]);
    expect(reads).toBe(0);
  });
});
