import { beforeEach, describe, expect, it, vi } from "vitest";

// Uploading a motion photo (docs/MOTION.md): an Android motion photo's video goes up first, as its own item read from
// the photo's file at its offset, wrapped like the photo and noted as this phone's own; then the photo, naming it. A
// Live Photo's MOV goes up the same way with its photo. Crypto is real; the server and the phone's files are stand-ins.
const srv = vi.hoisted(() => ({ next: 0, calls: [] as string[], bodies: new Map<string, any>(), failVideo: false, photoInfo: {} as Record<string, unknown> }));
vi.mock("./api", () => ({
  newSignIn: () => {},
  api: async (method: string, path: string, body?: any) => {
    srv.calls.push(`${method} ${path}`); srv.bodies.set(`${method} ${path}`, body);
    if (method === "POST" && path === "/api/items") {
      if (srv.failVideo && body.kind === "video") throw new Error("HTTP 500");
      return { id: (++srv.next).toString(16).padStart(32, "0") };
    }
    return {};
  },
  putBytes: async (path: string) => { srv.calls.push(`PUT ${path}`); },
}));
const sess = vi.hoisted(() => ({ now: {} as Record<string, unknown> }));
vi.mock("./session", () => ({ session: () => sess.now }));
const own = vi.hoisted(() => [] as [string, string, string][]);
vi.mock("./ownUploads", () => ({ noteOwnUpload: async (u: string, id: string, w: string) => { own.push([u, id, w]); } }));
vi.mock("./keepAlive", () => ({ keepRunning: () => false, letGo: () => {}, onlyHolder: () => true }));
const phone = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("../modules/cf-native/src/CfNativeModule", async () => {
  const { Sha256 } = await import("@crypto/sha256");
  return { default: {
    // the native SHA-256 state stands in as everything fed so far
    sha256_init: () => new Uint8Array(0),
    sha256_update: (st: Uint8Array, m: Uint8Array) => { const out = new Uint8Array(st.length + m.length); out.set(st); out.set(m, st.length); return out; },
    sha256_final: (st: Uint8Array) => new Sha256().update(st).digest(),
    jpeg: async () => null, mediaInfo: async (_uri: string, video: boolean) => (video ? {} : srv.photoInfo),
    readRange: async (uri: string, o: number, n: number) => {
      const b = phone.get(uri)!;
      if (o + n > b.length) throw new Error("ERR_SHORT_READ");
      return b.slice(o, o + n);
    },
    backupNotify: () => {},
  } };
});

const { uploadShared, uploadFile } = await import("./upload");
const { getSodium, unb64 } = await import("@crypto/sodium");
const { decryptMeta, unwrapItemKey } = await import("@crypto/item");
const { motionPhoto, samsung, mp4, jpeg, appleMov, cat } = await import("@motion/fixtures");
const master = new Uint8Array(32).fill(7);

/** Every finalized item, in the order finalized, with its decrypted metadata. */
async function finalized() {
  const s = await getSodium();
  return srv.calls.filter((c) => c.endsWith("/finalize")).map((c) => {
    const id = c.split("/")[3];
    const b = srv.bodies.get(c);
    const key = unwrapItemKey(s, unb64(s, b.wrapped_item_key), master, id);
    return { id, wrapped: b.wrapped_item_key as string, meta: decryptMeta<any>(s, unb64(s, b.meta_enc), key, id) };
  });
}

beforeEach(() => {
  srv.next = 0; srv.calls = []; srv.bodies = new Map(); srv.failVideo = false; srv.photoInfo = {};
  own.length = 0; phone.clear();
  sess.now = { me: { user: { id: "u1" } }, masterKey: master };
});

describe("an Android motion photo", () => {
  for (const [form, make] of [["Google's", motionPhoto], ["Samsung's", samsung]] as const) {
    it(`${form}: the video goes up first, as its own item from the photo's file, and both name each other`, async () => {
      const video = mp4(900);
      const bytes = make(video);
      phone.set("content://p/1", bytes);
      const id = await uploadShared({ uri: "content://p/1", name: "PXL_1.MP.jpg", size: bytes.length, mime: "image/jpeg", deletable: true }, () => {}, { cancelled: false });
      const [v, p] = await finalized();
      expect(p.id).toBe(id);
      expect(v.meta).toMatchObject({ name: "PXL_1.MP.mp4", mime: "video/mp4", size: video.length, motion_of: id, capture_ts: p.meta.capture_ts });
      expect(p.meta.motion).toEqual({ id: v.id, from: "file" });
      // the video's own SHA-256: of exactly its bytes, read at their offset in the photo's file
      const { Sha256 } = await import("@crypto/sha256");
      expect(v.meta.sha256).toBe(new Sha256().update(video).hex());
      expect(p.meta.sha256).toBe(new Sha256().update(bytes).hex());
      // both are this phone's own uploads, each with the wrapped key it sent
      expect(own).toEqual([["u1", v.id, v.wrapped], ["u1", p.id, p.wrapped]]);
    });
  }

  it("the photo is noted as holding no place only when the video in its file holds none either", async () => {
    srv.photoInfo = { exif: {} }; // Android's EXIF reader opened it and found no place
    const up = async (video: Uint8Array, link = {}) => {
      srv.calls = [];
      // Samsung's form without its trailer: no XMP packet (which alone keeps a photo from being noted as read), and
      // nothing in the file but the image, the marker and the video
      const bytes = cat(jpeg(), new TextEncoder().encode("MotionPhoto_Data"), video);
      phone.set("content://p/5", bytes);
      await uploadShared({ uri: "content://p/5", name: "PXL_5.MP.jpg", size: bytes.length, mime: "image/jpeg", deletable: true }, () => {}, { cancelled: false }, link);
      const all = await finalized();
      return all[all.length - 1].meta;
    };
    expect((await up(mp4(300))).gps_read).toBe(true);
    // the video has a place (a ©xyz), or may hold one that isn't read (a GPS track): the photo's original carries it
    const u32 = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
    const box = (t: string, ...p: Uint8Array[]) => { const b = cat(...p); return cat(u32(8 + b.length), Uint8Array.from(t, (c) => c.charCodeAt(0) & 255), b); };
    const iso = new TextEncoder().encode("+47.3769+008.5417/");
    const withMoov = (...parts: Uint8Array[]) => cat(box("ftyp", new TextEncoder().encode("isom\x00\x00\x02\x00mp41")), box("moov", box("mvhd", new Uint8Array(100)), ...parts), box("mdat", new Uint8Array(300)));
    const placed = withMoov(box("udta", box("\u00a9xyz", new Uint8Array([0, iso.length, 0x15, 0xc7]), iso)));
    const track = withMoov(box("trak", box("mdia", box("hdlr", u32(0), u32(0), new TextEncoder().encode("meta"), new Uint8Array(12)), box("minf", box("stbl", box("stsd", u32(0), u32(1), box("gpmd", new Uint8Array(8))))))));
    for (const v of [placed, track]) {
      const p = await up(v);
      expect(p.motion?.from).toBe("file");
      expect(p.gps_read).toBeUndefined();
    }
    // the video left in the file (an attempt before sent it): not read now, so not noted either
    expect((await up(mp4(300), { noMotion: true })).gps_read).toBeUndefined();
  });

  it("a photo with anything else in its file (an MP4 nobody found, Samsung's trailer) isn't noted as read", async () => {
    srv.photoInfo = { exif: {} };
    for (const bytes of [cat(jpeg(), mp4(300)), samsung(mp4(300)), cat(jpeg(), new Uint8Array([1, 2, 3]))]) {
      srv.calls = [];
      phone.set("content://p/6", bytes);
      await uploadShared({ uri: "content://p/6", name: "a.jpg", size: bytes.length, mime: "image/jpeg", deletable: true }, () => {}, { cancelled: false });
      const all = await finalized();
      expect(all[all.length - 1].meta.gps_read).toBeUndefined();
    }
  });

  it("a plain photo stays one item", async () => {
    const bytes = jpeg();
    phone.set("content://p/2", bytes);
    await uploadShared({ uri: "content://p/2", name: "a.jpg", size: bytes.length, mime: "image/jpeg", deletable: true }, () => {}, { cancelled: false });
    const all = await finalized();
    expect(all).toHaveLength(1);
    expect(all[0].meta.motion).toBeUndefined();
  });

  it("the video failing: the photo still goes up, without naming it", async () => {
    const bytes = motionPhoto(mp4(300));
    phone.set("content://p/3", bytes);
    srv.failVideo = true;
    const id = await uploadShared({ uri: "content://p/3", name: "PXL_3.MP.jpg", size: bytes.length, mime: "image/jpeg", deletable: true }, () => {}, { cancelled: false });
    const all = await finalized();
    expect(all.map((x) => x.id)).toEqual([id]);
    expect(all[0].meta.motion).toBeUndefined();
    expect(own.map((o) => o[1])).toEqual([id]);
  });

  it("isn't looked for without a link (an upload that doesn't ask for it), nor again after an attempt that sent it", async () => {
    const bytes = motionPhoto(mp4(300));
    phone.set("content://p/4", bytes);
    const s = await getSodium();
    await uploadFile({ uri: "content://p/4", name: "PXL_4.MP.jpg", size: bytes.length, mime: "image/jpeg", deletable: false }, s, () => new Uint8Array(8), () => {}, () => {});
    await uploadFile({ uri: "content://p/4", name: "PXL_4.MP.jpg", size: bytes.length, mime: "image/jpeg", deletable: false }, s, () => new Uint8Array(8), () => {}, () => {}, undefined, { noMotion: true });
    expect(srv.calls.filter((c) => c.endsWith("/finalize"))).toHaveLength(2);
    expect(srv.calls.filter((c) => c === "POST /api/items")).toHaveLength(2);
  });
});

describe("a Live Photo", () => {
  it("the MOV goes up with its photo, first, and both name each other", async () => {
    const mov = appleMov("AAAA-BBBB-CCCC");
    const still = jpeg();
    phone.set("content://l/1", still);
    phone.set("content://l/2", mov);
    const link: { pair: any; pairDone?: boolean; motionId?: string } = { pair: { uri: "content://l/2", name: "IMG_1.MOV", size: mov.length, mime: "video/quicktime", deletable: true } };
    const id = await uploadShared({ uri: "content://l/1", name: "IMG_1.JPG", size: still.length, mime: "image/jpeg", deletable: true }, () => {}, { cancelled: false }, link);
    const [v, p] = await finalized();
    expect(link.pairDone).toBe(true);
    expect(link.motionId).toBe(v.id);
    expect(v.meta).toMatchObject({ name: "IMG_1.MOV", mime: "video/quicktime", motion_of: id });
    expect(p.meta.motion).toEqual({ id: v.id, from: "pair" });
    expect(own.map((o) => o[1])).toEqual([v.id, p.id]);
  });
});

describe("a copy saved from a share (keepShared.ts)", () => {
  it("the share's video goes up with the photo, linked anew with the given kind and details; the file isn't searched", async () => {
    const video = mp4(900);
    const bytes = motionPhoto(video);
    phone.set("content://k/1", bytes);
    const cut = mp4(300);
    phone.set("content://k/2", cut);
    const link = { noMotion: true, pair: { uri: "content://k/2", name: "PXL_9.MP.mp4", size: cut.length, mime: "video/mp4", deletable: false }, pairFrom: "file" as const,
      pairMeta: (m: any) => ({ ...m, capture_ts: 4242 }) };
    const id = await uploadShared({ uri: "content://k/1", name: "PXL_9.MP.jpg", size: bytes.length, mime: "image/jpeg", deletable: false }, () => {}, { cancelled: false }, link);
    const all = await finalized();
    expect(all).toHaveLength(2); // the share's video only, nothing cut out of the file
    const [v, p] = all;
    expect(v.meta).toMatchObject({ name: "PXL_9.MP.mp4", size: cut.length, capture_ts: 4242, motion_of: id });
    expect(p.meta.motion).toEqual({ id: v.id, from: "file" });
  });
});
