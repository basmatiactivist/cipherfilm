import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMe } from "../test-account";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { decryptMeta, encryptMeta, newItemKey, unwrapItemKey, wrapItemKey } from "../crypto/item";
import { appleMov, jpeg, motionPhoto, mp4 } from "./fixtures";

// Motion photos in the web app's library code (docs/MOTION.md): the upload stores the moving part as its own item and
// links both ways; the library leaves the linked video out and takes it along to the trash and back. Crypto is real;
// the server is a stand-in.
const server = vi.hoisted(() => ({ calls: [] as { method: string; path: string; body: any }[], next: 0, list: [] as unknown[], trash: [] as unknown[], video: {} as Record<string, unknown> }));
vi.mock("../api", () => ({
  api: async (method: string, path: string, body?: any) => {
    server.calls.push({ method, path, body });
    if (method === "POST" && path === "/api/items") return { id: (++server.next).toString(16).padStart(32, "0") };
    if (method === "GET" && path.startsWith("/api/items")) return { items: server.list, next: "", cursor: "c" + Math.random(), quota_left: 1, unlimited: true };
    if (method === "GET" && path.startsWith("/api/trash")) return { items: server.trash, next: "", cursor: "c" + Math.random(), retention_days: 30 };
    return {};
  },
  getBytes: async () => new Uint8Array(),
  putBytes: async () => {},
}));
vi.mock("../media", async (orig) => ({
  ...(await orig<typeof import("../media")>()),
  // no EXIF or video reading here: the name and type are enough
  // (a video's place as a test sets it in server.video)
  readMeta: async (f: File) => ({ name: f.name, mime: f.type, size: f.size, lastModified: f.lastModified, capture_ts: 1, gps_read: true, ...(f.type.startsWith("video/") ? server.video : {}) }),
  thumbsInWorker: async () => null,
  decodeImage: async () => { throw new Error("no decoder in tests"); },
  decodeVideoFrame: async () => { throw new Error("no decoder in tests"); },
}));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });

let s: Sodium;
const master = new Uint8Array(32).fill(5);
beforeAll(async () => { s = await getSodium(); });
beforeEach(async () => {
  vi.resetModules();
  store.clear();
  server.calls = []; server.next = 0; server.list = []; server.trash = []; server.video = {};
  const { mem } = await import("../state");
  mem.me = accountMe(s, master) as never;
  mem.masterKey = master.slice();
});

const finalized = () => server.calls.filter((c) => c.method === "POST" && c.path.endsWith("/finalize")).map((c) => {
  const id = c.path.split("/")[3];
  const key = unwrapItemKey(s, unb64(s, c.body.wrapped_item_key), master, id);
  return { id, meta: decryptMeta<any>(s, unb64(s, c.body.meta_enc), key, id) };
});

describe("upload", () => {
  it("an Android motion photo: the video goes up first, as its own item, and both name each other", async () => {
    const { uploadFile } = await import("../items");
    const video = mp4(700);
    const id = await uploadFile(new File([motionPhoto(video) as BlobPart], "PXL_1.MP.jpg", { type: "image/jpeg", lastModified: 9 }), () => {});
    const [v, p] = finalized();
    expect(p.id).toBe(id);
    expect(v.meta).toMatchObject({ name: "PXL_1.MP.mp4", mime: "video/mp4", size: video.length, motion_of: id });
    expect(p.meta.motion).toEqual({ id: v.id, from: "file" });
  });

  it("a motion photo is noted as holding no place only when the video in its file holds none either", async () => {
    const { uploadFile } = await import("../items");
    const photo = () => new File([motionPhoto(mp4(700)) as BlobPart], "PXL_1.MP.jpg", { type: "image/jpeg" });
    await uploadFile(photo(), () => {});
    expect(finalized()[1].meta.gps_read).toBe(true);
    // the video has a place, or wasn't read to the end: the photo's original carries it, so it isn't noted as read
    for (const video of [{ gps: { lat: 47.37, lon: 8.54 } }, { gps_read: undefined }]) {
      server.calls = [];
      server.video = video;
      await uploadFile(photo(), () => {});
      const [v, p] = finalized();
      expect(v.meta.motion_of).toBe(p.id);
      expect(p.meta.gps_read).toBeUndefined();
      const { origFor } = await import("../crypto/share");
      expect(origFor(p.meta, false, "image")).toBe(0);
    }
  });

  it("a photo with anything else in its file (an MP4 nobody found, a trailer after the video) isn't noted as read", async () => {
    const { uploadFile } = await import("../items");
    const { samsung, cat } = await import("./fixtures");
    for (const bytes of [cat(jpeg(), mp4(300)), samsung(mp4(300)), cat(jpeg(), new TextEncoder().encode("trailing"))]) {
      server.calls = [];
      await uploadFile(new File([bytes as BlobPart], "a.jpg", { type: "image/jpeg" }), () => {});
      const all = finalized();
      expect(all[all.length - 1].meta.gps_read).toBeUndefined();
    }
    // Samsung's form without a trailer: the image, the marker, the video read place-free
    server.calls = [];
    await uploadFile(new File([cat(jpeg(), new TextEncoder().encode("MotionPhoto_Data"), mp4(300)) as BlobPart], "b.jpg", { type: "image/jpeg" }), () => {});
    const [, p] = finalized();
    expect(p.meta.motion?.from).toBe("file");
    expect(p.meta.gps_read).toBe(true);
  });

  it("a plain photo stays one item", async () => {
    const { uploadFile } = await import("../items");
    await uploadFile(new File([jpeg() as BlobPart], "a.jpg", { type: "image/jpeg" }), () => {});
    const all = finalized();
    expect(all).toHaveLength(1);
    expect(all[0].meta.motion).toBeUndefined();
    expect(all[0].meta.gps_read).toBe(true);
  });

  it("a Live Photo: the MOV goes up with its photo", async () => {
    const { uploadFile } = await import("../items");
    const link: { pair?: File; pairDone?: boolean } = { pair: new File([appleMov("AAAA-BBBB-CCCC") as BlobPart], "IMG_1.MOV", { type: "video/quicktime" }) };
    const id = await uploadFile(new File([jpeg() as BlobPart], "IMG_1.JPG", { type: "image/jpeg" }), () => {}, undefined, link);
    const [v, p] = finalized();
    expect(link.pairDone).toBe(true);
    expect(v.meta).toMatchObject({ name: "IMG_1.MOV", motion_of: id });
    expect(p.meta.motion).toEqual({ id: v.id, from: "pair" });
    expect(p.meta.gps_read).toBe(true); // its own file holds no video
  });
});

describe("upload of a copy saved from a share (share/keep.ts)", () => {
  it("the share's linked video goes up with the photo, linked anew, and the file isn't searched again", async () => {
    const { uploadFile } = await import("../items");
    const file = new File([motionPhoto(mp4(700)) as BlobPart], "PXL_2.MP.jpg", { type: "image/jpeg" });
    const pair = new File([mp4(300) as BlobPart], "PXL_2.MP.mp4", { type: "video/mp4" });
    const id = await uploadFile(file, () => {}, undefined, { noMotion: true, pair, pairFrom: "file", pairMeta: (m) => ({ ...m, capture_ts: 4242 }) });
    const all = finalized();
    expect(all).toHaveLength(2); // the share's video only, nothing cut out of the file
    const [v, p] = all;
    expect(v.meta).toMatchObject({ name: "PXL_2.MP.mp4", size: pair.size, capture_ts: 4242, motion_of: id });
    expect(p.meta.motion).toEqual({ id: v.id, from: "file" });
  });

  it("without the share's video the copy stays a still", async () => {
    const { uploadFile } = await import("../items");
    await uploadFile(new File([motionPhoto(mp4(700)) as BlobPart], "PXL_3.MP.jpg", { type: "image/jpeg" }), () => {}, undefined, { noMotion: true });
    const all = finalized();
    expect(all).toHaveLength(1);
    expect(all[0].meta.motion).toBeUndefined();
    expect(all[0].meta.gps_read).toBeUndefined(); // the video left in its file isn't read here: it may hold a place
  });
});

describe("the library", () => {
  const P = "a".repeat(32), V = "b".repeat(32), W = "c".repeat(32);
  const record = (id: string, meta: object) => {
    const key = newItemKey(s);
    const m = { mime: "application/octet-stream", size: 10, lastModified: 1, capture_ts: 1, ...meta };
    return { id, kind: "image", size: 10, segment_count: 1, created_at: 1, has_thumb: false, has_preview: false, wrapped_item_key: b64(s, wrapItemKey(s, key, master, id)), meta_enc: b64(s, encryptMeta(s, m, key, id)) };
  };
  let photo: object, video: object, other: object;
  beforeAll(() => {
    photo = record(P, { name: "p.jpg", mime: "image/jpeg", motion: { id: V, from: "file" } });
    video = record(V, { name: "p.mp4", mime: "video/mp4", motion_of: P });
    other = record(W, { name: "w.mp4", mime: "video/mp4", motion_of: P }); // names the photo, but isn't named back
  });

  it("leaves the linked video out, keeps it for its photo, and takes it along to the trash and back", async () => {
    const items = await import("../items");
    server.list = [photo, video, other];
    const { items: shown } = await items.loadItems();
    expect(shown.map((i) => i.id).sort()).toEqual([P, W]);
    const p = shown.find((i) => i.id === P)!;
    expect(items.motionPart(p)?.id).toBe(V);
    expect(items.motionPart({ ...p, favorite: true })?.id).toBe(V); // a copy made on screen
    await items.trashItems([P]);
    expect(server.calls.find((c) => c.path === "/api/items/trash")!.body.item_ids.sort()).toEqual([P, V]);
    server.list = [other];
    server.trash = [photo, video];
    await items.loadItems();
    const { items: inTrash } = await items.loadTrash();
    expect(inTrash.map((i) => i.id)).toEqual([P]);
    await items.restoreItems([P]);
    expect(server.calls.find((c) => c.path === "/api/items/restore")!.body.item_ids.sort()).toEqual([P, V]);
    await items.purgeTrash([P]).catch(() => {});
    expect(server.calls.find((c) => c.path === "/api/trash/purge")!.body.item_ids.sort()).toEqual([P, V]);
  });

  it("moves the video with its photo into the locked folder, and counts only the photo", async () => {
    const items = await import("../items");
    server.list = [photo, video];
    const { items: shown } = await items.loadItems();
    const r = await items.moveToFolder(shown, "locked");
    expect(r.moved).toEqual([P]);
    const moved = server.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/meta")).map((c) => c.path.split("/")[3]).sort();
    expect(moved).toEqual([P, V]);
  });
});

describe("adding to a shared album", () => {
  const P = "a".repeat(32), V = "b".repeat(32);
  const record = (id: string, meta: object) => {
    const key = newItemKey(s);
    const m = { size: 10, lastModified: 1, capture_ts: 1, ...meta };
    return { id, kind: "image", size: 10, segment_count: 1, created_at: 1, has_thumb: false, has_preview: false, wrapped_item_key: b64(s, wrapItemKey(s, key, master, id)), meta_enc: b64(s, encryptMeta(s, m, key, id)) };
  };
  const plan = async (photoMeta: object, videoMeta: object, places: boolean) => {
    server.list = [record(P, { name: "p.jpg", mime: "image/jpeg", gps_read: true, motion: { id: V, from: "file" }, ...photoMeta }), record(V, { name: "p.mp4", mime: "video/mp4", motion_of: P, ...videoMeta })];
    vi.resetModules();
    const { mem } = await import("../state");
    mem.me = accountMe(s, master) as never;
    mem.masterKey = master.slice();
    const items = await import("../items");
    const { planAdd } = await import("../shares");
    const { items: shown } = await items.loadItems();
    return planAdd(shown, places);
  };
  it("the video goes along with its original when its file holds no place", async () => {
    const r = await plan({}, { gps_read: true }, false);
    expect(r.add.map((a) => a.it.id)).toEqual([P]);
    expect(r.parts.map((a) => [a.it.id, a.orig])).toEqual([[V, 1]]);
  });
  it("is withheld when it holds a place not included, may hold one, or the photo's place or date was changed", async () => {
    expect((await plan({}, { gps: { lat: 1, lon: 2 }, gps_read: true }, false)).parts).toEqual([]);
    expect((await plan({}, {}, false)).parts).toEqual([]);
    expect((await plan({ orig: { capture_ts: 5 } }, { gps_read: true }, true)).parts).toEqual([]);
    vi.resetModules();
    // with places included, a video with a place goes along
    expect((await plan({}, { gps: { lat: 1, lon: 2 }, gps_read: true }, true)).parts.length).toBe(1);
  });
  it("never takes along a video in the locked folder, with the photo outside it", async () => {
    for (const places of [false, true]) {
      const r = await plan({}, { gps_read: true, locked: true }, places);
      expect(r.add.map((a) => a.it.id)).toEqual([P]);
      expect(r.parts).toEqual([]);
    }
  });
});
