import { beforeEach, describe, expect, it, vi } from "vitest";

// Motion photos and Live Photos in the app's lists (docs/MOTION.md): the linked video is left out of what the screens
// show and kept for its photo; trash, restore, delete and moves take it along, counting only what was picked; a shared
// album takes it along only with its original and no place that wasn't included; Live Photos in one batch pair up.
// Crypto is real; the server, the session and the phone's files are stand-ins.
const calls = vi.hoisted(() => [] as { method: string; path: string; body: any }[]);
vi.mock("./api", () => ({
  api: async (method: string, path: string, body?: any) => { calls.push({ method, path, body }); return {}; },
  ApiError: class extends Error {},
  newSignIn: () => {}, server: () => "https://photos.example.test",
}));
const wipes = vi.hoisted(() => [] as (() => void)[]);
vi.mock("./session", () => ({
  session: () => ({ me: { user: { id: "u1" } }, masterKey: new Uint8Array(32).fill(1) }),
  onWipe: (f: () => void) => { wipes.push(f); }, onOwnSignOut: () => {}, onSignOut: () => {},
}));
vi.mock("react", () => ({ useSyncExternalStore: (_s: unknown, get: () => unknown) => get(), useMemo: (f: () => unknown) => f() }));
vi.mock("expo-file-system", () => {
  class File { exists = false; constructor(..._a: unknown[]) {} textSync() { return ""; } async write() {} delete() {} }
  return { File, Directory: File, Paths: { document: "/doc", cache: "/cache" } };
});
// the library's list as the server would give it, decrypted (library.ts has its own tests)
const lib = vi.hoisted(() => ({ list: [] as any[], writes: [] as string[] }));
vi.mock("./library", () => {
  class MetaChanged extends Error {}
  return {
    loadCachedLibrary: async () => null, loadLibrary: async () => lib.list,
    prefetchThumbs: () => {}, pruneCache: () => {}, forgetLists: () => {}, forgetPictures: () => {},
    MetaChanged, writable: (it: any) => !it.broken && !it.stale && !!it.meta && !!it.itemKey,
    writeMeta: async (it: any) => { lib.writes.push(it.id); },
    thumbBytes: async () => new Uint8Array(0),
  };
});
vi.mock("./backup", () => ({ rememberLibrary: async () => {} }));
vi.mock("./search/engine", () => ({ libraryChanged: async () => {}, warmSearch: async () => {} }));
vi.mock("./unlock", () => ({ currentUnlock: () => ({ check: () => {}, me: { user: { id: "u1" } } }) }));
vi.mock("./sharesStore", () => ({ refreshShares: async () => [] }));
// the phone's files for the Live Photo pairing, by uri
const phone = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    readRange: async (uri: string, o: number, n: number) => phone.get(uri)!.slice(o, o + n),
    mediaInfo: async () => ({}),
  },
}));

const P = "a".repeat(32), V = "b".repeat(32), W = "c".repeat(32), Q = "d".repeat(32), X = "e".repeat(32);
const key = () => new Uint8Array(32).fill(9);
const item = (id: string, kind: "image" | "video", meta: object) => ({
  id, kind, size: 10, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, itemKey: key(),
  meta: { name: id.slice(0, 3), mime: kind === "image" ? "image/jpeg" : "video/mp4", size: 10, lastModified: 1, capture_ts: 1, ...meta },
});
const photo = (meta: object = {}) => item(P, "image", { motion: { id: V, from: "file" }, ...meta });
const video = (meta: object = {}) => item(V, "video", { motion_of: P, ...meta });

beforeEach(() => {
  vi.resetModules();
  calls.length = 0; wipes.length = 0; lib.writes = []; phone.clear();
});

describe("linking", () => {
  it("leaves the linked video out, keeps it for its photo (a copy too), and ignores a video its photo doesn't name", async () => {
    const m = await import("./motionParts");
    const stray = item(W, "video", { motion_of: P }); // names the photo, isn't named back
    const { shown, parts } = m.linkParts([photo(), video(), stray] as any);
    expect(shown.map((i) => i.id)).toEqual([P, W]);
    m.setLibraryParts(parts);
    expect(m.motionPart(shown[0])?.id).toBe(V);
    expect(m.motionPart({ ...shown[0], favorite: true })?.id).toBe(V); // a copy made on screen
    expect(m.motionPart(shown[1])).toBeUndefined();
    expect(m.withMotion([P, W], "library").sort()).toEqual([P, V, W]);
    expect(m.withMotion([P], "trash")).toEqual([P]);
  });

  it("the library store: no screen sees the video, locked ones included, and the trash links the same way", async () => {
    lib.list = [photo(), video(), item(Q, "image", { motion: { id: X, from: "pair" }, locked: true }), item(X, "video", { motion_of: Q, locked: true })];
    const store = await import("./libraryStore");
    const m = await import("./motionParts");
    await store.refreshLibrary();
    expect(store.libraryItems().map((i) => i.id)).toEqual([P]);
    expect(store.lockedItems().map((i) => i.id)).toEqual([Q]);
    expect(m.motionPart(store.libraryItems()[0])?.id).toBe(V);
    expect(m.motionPart(store.lockedItems()[0])?.id).toBe(X);
    expect(m.libraryParts().map((v) => v.id).sort()).toEqual([V, X]);
    // a lock: nothing stays
    wipes.forEach((f) => f());
    expect(m.libraryParts()).toEqual([]);
  });
});

describe("moving together", () => {
  it("moves the video with its photo into the locked folder, and counts only the photo", async () => {
    lib.list = [photo(), video()];
    const store = await import("./libraryStore");
    await store.refreshLibrary();
    const { moveTo } = await import("./moveFolder");
    const progress: number[][] = [];
    const r = await moveTo(store.libraryItems(), "locked", (d, n) => progress.push([d, n]));
    expect(r).toEqual({ moved: [P], failed: 0 });
    expect(lib.writes.sort()).toEqual([P, V]);
    expect(progress).toEqual([[1, 1]]);
  });

  it("a video that can't move isn't counted as a failure of what was picked", async () => {
    lib.list = [photo(), video({}), item(W, "image", {})];
    lib.list[1].stale = true;
    const store = await import("./libraryStore");
    await store.refreshLibrary();
    const { moveTo } = await import("./moveFolder");
    const r = await moveTo(store.libraryItems(), "archive");
    expect(r.failed).toBe(0);
    expect(r.moved.sort()).toEqual([P, W]);
  });
});

describe("a shared album", () => {
  const plan = async (photoMeta: object, videoMeta: object, places: boolean) => {
    lib.list = [photo({ gps_read: true, ...photoMeta }), video(videoMeta)];
    const store = await import("./libraryStore");
    await store.refreshLibrary();
    const { motionRows } = await import("./shareAdd");
    return motionRows([{ item: store.libraryItems()[0] as any, orig: 1 }], places).map((r) => [r.item.id, r.orig]);
  };

  it("the video goes along with its original when its file holds no place", async () => {
    expect(await plan({}, { gps_read: true }, false)).toEqual([[V, 1]]);
  });

  it("is withheld when it holds a place not included, may hold one, or the photo's place or date was changed", async () => {
    expect(await plan({}, { gps: { lat: 1, lon: 2 }, gps_read: true }, false)).toEqual([]);
    vi.resetModules();
    expect(await plan({}, {}, false)).toEqual([]);
    vi.resetModules();
    expect(await plan({ orig: { capture_ts: 5 } }, { gps_read: true }, true)).toEqual([]);
    vi.resetModules();
    expect(await plan({ orig: { gps: { lat: 3, lon: 4 } } }, { gps_read: true }, true)).toEqual([]); // a place the file holds, changed
    vi.resetModules();
    expect(await plan({}, { gps: { lat: 1, lon: 2 }, gps_read: true }, true)).toEqual([[V, 1]]); // places included
  });

  it("adding sends the video as its own row with its original, and counts only the photo", async () => {
    lib.list = [photo({ gps_read: true }), video({ gps_read: true })];
    const store = await import("./libraryStore");
    await store.refreshLibrary();
    const { addRows } = await import("./shareAdd");
    const share = { id: "f".repeat(32), epoch: 1, key: new Uint8Array(32).fill(3), state: "owner" } as any;
    const progress: number[][] = [];
    const n = await addRows(share, [{ item: store.libraryItems()[0] as any, orig: 0 }], false, (d, t) => progress.push([d, t]));
    expect(n).toBe(1);
    expect(progress).toEqual([[1, 1]]);
    const put = calls.find((c) => c.method === "PUT" && c.path.endsWith("/items"))!;
    expect(put.body.items.map((r: any) => [r.id, r.orig])).toEqual([[P, 0], [V, 1]]);
  });

  it("taking the photo out takes its video out too", async () => {
    const m = await import("./motionParts");
    const sid = "f".repeat(32);
    const shared = [photo(), video()].map((x) => ({ ...x, share: { id: sid, orig: true, addedBy: "u1", addedAt: 1, own: true, metaEnc: "" } }));
    m.setShareParts(sid, m.linkParts(shared as any).parts);
    const { takeOut } = await import("./shares");
    await takeOut(sid, P);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`/api/shares/${sid}/items/${P}`, `/api/shares/${sid}/items/${V}`]);
  });

  it("a shared copy keeps the link fields, in their checked form", async () => {
    const { toItemMeta } = await import("./shareItems");
    const m = toItemMeta({ name: "p", mime: "image/jpeg", size: 1, lastModified: 1, capture_ts: 1, motion: { id: V, from: "pair" }, motion_of: "nope" } as any);
    expect(m.motion).toEqual({ id: V, from: "pair" });
    expect(m.motion_of).toBeUndefined();
  });
});

describe("Live Photos in one batch", () => {
  it("pairs a photo and its MOV by Apple's content identifier, and nothing else", async () => {
    const { appleExif, appleMov, jpeg, mp4 } = await import("@motion/fixtures");
    phone.set("c://1", appleMov("AAAA-BBBB-CCCC"));
    phone.set("c://2", jpeg(appleExif("AAAA-BBBB-CCCC")));
    phone.set("c://3", jpeg());
    phone.set("c://4", mp4());
    const f = (uri: string, name: string, mime: string) => ({ uri, name, mime, size: phone.get(uri)!.length });
    const { livePairsOf } = await import("./livePairs");
    expect(await livePairsOf([f("c://1", "IMG_1.MOV", "video/quicktime"), f("c://2", "IMG_1.JPG", "image/jpeg"), f("c://3", "IMG_3.JPG", "image/jpeg"), f("c://4", "IMG_3.MOV", "video/quicktime")])).toEqual([[1, 0]]);
  });

  it("a file that can't be read just doesn't pair", async () => {
    const { appleMov } = await import("@motion/fixtures");
    phone.set("c://1", appleMov("AAAA-BBBB-CCCC"));
    const { livePairsOf } = await import("./livePairs");
    // c://2 isn't there: reading it fails
    expect(await livePairsOf([{ uri: "c://1", name: "IMG_1.MOV", mime: "video/quicktime", size: phone.get("c://1")!.length }, { uri: "c://2", name: "IMG_1.JPG", mime: "image/jpeg", size: 500 }])).toEqual([]);
  });
});

describe("the setting", () => {
  it("plays on open only with the setting on and no reduced motion", async () => {
    const { playsOnOpen, motionAutoplay, setMotionAutoplay } = await import("./motionSetting");
    expect(motionAutoplay()).toBe(true); // on by default
    expect(playsOnOpen(true, false)).toBe(true);
    expect(playsOnOpen(true, true)).toBe(false);
    expect(playsOnOpen(false, false)).toBe(false);
    setMotionAutoplay(false);
    expect(motionAutoplay()).toBe(false);
  });
});
