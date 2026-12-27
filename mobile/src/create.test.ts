import { beforeEach, describe, expect, it, vi } from "vitest";

// the phone's side of collages and animations: what goes to the native module, what goes up, what is cleaned up
const calls = vi.hoisted(() => ({ native: [] as any[], uploads: [] as any[], deleted: [] as string[], listeners: 0, fail: false }));
vi.mock("expo-file-system", () => {
  class Directory {
    uri: string;
    exists = true;
    constructor(...parts: any[]) { this.uri = parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/"); }
    create() {}
    delete() { calls.deleted.push(this.uri); }
  }
  class File {
    uri: string; name: string; size = 4321;
    constructor(dir: any, name: string) { this.uri = `${dir.uri}/${name}`; this.name = name; }
  }
  return { Directory, File, Paths: {} };
});
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    collage: async (...a: any[]) => { calls.native.push(["collage", ...a]); if (calls.fail) throw new Error("no"); return { width: a[4][0], height: a[4][1], size: 1 }; },
    animation: async (...a: any[]) => { calls.native.push(["animation", ...a]); return { width: a[3][0], height: a[3][1], size: 1 }; },
    addListener: () => { calls.listeners++; return { remove: () => { calls.listeners--; } }; },
  },
}));
vi.mock("@crypto/sodium", () => ({ getSodium: async () => ({ to_hex: () => "abcd", randombytes_buf: () => new Uint8Array(8) }) }));
vi.mock("./library", () => ({ imageBytes: async (it: { id: string }) => new Uint8Array(it.id.length).fill(7) }));
vi.mock("./outbox", () => ({ OUT: () => ({ uri: "cache/cf-out" }), sweepLater: () => {} }));
vi.mock("./upload", () => ({ uploadShared: async (f: any, _p: unknown, _s: unknown, opts: any) => { calls.uploads.push({ f, meta: opts.meta({ name: f.name, capture_ts: 1, gps: { lat: 1, lon: 1 }, make: "x" }) }); return "f".repeat(32); } }));
vi.mock("./i18n", () => ({ t: (s: string) => s }));

const { animationJob, argb, collageJob, createItem, cropFractions, joined } = await import("./create");
const { CENTER, layoutOf, PAPER } = await import("@edit/create");

const ID = (n: number) => n.toString(16).padStart(32, "0");
const item = (n: number, meta: Record<string, unknown> = {}) => ({ id: ID(n), kind: "image", meta: { capture_ts: n * 1000, ...meta } }) as any;

describe("what goes to the native module", () => {
  it("gives the part of each photo as fractions of it", () => {
    expect(cropFractions(1.5, 100, 100, CENTER).map((v) => +v.toFixed(4))).toEqual([0.1667, 0, 0.6667, 1]);
    expect(cropFractions(1, 200, 100, CENTER)).toEqual([0, 0.25, 1, 0.5]);
    expect(cropFractions(NaN, 100, 100, CENTER)).toEqual([0, 0, 1, 1]);
  });

  it("writes the paper colour as Android's opaque ARGB int", () => {
    expect(argb(PAPER)).toBe(0xfffaf7f2 | 0);
    expect(argb("#000000")).toBe(0xff000000 | 0);
    expect(argb("#ffffff")).toBe(-1);
  });

  it("joins the photos into one array with their lengths", () => {
    const j = joined([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])]);
    expect([...j.blob]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(j.lengths).toEqual([2, 1, 3]);
  });

  it("lays out a 3000 px collage with thin gaps, or without", () => {
    const p = { kind: "collage" as const, items: [], aspects: [1, 1, 1, 1], shape: "square" as const, keepPlace: false, layout: layoutOf(4, "grid"), views: [CENTER, CENTER, CENTER, CENTER], gap: true };
    const j = collageJob(p);
    expect(j.size).toEqual([3000, 3000]);
    expect(j.dst[0]).toEqual([36, 36, 1446, 1446]);
    expect(j.src[0]).toEqual([0, 0, 1, 1]);
    expect(collageJob({ ...p, gap: false }).dst[3]).toEqual([1500, 1500, 1500, 1500]);
  });

  it("covers every animation frame with its photo", () => {
    const j = animationJob({ kind: "animation", items: [], aspects: [1, 4 / 3], shape: "landscape", keepPlace: false });
    expect(j.size).toEqual([1280, 960]);
    expect(j.src[0].map((v) => +v.toFixed(4))).toEqual([0, 0.125, 1, 0.75]);
    expect(j.src[1]).toEqual([0, 0, 1, 1]);
  });
});

describe("making it and uploading it", () => {
  beforeEach(() => { calls.native = []; calls.uploads = []; calls.deleted = []; calls.listeners = 0; calls.fail = false; });

  it("uploads a collage with the sources' date, the ids and the locked folder, then removes the file", async () => {
    const items = [item(3), item(9, { locked: true })];
    const r = await createItem({ kind: "collage", items, aspects: [1, 1], shape: "square", keepPlace: true, layout: layoutOf(2, "grid"), views: [CENTER, CENTER], gap: false }, () => {}, { cancelled: false });
    expect(r).toEqual({ id: "f".repeat(32), locked: true });
    const [name, blob, lengths, , , size, paper, out, quality] = calls.native[0];
    expect(name).toBe("collage");
    expect(lengths).toEqual([32, 32]);
    expect((blob as Uint8Array).every((b) => b === 0)).toBe(true); // wiped once drawn
    expect(size).toEqual([3000, 3000]);
    expect(paper).toBe(argb(PAPER));
    expect(out).toMatch(/^cache\/cf-out\/create\/abcd\/Collage \d{4}-\d\d-\d\d\.jpg$/);
    expect(quality).toBe(90);
    const up = calls.uploads[0];
    expect(up.f).toMatchObject({ mime: "image/jpeg", size: 4321, deletable: false });
    expect(up.meta).toEqual({ name: up.f.name, capture_ts: 9000, gps_read: true, created: { kind: "collage", from: [ID(3), ID(9)] }, locked: true });
    expect(calls.deleted).toEqual(["cache/cf-out/create/abcd"]);
  });

  it("encodes an animation, follows its progress and lets go of the listener", async () => {
    const steps: string[] = [];
    await createItem({ kind: "animation", items: [item(1), item(2), item(3)], aspects: [1, 1, 1], shape: "square", keepPlace: false, ms: 250 }, (l) => steps.push(l), { cancelled: false });
    const [name, , lengths, , size, ms, rate, out] = calls.native[0];
    expect([name, lengths, size, ms, rate]).toEqual(["animation", [32, 32, 32], [1088, 1088], 250, 8_000_000]);
    expect(out).toMatch(/Animation \d{4}-\d\d-\d\d\.mp4$/);
    expect(calls.uploads[0].f.mime).toBe("video/mp4");
    expect(calls.uploads[0].meta.locked).toBeUndefined();
    expect(calls.listeners).toBe(0);
    expect(steps).toContain("Making the video");
  });

  it("removes what it made when drawing fails, and uploads nothing", async () => {
    calls.fail = true;
    await expect(createItem({ kind: "collage", items: [item(1), item(2)], aspects: [1, 1], shape: "square", keepPlace: false, layout: layoutOf(2, "grid"), views: [CENTER, CENTER], gap: true }, () => {}, { cancelled: false })).rejects.toThrow();
    expect(calls.uploads).toEqual([]);
    expect(calls.deleted).toEqual(["cache/cf-out/create/abcd"]);
  });

  it("stops before the upload when cancelled", async () => {
    const signal = { cancelled: true };
    await expect(createItem({ kind: "animation", items: [item(1), item(2)], aspects: [1, 1], shape: "square", keepPlace: false }, () => {}, signal)).rejects.toThrow();
    expect(calls.uploads).toEqual([]);
  });
});
