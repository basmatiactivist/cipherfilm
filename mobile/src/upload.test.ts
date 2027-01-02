import { beforeEach, describe, expect, it, vi } from "vitest";

// The uploader only locks a new item's key to an id of the server's own form, and says what a share would upload where.
const srv = vi.hoisted(() => ({ id: "" as unknown, calls: [] as string[], bodies: new Map<string, any>() }));
vi.mock("./api", () => ({
  newSignIn: () => {},
  api: async (method: string, path: string, body?: unknown) => { srv.calls.push(`${method} ${path}`); srv.bodies.set(`${method} ${path}`, body); return method === "POST" && path === "/api/items" ? { id: srv.id } : {}; },
  putBytes: async (path: string) => { srv.calls.push(`PUT ${path}`); },
}));
const sess = vi.hoisted(() => ({ now: {} as Record<string, unknown> }));
vi.mock("./session", () => ({ session: () => sess.now }));
// what this phone notes as its own uploads (ownUploads.ts)
const own = vi.hoisted(() => [] as [string, string, string][]);
vi.mock("./ownUploads", () => ({ noteOwnUpload: async (u: string, id: string, w: string) => { own.push([u, id, w]); } }));
const notes = vi.hoisted(() => ({ only: true, shown: [] as [string, string, number, boolean][] }));
// the native SHA-256 state stands in as everything fed so far; reading the file gives bytes 0, 1, 2, ... at each offset
const hashing = vi.hoisted(() => ({ on: true, fed: [] as number[] }));
// what Android reads of the file (mediaInfo), and the file's bytes when a test gives them (else 0, 1, 2, ...)
const phoneFile = vi.hoisted(() => ({ info: {} as Record<string, unknown>, bytes: null as Uint8Array | null, jpeg: null as null | (() => Promise<unknown>), readFails: false }));
vi.mock("./keepAlive", () => ({ keepRunning: () => false, letGo: () => {}, onlyHolder: () => notes.only }));
vi.mock("../modules/cf-native/src/CfNativeModule", async () => {
  const { Sha256 } = await import("@crypto/sha256");
  return { default: {
    jpeg: async () => (phoneFile.jpeg ? phoneFile.jpeg() : null), mediaInfo: async () => phoneFile.info,
    readRange: async (_u: string, o: number, n: number) => phoneFile.readFails ? Promise.reject(new Error("ERR_SHORT_READ")) : phoneFile.bytes ? phoneFile.bytes.slice(o, o + n) : Uint8Array.from({ length: n }, (_, k) => (o + k) & 255),
    get sha256_init() { return hashing.on ? () => new Uint8Array(0) : undefined; },
    sha256_update: (st: Uint8Array, m: Uint8Array) => { hashing.fed.push(m.length); const out = new Uint8Array(st.length + m.length); out.set(st); out.set(m, st.length); return out; },
    sha256_final: (st: Uint8Array) => new Sha256().update(st).digest(),
    backupNotify: (title: string, text: string, p: number, ongoing: boolean) => { notes.shown.push([title, text, p, ongoing]); },
  } };
});

const { uploadFile, uploadShared, shareSummary, showUploads, uploadsSummary, SignedOut } = await import("./upload");
const { getSodium, unb64 } = await import("@crypto/sodium");
const { decryptMeta } = await import("@crypto/item");
const { Sha256 } = await import("@crypto/sha256");
const { mp4, mvhd, quicktimeMeta } = await import("@places/testFiles");
const file = { uri: "content://media/external/images/media/1", name: "a.jpg", size: 10, mime: "image/jpeg", deletable: true };

describe("uploadFile", () => {
  beforeEach(() => { srv.calls = []; });

  for (const bad of ["../me", "AB".repeat(16), "ab".repeat(15), "ab".repeat(16) + "/x", "", 42, null]) {
    it(`refuses the item id ${JSON.stringify(bad)} before using it`, async () => {
      srv.id = bad;
      const wrap = vi.fn(() => new Uint8Array(8));
      await expect(uploadFile(file, await getSodium(), wrap, () => {}, () => {})).rejects.toThrow(/invalid item id/);
      expect(wrap).not.toHaveBeenCalled();
      expect(srv.calls).toEqual(["POST /api/items"]);
    });
  }

  it("uploads under a well-formed id", async () => {
    srv.id = "0f".repeat(16);
    const wrap = vi.fn(() => new Uint8Array(8));
    expect(await uploadFile(file, await getSodium(), wrap, () => {}, () => {})).toBe(srv.id);
    expect(wrap).toHaveBeenCalledWith(expect.any(Uint8Array), srv.id);
    expect(srv.calls).toEqual(["POST /api/items", `PUT /api/items/${srv.id}/segments/0`, `POST /api/items/${srv.id}/finalize`]);
  });
});

describe("thumbnails of an upload that fails", () => {
  it("are never encrypted with the zeroed item key nor sent, when they are decoded after a part failed", async () => {
    srv.id = "5a".repeat(16); srv.calls = [];
    let decoded!: () => void;
    const gate = new Promise<void>((r) => { decoded = r; });
    phoneFile.jpeg = async () => { await gate; return { bytes: new Uint8Array([1, 2, 3]), width: 4, height: 3 }; };
    phoneFile.readFails = true;
    let key: Uint8Array = new Uint8Array(0);
    try {
      await expect(uploadFile(file, await getSodium(), (k) => { key = k; return new Uint8Array(8); }, () => {}, () => {})).rejects.toThrow(/SHORT_READ/);
      expect(key.every((b) => b === 0)).toBe(true); // zeroed by the failed upload
      decoded(); // the decode finishes only now
      await new Promise((r) => setTimeout(r, 10));
      expect(srv.calls.filter((c) => /thumb|preview/.test(c))).toEqual([]);
    } finally { phoneFile.jpeg = null; phoneFile.readFails = false; }
  });

  it("are sent with an upload that succeeds", async () => {
    srv.id = "5b".repeat(16); srv.calls = [];
    phoneFile.jpeg = async () => ({ bytes: new Uint8Array([1, 2, 3]), width: 4, height: 3 });
    try {
      await uploadFile(file, await getSodium(), () => new Uint8Array(8), () => {}, () => {});
    } finally { phoneFile.jpeg = null; }
    expect(srv.calls.filter((c) => /thumb|preview/.test(c)).sort()).toEqual([`PUT /api/items/${srv.id}/preview`, `PUT /api/items/${srv.id}/thumb`]);
  });
});

describe("whether a photo's file was read for a place (gps_read)", () => {
  const read = async (bytes: Uint8Array, info: Record<string, unknown>) => {
    const s = await getSodium();
    srv.id = "6c".repeat(16); phoneFile.info = info; phoneFile.bytes = bytes;
    let key = new Uint8Array(0);
    try {
      await uploadFile({ ...file, size: bytes.length }, s, (k) => { key = k.slice(); return new Uint8Array(8); }, () => {}, () => {});
    } finally { phoneFile.info = {}; phoneFile.bytes = null; }
    const body = srv.bodies.get(`POST /api/items/${srv.id}/finalize`);
    return decryptMeta<{ gps_read?: true; gps?: unknown }>(s, unb64(s, body.meta_enc), key, srv.id as string);
  };
  // whole files: a JPEG to its EOI, a WebP whose RIFF length covers it (anything after the image isn't read)
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 1, 2, 3, 4, 5, 6, 0xff, 0xd9]);
  const webpOf = (...more: number[]) => new Uint8Array([...new TextEncoder().encode("RIFF"), 8 + more.length, 0, 0, 0, ...new TextEncoder().encode("WEBPVP8X"), ...more]);
  const webpFile = webpOf();
  const comment = (t: string) => { const b = new TextEncoder().encode(t); return new Uint8Array([0xff, 0xd8, 0xff, 0xfe, 0, b.length + 2, ...b, 0xff, 0xd9]); };
  const pngFile = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  it("a JPEG or WebP Android's EXIF reader opened: read, with or without a place", async () => {
    expect((await read(jpg, { exif: {} })).gps_read).toBe(true);
    expect((await read(webpFile, { exif: {} })).gps_read).toBe(true);
    expect(await read(jpg, { exif: {}, lat: 1, lon: 2 })).toMatchObject({ gps_read: true, gps: { lat: 1, lon: 2 } });
  });

  it("not for a file with an XMP packet (a place there Android's reader doesn't read), wherever in the file it is", async () => {
    const xmp = new TextEncoder().encode('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description exif:GPSLatitude="47,22.5N"/></x:xmpmeta>');
    expect((await read(new Uint8Array([...jpg, ...xmp]), { exif: {} })).gps_read).toBeUndefined();
    for (const m of ["http://ns.adobe.com/xap/1.0/", "<?xpacket"]) {
      expect((await read(webpOf(...new TextEncoder().encode(m)), { exif: {} })).gps_read, m).toBeUndefined();
    }
    expect((await read(comment("http://ns.adobe.com/"), { exif: {} })).gps_read).toBe(true); // not XMP's namespace
    expect((await read(new Uint8Array([...jpg, 1, 2, 3]), { exif: {} })).gps_read).toBeUndefined(); // bytes after the image
  });

  it("not for a file with more than one EXIF block (a second segment, a further image's): the reader reads one", async () => {
    const tiff = [0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]; // IFD0 with no entries, no next IFD
    const exif = [0xff, 0xe1, 0, 8 + tiff.length, ...new TextEncoder().encode("Exif\0\0"), ...tiff];
    const one = new Uint8Array([0xff, 0xd8, ...exif, 0xff, 0xd9]);
    expect((await read(one, { exif: {} })).gps_read).toBe(true);
    expect((await read(new Uint8Array([0xff, 0xd8, ...exif, ...exif, 0xff, 0xd9]), { exif: {} })).gps_read).toBeUndefined();
    expect((await read(new Uint8Array([...one, ...one]), { exif: {} })).gps_read).toBeUndefined();
    // a WebP with a second EXIF chunk (the reader reads only the first)
    const chunk = [...new TextEncoder().encode("EXIF"), tiff.length, 0, 0, 0, ...tiff];
    expect((await read(webpOf(0, 0, 0, 0, ...chunk), { exif: {} })).gps_read).toBe(true);
    expect((await read(webpOf(0, 0, 0, 0, ...chunk, ...chunk), { exif: {} })).gps_read).toBeUndefined();
  });

  it("not for a JPEG whose EXIF points to a GPS block from a later IFD (the reader looks only at IFD0's)", async () => {
    const le16 = (n: number) => [n & 255, n >> 8], le32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
    // TIFF: IFD0 (Orientation) at 8, next IFD1 at 26 with a GPS pointer (to 44, an empty GPS IFD)
    const tiff = (gpsInIfd1: boolean) => [0x49, 0x49, 42, 0, ...le32(8),
      ...le16(1), ...le16(0x0112), ...le16(3), ...le32(1), ...le32(1), ...le32(gpsInIfd1 ? 26 : 0),
      ...(gpsInIfd1 ? [...le16(1), ...le16(0x8825), ...le16(4), ...le32(1), ...le32(44), ...le32(0), ...le16(0), ...le32(0)] : [])];
    const jpegOf = (t: number[]) => new Uint8Array([0xff, 0xd8, 0xff, 0xe1, (t.length + 8) >> 8, (t.length + 8) & 255, ...new TextEncoder().encode("Exif\0\0"), ...t, 0xff, 0xd9]);
    expect((await read(jpegOf(tiff(false)), { exif: {} })).gps_read).toBe(true);
    expect((await read(jpegOf(tiff(true)), { exif: {} })).gps_read).toBeUndefined();
    // IFD0's own GPS pointer: read when the reader found the place behind it; when it found none, it couldn't read it
    const ifd0Gps = [0x49, 0x49, 42, 0, ...le32(8), ...le16(1), ...le16(0x8825), ...le16(4), ...le32(1), ...le32(26), ...le32(0), ...le16(0), ...le32(0)];
    expect(await read(jpegOf(ifd0Gps), { exif: {}, lat: 47.3, lon: 8.5 })).toMatchObject({ gps_read: true, gps: { lat: 47.3, lon: 8.5 } });
    expect((await read(jpegOf(ifd0Gps), { exif: {} })).gps_read).toBeUndefined();
  });

  it("not when the reader didn't open it, nor for a format whose place it may miss (PNG): shared without places, no original", async () => {
    expect((await read(jpg, {})).gps_read).toBeUndefined();
    expect((await read(pngFile, { exif: {} })).gps_read).toBeUndefined();
    expect((await read(new Uint8Array([1, 2, 3, 4]), { exif: {} })).gps_read).toBeUndefined();
  });
});

describe("the date an upload gets (captureDate.ts)", () => {
  const SAVED = Date.UTC(2023, 8, 14, 9, 30, 0), TAKEN = Date.UTC(2023, 8, 1), ADDED = Date.UTC(2026, 11, 27);
  const upload = async (f: typeof file, info: Record<string, unknown>, bytes: Uint8Array | null = null) => {
    const s = await getSodium();
    srv.id = "4e".repeat(16); phoneFile.info = info; phoneFile.bytes = bytes;
    let key = new Uint8Array(0);
    try {
      await uploadFile({ ...f, size: bytes?.length ?? f.size }, s, (k) => { key = k.slice(); return new Uint8Array(8); }, () => {}, () => {});
    } finally { phoneFile.info = {}; phoneFile.bytes = null; }
    const body = srv.bodies.get(`POST /api/items/${srv.id}/finalize`);
    return decryptMeta<{ capture_ts: number; lastModified: number }>(s, unb64(s, body.meta_enc), key, srv.id as string);
  };

  it("a photo: the EXIF date first (CreateDate when DateTimeOriginal is zero), with its offset", async () => {
    const m = await upload(file, { exif: { DateTimeOriginal: "0000:00:00 00:00:00", CreateDate: "2024:05:01 14:03:09", OffsetTimeDigitized: "+02:00" }, phone: { taken: TAKEN, modified: SAVED } });
    expect(m.capture_ts).toBe(Date.UTC(2024, 4, 1, 12, 3, 9));
  });

  it("a photo without any EXIF date (a saved social-app JPEG): DATE_TAKEN, else DATE_MODIFIED, else DATE_ADDED, never the upload", async () => {
    const before = Date.now();
    expect((await upload(file, { phone: { taken: TAKEN, modified: SAVED, added: ADDED } })).capture_ts).toBe(TAKEN);
    expect((await upload(file, { exif: {}, phone: { modified: SAVED, added: ADDED } })).capture_ts).toBe(SAVED);
    expect((await upload(file, { phone: { added: Date.UTC(2025, 0, 1) } })).capture_ts).toBe(Date.UTC(2025, 0, 1));
    // nothing known: the upload time, which is also lastModified (redate.ts looks at those again)
    const m = await upload(file, {});
    expect(m.capture_ts).toBeGreaterThanOrEqual(before);
    expect(m.capture_ts).toBe(m.lastModified);
  });

  it("a video: Android's mvhd date, else the file's own (read here), else the phone's", async () => {
    const vid = { ...file, uri: "content://media/external/video/media/2", name: "v.mp4", mime: "video/mp4" };
    expect((await upload(vid, { videoDate: "20210704T183000.000Z", phone: { modified: SAVED } })).capture_ts).toBe(Date.UTC(2021, 6, 4, 18, 30));
    // Android's reader saw 1904 (a zero), the file holds QuickTime's creation date
    const qt = mp4({ mvhd: mvhd(null, 0), meta: quicktimeMeta("2022-02-03T04:05:06+0100") });
    expect((await upload(vid, { videoDate: "19040101T000000.000Z", phone: { modified: SAVED } }, qt)).capture_ts).toBe(Date.UTC(2022, 1, 3, 3, 5, 6));
    // a video saved from a social app: no creation time at all
    const social = mp4({});
    expect((await upload(vid, { phone: { modified: SAVED, added: ADDED } }, social)).capture_ts).toBe(SAVED);
  });
});

describe("uploadShared", () => {
  it("notes the item as this phone's own, with the wrapped key it sent", async () => {
    const s = await getSodium();
    srv.calls = []; own.length = 0; srv.id = "2d".repeat(16);
    sess.now = { me: { user: { id: "u1" } }, masterKey: new Uint8Array(32) };
    try {
      expect(await uploadShared(file, () => {}, { cancelled: false })).toBe(srv.id);
    } finally { sess.now = {}; }
    const sent = srv.bodies.get(`POST /api/items/${srv.id}/finalize`).wrapped_item_key;
    expect(own).toEqual([["u1", srv.id, sent]]);
    expect(unb64(s, sent).length).toBeGreaterThan(32);
  });

  it("stopped by a lock: says so, and that it can be started again after unlocking (a sign-out says otherwise)", async () => {
    srv.id = "3c".repeat(16);
    const me = { user: { id: "u1" } };
    for (const [after, locked] of [[{ me, masterKey: null }, true], [{ me: null, masterKey: null }, false]] as const) {
      sess.now = { me, masterKey: new Uint8Array(32) };
      try {
        const e = await uploadShared(file, () => { sess.now = after; }, { cancelled: false }).catch((x) => x);
        expect(e).toBeInstanceOf(SignedOut);
        expect(e.locked).toBe(locked);
        expect(e.message).toBe(locked ? "Upload stopped because the app locked. Unlock to start it again." : "Stopped: you signed out or locked the app.");
      } finally { sess.now = {}; }
    }
  });
});

describe("the original's SHA-256", () => {
  beforeEach(() => { srv.calls = []; hashing.on = true; hashing.fed = []; srv.id = "1e".repeat(16); });
  const big = { ...file, size: 4 * 1024 * 1024 + 1000 }; // two parts
  const metaOf = async (key: Uint8Array) => {
    const s = await getSodium();
    return decryptMeta<{ sha256?: string }>(s, unb64(s, srv.bodies.get(`POST /api/items/${srv.id}/finalize`).meta_enc), key, srv.id as string);
  };
  let key: Uint8Array;
  const wrap = (k: Uint8Array) => { key = k.slice(); return new Uint8Array(8); };

  it("goes into the metadata, from the parts as they were read", async () => {
    await uploadFile(big, await getSodium(), wrap, () => {}, () => {});
    expect(hashing.fed).toEqual([4 * 1024 * 1024, 1000]);
    const want = new Sha256().update(Uint8Array.from({ length: big.size }, (_, k) => k & 255)).hex(); // checked against Node in web/src/crypto/sha256.test.ts
    expect((await metaOf(key)).sha256).toBe(want);
  });

  it("is left out by a native build without it", async () => {
    hashing.on = false;
    await uploadFile(file, await getSodium(), wrap, () => {}, () => {});
    expect((await metaOf(key))).not.toHaveProperty("sha256");
  });
});

describe("shareSummary", () => {
  it("names how many, how big and which account", () => {
    expect(shareSummary([{ size: 2_000_000 }, { size: 500_000 }], "a@example.test")).toBe("2 files (2.5 MB) to encrypt and upload to a@example.test.");
    expect(shareSummary([{ size: 3000 }], "b@example.test")).toMatch(/^1 file \(3 KB\).*b@example\.test\.$/);
  });
});

describe("the uploads' notification", () => {
  beforeEach(() => { notes.shown = []; notes.only = true; vi.useFakeTimers(); });

  it("is one, updated in place with n of m and how far (never the file's name), at most once a second between files", () => {
    showUploads(1, 3, 0, true);
    showUploads(1, 3, 0.1); // too soon: dropped
    vi.advanceTimersByTime(1500);
    showUploads(1, 3, 0.2);
    showUploads(2, 3, 0.4, true); // a new file always shows
    expect(notes.shown).toEqual([["Uploading 1 of 3", "0 % done", 0, true], ["Uploading 1 of 3", "20 % done", 0.2, true], ["Uploading 2 of 3", "40 % done", 0.4, true]]);
    vi.useRealTimers();
  });

  it("leaves the notification to the backup while it runs", () => {
    notes.only = false;
    showUploads(1, 2, 0, true);
    expect(notes.shown).toEqual([]);
    vi.useRealTimers();
  });

  it("ends with one summary", () => {
    vi.useRealTimers();
    expect(uploadsSummary(0, 0)).toBeNull();
    expect(uploadsSummary(3, 0)).toEqual({ title: "Upload done", text: "3 files uploaded." });
    expect(uploadsSummary(1, 2)).toEqual({ title: "Upload incomplete", text: "1 file uploaded. 2 files didn't upload. Open Cipherfilm to try again." });
    expect(uploadsSummary(1, 2, true)).toEqual({ title: "Upload stopped", text: "1 file uploaded. Upload stopped because the app locked. Unlock to start it again." });
    expect(uploadsSummary(0, 1, true)).toEqual({ title: "Upload stopped", text: "Upload stopped because the app locked. Unlock to start it again." });
  });
});

describe("a file made on the phone (a collage or animation, create.ts)", () => {
  it("gets the metadata from its sources over what was read from the file", async () => {
    const s = await getSodium();
    srv.id = "7d".repeat(16); phoneFile.info = { lat: 1, lon: 2, make: "x" };
    let key = new Uint8Array(0);
    try {
      await uploadFile(file, s, (k) => { key = k.slice(); return new Uint8Array(8); }, () => {}, () => {}, undefined,
        { meta: (m) => ({ ...m, capture_ts: 4242, gps: undefined, locked: true, created: { kind: "animation", from: ["a".repeat(32)] } }) });
    } finally { phoneFile.info = {}; }
    const body = srv.bodies.get(`POST /api/items/${srv.id}/finalize`);
    const meta = decryptMeta<Record<string, unknown>>(s, unb64(s, body.meta_enc), key, srv.id as string);
    expect(meta).toMatchObject({ name: "a.jpg", capture_ts: 4242, locked: true, created: { kind: "animation", from: ["a".repeat(32)] } });
    expect(meta.gps).toBeUndefined();
  });
});
