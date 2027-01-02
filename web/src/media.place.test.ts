import { beforeAll, describe, expect, it, vi } from "vitest";
import { EXIF_OPTIONS, readMeta } from "./media";
import { appSegment, exifSegment, jpeg } from "./places/testFiles";
import { exifMayPointElsewhere, gpsFromTags, heifExifTiff, heifMetaReachable, imageFormat, laterIfdGps, mayHoldXmp, onlyImageAnd, scanFile, within, XmpScan, XMP_SCAN_MAX } from "./places/fileLocation";
import { origFor } from "./crypto/share";

// Whether a web upload's file was read for a place (`gps_read`), which decides whether a share without places may give
// members the original (crypto/share.ts origFor); and a crafted HEIC that would loop exifr for ever is not given to it.
const file = (b: Uint8Array, name: string, type: string) => new File([new Uint8Array(b)], name, { type, lastModified: 1 });
const enc = (s: string) => new TextEncoder().encode(s);
const be32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const box = (kind: string, body: Uint8Array, len = 8 + body.length) => cat(be32(len), enc(kind), body);
const ftyp = (major = "heic", ...compat: string[]) => box("ftyp", cat(enc(major), be32(0), ...compat.map(enc)));
const webp = () => cat(enc("RIFF"), new Uint8Array([30, 0, 0, 0]), enc("WEBP"), enc("EXIF"), new Uint8Array([14, 0, 0, 0]), jpeg().subarray(10, 24));
const png = () => cat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), be32(13), enc("IHDR"), be32(1), be32(1), new Uint8Array([8, 2, 0, 0, 0]), be32(0), be32(0), enc("IEND"), be32(0));

describe("the file's format, from its first bytes", () => {
  it("tells JPEG, PNG, WebP, TIFF, HEIC and AVIF apart, whatever the name says", () => {
    expect(imageFormat(jpeg())).toBe("jpeg");
    expect(imageFormat(png())).toBe("png");
    expect(imageFormat(webp())).toBe("webp");
    expect(imageFormat(cat(enc("II"), new Uint8Array([42, 0]), be32(8)))).toBe("tiff");
    expect(imageFormat(ftyp("heic", "mif1", "heic"))).toBe("heic");
    expect(imageFormat(ftyp("avif", "mif1", "avif"))).toBe("avif");
    expect(imageFormat(ftyp("mif1", "mif1", "avif"))).toBe("avif");
    expect(imageFormat(ftyp("mif1", "mif1", "heic"))).toBe("heic");
    expect(imageFormat(ftyp("isom", "mp41"))).toBe("other");
    expect(imageFormat(new Uint8Array([1, 2, 3]))).toBe("other");
  });
});

// an XMP packet in its own APP1 segment, right after SOI, with a place in it (neither reader finds one there)
const xmpPacket = (ns = "http://ns.adobe.com/xap/1.0/\0") => enc(`${ns}<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description exif:GPSLatitude="47,22.5N" exif:GPSLongitude="8,32.4E"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`);
const withXmp = (j: Uint8Array, packet = xmpPacket()) => cat(j.subarray(0, 2), new Uint8Array([0xff, 0xe1, (packet.length + 2) >> 8, (packet.length + 2) & 255]), packet, j.subarray(2));

describe("an XMP packet in the file", () => {
  const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
  it("is found by any of its markers, also across two pieces, and not in a file without one", async () => {
    const j = jpeg();
    expect(await mayHoldXmp(j.length, reader(j))).toBe(false);
    const x = withXmp(j);
    expect(await mayHoldXmp(x.length, reader(x))).toBe(true);
    for (const m of ["http://ns.adobe.com/xap/1.0/", "adobe:ns:meta/", "<x:xmpmeta", "<?xpacket"]) {
      const f = cat(j, enc(m));
      expect(await mayHoldXmp(f.length, reader(f)), m).toBe(true);
      // every split of the marker between two pieces
      for (let cut = 1; cut < m.length; cut++) {
        const sc = new XmpScan();
        sc.push(cat(j, enc(m.slice(0, cut))));
        sc.push(enc(m.slice(cut)));
        expect(sc.found, `${m} cut at ${cut}`).toBe(true);
      }
    }
    // pieces of a few bytes
    expect(await mayHoldXmp(x.length, reader(x), 3)).toBe(true);
  });

  it("a file too large to look through, or shorter than it says, counts as holding one", async () => {
    expect(await mayHoldXmp(XMP_SCAN_MAX + 1, async () => new Uint8Array(0))).toBe(true);
    expect(await mayHoldXmp(100, async () => new Uint8Array(0))).toBe(true);
  });
});

describe("the EXIF blocks in the file", () => {
  const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
  const infe = (version: 2 | 3, type: string) => box("infe", cat(new Uint8Array([version, 0, 0, 0]), version === 2 ? new Uint8Array([0, 1]) : be32(1), new Uint8Array([0, 0]), enc(type)));
  it("counts a JPEG's EXIF segments and a HEIF's EXIF items, wherever they are, also across pieces", async () => {
    expect((await scanFile(jpeg().length, reader(jpeg()))).exifBlocks).toBe(1);
    const two = jpeg({}, { after: [exifSegment({}, { lat: 47.37, lon: 8.54 })] });
    expect((await scanFile(two.length, reader(two))).exifBlocks).toBe(2);
    // a further image after the first one's end (a multi-picture file), with its own EXIF
    const more = cat(jpeg(), jpeg());
    expect((await scanFile(more.length, reader(more))).exifBlocks).toBe(2);
    const heif = cat(ftyp(), box("meta", box("iinf", cat(infe(2, "hvc1"), infe(2, "Exif"), infe(3, "Exif")))));
    expect((await scanFile(heif.length, reader(heif))).exifBlocks).toBe(2);
    expect((await scanFile(png().length, reader(png()))).exifBlocks).toBe(0);
    // every way the pieces can cut it, counted once each
    for (const piece of [1, 2, 3, 5, 7, 11, 64]) {
      expect((await scanFile(two.length, reader(two), piece)).exifBlocks, `pieces of ${piece}`).toBe(2);
      expect((await scanFile(heif.length, reader(heif), piece)).exifBlocks, `pieces of ${piece}`).toBe(2);
    }
  });

  it("counts a WebP's EXIF chunks (Android reads only the first), and no such letters in a JPEG", async () => {
    const chunk = (t: string, body: Uint8Array) => cat(enc(t), new Uint8Array([body.length, 0, 0, 0]), body);
    const riff = (...chunks: Uint8Array[]) => { const body = cat(enc("WEBP"), ...chunks); return cat(enc("RIFF"), new Uint8Array([body.length & 255, body.length >> 8, 0, 0]), body); };
    const tiff = jpeg().subarray(10, 30);
    const one = riff(chunk("VP8 ", new Uint8Array(10)), chunk("EXIF", tiff));
    const two = riff(chunk("VP8 ", new Uint8Array(10)), chunk("EXIF", tiff), chunk("EXIF", tiff));
    expect((await scanFile(one.length, reader(one))).exifBlocks).toBe(1);
    expect((await scanFile(two.length, reader(two))).exifBlocks).toBe(2);
    for (const piece of [1, 3, 5, 11]) expect((await scanFile(two.length, reader(two), piece)).exifBlocks, `pieces of ${piece}`).toBe(2);
    const j = cat(jpeg(), enc("EXIF 2.3"));
    expect((await scanFile(j.length, reader(j))).exifBlocks).toBe(1);
  });

  it("where a JPEG's first EXIF segment starts", async () => {
    const before = appSegment(0xe2, new Uint8Array(300));
    const j = jpeg({}, { before: [before] });
    expect((await scanFile(j.length, reader(j), 7)).jpegExifAt).toBe(2 + before.length);
    expect((await scanFile(png().length, reader(png()))).jpegExifAt).toBeUndefined();
  });

  it("the place from the GPS tags: south and west negative, nothing for a malformed one", () => {
    expect(gpsFromTags({ GPSLatitude: [47, 22, 12], GPSLatitudeRef: "N", GPSLongitude: [8, 32, 24], GPSLongitudeRef: "E" })).toEqual({ lat: 47 + 22 / 60 + 12 / 3600, lon: 8 + 32 / 60 + 24 / 3600 });
    expect(gpsFromTags({ GPSLatitude: [33, 52, 0], GPSLatitudeRef: "S", GPSLongitude: 151.2, GPSLongitudeRef: "W" })).toEqual({ lat: -(33 + 52 / 60), lon: -151.2 });
    expect(gpsFromTags({ GPSLatitude: [47, 22, 12], GPSLatitudeRef: "N" })).toBeUndefined();
    expect(gpsFromTags({ GPSLatitude: ["x"], GPSLongitude: [1] })).toBeUndefined();
    expect(gpsFromTags({ GPSLatitude: [95], GPSLongitude: [1] })).toBeUndefined();
    expect(gpsFromTags(undefined)).toBeUndefined();
  });
});

describe("exifr's HEIF box walk, checked first", () => {
  const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
  it("reaches the meta box of a well-formed file, also past other boxes and a 64-bit length", async () => {
    const f = cat(ftyp(), box("meta", new Uint8Array(8)));
    expect(await heifMetaReachable(f.length, reader(f))).toBe(true);
    const big = cat(be32(1), enc("free"), be32(0), be32(24), new Uint8Array(8));
    const g = cat(ftyp(), box("free", new Uint8Array(4)), big, box("meta", new Uint8Array(8)));
    expect(await heifMetaReachable(g.length, reader(g))).toBe(true);
  });

  it("refuses a box of length 0 (exifr would loop for ever), a walk past the end and an endless chain", async () => {
    const zero = cat(ftyp(), box("free", new Uint8Array(8), 0), box("meta", new Uint8Array(8)));
    expect(await heifMetaReachable(zero.length, reader(zero))).toBe(false);
    const short = cat(ftyp(), box("free", new Uint8Array(8), 4));
    expect(await heifMetaReachable(short.length, reader(short))).toBe(false);
    const none = cat(ftyp(), box("free", new Uint8Array(8)));
    expect(await heifMetaReachable(none.length, reader(none))).toBe(false);
    const many = cat(ftyp(), ...Array.from({ length: 300 }, () => box("free", new Uint8Array(8))), box("meta", new Uint8Array(8)));
    expect(await heifMetaReachable(many.length, reader(many))).toBe(false);
  });
});

describe("a web upload's place", () => {
  // exifr reads a File through FileReader, which node lacks: the browser's behaviour, from Blob.arrayBuffer
  beforeAll(() => {
    vi.stubGlobal("FileReader", class {
      result: ArrayBuffer | null = null; onload?: (e: unknown) => void; onloadend?: (e: unknown) => void; onerror?: (e: unknown) => void;
      readAsArrayBuffer(b: Blob) { b.arrayBuffer().then((r) => { this.result = r; this.onload?.({ target: this }); this.onloadend?.({ target: this }); }, (e) => this.onerror?.(e)); }
    });
  });

  it("a JPEG read to the end without a place: noted as read, so a share without places may give its original", async () => {
    const m = await readMeta(file(jpeg({ DateTimeOriginal: "2024:05:01 14:03:09" }), "a.jpg", "image/jpeg"));
    expect(m.gps).toBeUndefined();
    expect(m.gps_read).toBe(true);
    expect(origFor(m, false, "image")).toBe(1);
  });

  it("a JPEG with an XMP packet (a place there exifr doesn't read): not noted as read, so no original without places", async () => {
    const j = jpeg({ DateTimeOriginal: "2024:05:01 14:03:09" });
    const m = await readMeta(file(withXmp(j), "a.jpg", "image/jpeg"));
    expect(m.gps).toBeUndefined();
    expect(m.gps_read).toBeUndefined();
    expect(m.capture_ts).toBe((await readMeta(file(j, "a.jpg", "image/jpeg"))).capture_ts); // its EXIF still read
    expect(origFor(m, false, "image")).toBe(0);
  });

  it("a JPEG whose EXIF exifr couldn't read through (its errors are silent): not noted as read", async () => {
    const j = jpeg();
    j[2 + 4 + 6 + 8] = 0xff; j[2 + 4 + 6 + 9] = 0xff; // IFD0 says 65535 entries, past the segment's end
    const m = await readMeta(file(j, "a.jpg", "image/jpeg"));
    expect(m.gps_read).toBeUndefined();
    expect(origFor(m, false, "image")).toBe(0);
  });

  it("WebP and PNG aren't read for a place here: not noted, so without places they go without their original", async () => {
    for (const [b, name, type] of [[webp(), "a.webp", "image/webp"], [png(), "a.png", "image/png"]] as const) {
      const m = await readMeta(file(b, name, type));
      expect(m.gps_read, name).toBeUndefined();
      expect(origFor(m, false, "image"), name).toBe(0);
      expect(origFor(m, true, "image"), name).toBe(1);
    }
    // a JPEG named .webp is still a JPEG: what the bytes say counts
    expect((await readMeta(file(jpeg(), "a.webp", "image/webp"))).gps_read).toBe(true);
  });

  it("a JPEG's place is read, also when its EXIF comes after large segments (past exifr's first chunk)", async () => {
    const zurich = { lat: 47.37, lon: 8.54 };
    for (const before of [[], [appSegment(0xe2, new Uint8Array(30000)), appSegment(0xe2, new Uint8Array(30000)), appSegment(0xe2, new Uint8Array(30000))]]) {
      const m = await readMeta(file(jpeg({ DateTimeOriginal: "2024:05:01 14:03:09" }, { gps: zurich, before }), "a.jpg", "image/jpeg"));
      expect(m.gps?.lat).toBeCloseTo(zurich.lat, 4);
      expect(m.gps?.lon).toBeCloseTo(zurich.lon, 4);
      expect(origFor(m, false, "image")).toBe(0);
      expect(m.capture_ts).toBe(Date.UTC(2024, 4, 1, 14, 3, 9) + new Date(2024, 4, 1, 14, 3, 9).getTimezoneOffset() * 60_000);
    }
  });

  it("a JPEG with more than one EXIF block (a place in a later one isn't read): not noted as read", async () => {
    for (const j of [jpeg({}, { after: [exifSegment({}, { lat: 47.37, lon: 8.54 })] }), cat(jpeg(), jpeg({}, { gps: { lat: 47.37, lon: 8.54 } }))]) {
      const m = await readMeta(file(j, "a.jpg", "image/jpeg"));
      expect(m.gps).toBeUndefined();
      expect(m.gps_read).toBeUndefined();
      expect(origFor(m, false, "image")).toBe(0);
    }
  });

  it("a JPEG whose GPS block exifr couldn't read (it drops that error): not noted as read, so no original without places", async () => {
    const zurich = { lat: 47.37, lon: 8.54 };
    const broken = (how: "type" | "offset") => {
      const j = jpeg({}, { gps: zurich });
      // the GPS IFD: 4 entries, the first GPSLatitudeRef (tag 1, type 2)
      const at = j.findIndex((_, i) => j[i] === 4 && j[i + 1] === 0 && j[i + 2] === 1 && j[i + 3] === 0 && j[i + 4] === 2 && j[i + 5] === 0);
      if (how === "type") { j[at + 4] = 0x7f; } // a value type that doesn't exist, before the coordinates
      else { j[at + 2 + 12 + 8] = 0xf0; j[at + 2 + 12 + 9] = 0xff; } // GPSLatitude's values far outside the segment
      return j;
    };
    for (const how of ["type", "offset"] as const) {
      const m = await readMeta(file(broken(how), "a.jpg", "image/jpeg"));
      expect(m.gps, how).toBeUndefined();
      expect(m.gps_read, how).toBeUndefined();
      expect(origFor(m, false, "image"), how).toBe(0);
    }
  });

  // a TIFF structure (little-endian) of IFDs given as lists of [tag, type, count, 4-byte value]; `gpsIn`: the index of
  // the IFD that points to a GPS block with a place; as a TIFF file, or as a JPEG's EXIF segment
  const le16 = (n: number) => new Uint8Array([n & 255, n >> 8]);
  const le32 = (n: number) => new Uint8Array([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]);
  const tiffOf = (ifds: number, gpsIn: number | null, extra: [number, number, number, number][] = []) => {
    const ifdSize = (n: number) => 2 + n * 12 + 4;
    const entries = Array.from({ length: ifds }, (_, i) => [[0x0112, 3, 1, 1] as [number, number, number, number], ...(i === 0 ? extra : []), ...(i === gpsIn ? [[0x8825, 4, 1, 0] as [number, number, number, number]] : [])]);
    let off = 8;
    const at = entries.map((e) => { const a = off; off += ifdSize(e.length); return a; });
    const gpsAt = off;
    const rational3 = (v: number) => cat(le32(Math.floor(v)), le32(1), le32(Math.round((v % 1) * 60)), le32(1), le32(0), le32(1));
    const gpsEntries = [[1, 2, 2, 0x4e], [2, 5, 3, gpsAt + ifdSize(4)], [3, 2, 2, 0x45], [4, 5, 3, gpsAt + ifdSize(4) + 24]];
    const ifd = (list: number[][], next: number) => cat(le16(list.length), ...list.sort((a, b) => a[0] - b[0]).map(([t, ty, c, v]) => cat(le16(t), le16(ty), le32(c), le32(t === 0x8825 ? gpsAt : v))), le32(next));
    const gps = gpsIn === null ? new Uint8Array(0) : cat(ifd(gpsEntries, 0), rational3(47.5), rational3(8.5));
    return cat(enc("II"), le16(42), le32(8), ...entries.map((e, i) => ifd(e, i + 1 < ifds ? at[i + 1] : 0)), gps);
  };
  const inJpeg = (t: Uint8Array) => cat(new Uint8Array([0xff, 0xd8]), appSegment(0xe1, cat(enc("Exif\0\0"), t)), new Uint8Array([0xff, 0xda, 0, 4, 1, 2, 3, 4, 5, 0xff, 0xd9]));

  it("a GPS block pointed to from a later IFD (a TIFF's further page, a JPEG's thumbnail IFD), which exifr never reads: not noted as read", async () => {
    // exifr reads IFD0's pointer
    const first = await readMeta(file(tiffOf(1, 0), "a.tif", "image/tiff"));
    expect(first.gps?.lat).toBeCloseTo(47.5, 4);
    // single pages, or more without a GPS pointer: noted as read
    for (const t of [tiffOf(1, null), tiffOf(3, null)]) {
      expect((await readMeta(file(t, "a.tif", "image/tiff"))).gps_read).toBe(true);
      expect((await readMeta(file(inJpeg(t), "a.jpg", "image/jpeg"))).gps_read).toBe(true);
    }
    // the place only behind IFD1's or IFD2's pointer: exifr doesn't find it, and the file isn't noted as read
    for (const t of [tiffOf(2, 1), tiffOf(3, 2)]) {
      for (const f of [file(t, "a.tif", "image/tiff"), file(inJpeg(t), "a.jpg", "image/jpeg")]) {
        const m = await readMeta(f);
        expect(m.gps, f.name).toBeUndefined();
        expect(m.gps_read, f.name).toBeUndefined();
        expect(origFor(m, false, "image"), f.name).toBe(0);
      }
    }
    // sub-IFDs, which exifr doesn't follow either
    expect((await readMeta(file(tiffOf(1, null, [[0x014a, 4, 1, 8]]), "a.tif", "image/tiff"))).gps_read).toBeUndefined();
  });

  it("the IFD chain: walked to its end, anything it can't walk counts as a GPS block not read", async () => {
    const r = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
    const one = tiffOf(1, null);
    expect(await laterIfdGps(0, one.length, r(one))).toBe(false);
    expect(await laterIfdGps(0, one.length, r(tiffOf(2, 1)))).toBe(true);
    const loop = tiffOf(2, null);
    loop.set(le32(8), 8 + 18 + 2 + 12); // IFD1's next points back to IFD0
    expect(await laterIfdGps(0, loop.length, r(loop))).toBe(true);
    expect(await laterIfdGps(0, 20, r(one))).toBe(true); // past the end
    expect(await laterIfdGps(0, 8, r(cat(enc("XX"), new Uint8Array(6))))).toBe(true);
    // IFD0's own GPS pointer: read by exifr; counted only when asked (the reader found no place behind it)
    const own = tiffOf(1, 0);
    expect(await laterIfdGps(0, own.length, r(own))).toBe(false);
    expect(await laterIfdGps(0, own.length, r(own), true)).toBe(true);
  });

  it("a GPS pointer inside the Exif IFD (exifr doesn't follow it) counts as not read; an Exif IFD without one doesn't", async () => {
    const r = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
    // IFD0 at 8 (Orientation, ExifIFD -> 38), no next; the Exif IFD at 38 with one entry
    const exifIfd = (tag: number) => cat(enc("II"), le16(42), le32(8), le16(2), le16(0x0112), le16(3), le32(1), le32(1), le16(0x8769), le16(4), le32(1), le32(38), le32(0),
      le16(1), le16(tag), le16(4), le32(1), le32(0), le32(0));
    const plain = exifIfd(0x9208), gps = exifIfd(0x8825);
    expect(await laterIfdGps(0, plain.length, r(plain))).toBe(false);
    expect(await laterIfdGps(0, gps.length, r(gps))).toBe(true);
    const m = await readMeta(file(inJpeg(gps), "a.jpg", "image/jpeg"));
    expect(m.gps_read).toBeUndefined();
    // an Exif IFD pointer out of bounds: not known
    const out = exifIfd(0x9208); out.set(le32(5000), 8 + 2 + 12 + 8);
    expect(await laterIfdGps(0, out.length, r(out))).toBe(true);
  });

  it("exifr, as the upload asks it, keeps IFD0's pointer to the GPS block, so a GPS block without a place is seen", async () => {
    const { default: exifr } = await import("exifr/dist/full.esm.mjs");
    const withGps = await exifr.parse(file(jpeg({}, { gps: { lat: 47.37, lon: 8.54 } }), "a.jpg", "image/jpeg"), EXIF_OPTIONS);
    expect(typeof withGps?.GpsIFD).toBe("number");
    const without = await exifr.parse(file(jpeg({ DateTimeOriginal: "2024:05:01 14:03:09" }), "a.jpg", "image/jpeg"), EXIF_OPTIONS);
    expect(without?.GpsIFD).toBeUndefined();
  });

  // a HEIF with one Exif item (in the mdat, one extent) holding `tiff`; iloc version 0 or 1
  const heifWith = (tiff: Uint8Array, o: { extents?: number; v?: 0 | 1 } = {}) => {
    const payload = cat(be32(0), tiff);
    const infe = box("infe", cat(new Uint8Array([2, 0, 0, 0]), new Uint8Array([0, 1]), new Uint8Array([0, 0]), enc("Exif")));
    const iinf = box("iinf", cat(new Uint8Array([0, 0, 0, 0]), new Uint8Array([0, 1]), infe));
    const v = o.v ?? 0, n = o.extents ?? 1;
    const ilocLen = 8 + 4 + 2 + 2 + 2 + (v ? 2 : 0) + 2 + 2 + n * 8;
    const head = cat(ftyp("heic", "mif1", "heic"));
    const metaLen = 8 + 4 + iinf.length + ilocLen;
    const dataAt = head.length + metaLen + 8;
    const ext = Array.from({ length: n }, (_, i) => cat(be32(dataAt + (i ? 4 : 0)), be32(i ? payload.length - 4 : payload.length)));
    const iloc = box("iloc", cat(new Uint8Array([v, 0, 0, 0]), new Uint8Array([0x44, 0x00]), new Uint8Array([0, 1]), new Uint8Array([0, 1]), v ? new Uint8Array([0, 0]) : new Uint8Array(0), new Uint8Array([0, 0]), new Uint8Array([0, n]), ...ext));
    return cat(head, box("meta", cat(new Uint8Array(4), iinf, iloc)), box("mdat", payload));
  };

  it("a HEIC's Exif item is found through iinf and iloc, and a GPS block behind a later IFD there counts as not read", async () => {
    const r = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
    for (const v of [0, 1] as const) {
      const one = heifWith(tiffOf(1, null), { v });
      const t = await heifExifTiff(one.length, r(one));
      expect(t && one.subarray(t.base, t.base + 4), `iloc v${v}`).toEqual(cat(enc("II"), le16(42)));
      expect(await exifMayPointElsewhere("heic", one.length, r(one), {})).toBe(false);
      const later = heifWith(tiffOf(2, 1), { v });
      expect(await exifMayPointElsewhere("heic", later.length, r(later), {})).toBe(true);
    }
    // two extents (exifr reads only the first), no meta box at all: not known
    const two = heifWith(tiffOf(1, null), { extents: 2 });
    expect(await heifExifTiff(two.length, r(two))).toBeUndefined();
    const none = cat(ftyp(), box("mdat", new Uint8Array(20)));
    expect(await exifMayPointElsewhere("heic", none.length, r(none), {})).toBe(true);
    // a HEIF whose items hold no Exif: nothing to point elsewhere
    const noExif = cat(ftyp(), box("meta", cat(new Uint8Array(4), box("iinf", cat(new Uint8Array(4), new Uint8Array([0, 0]))))));
    expect(await heifExifTiff(noExif.length, r(noExif))).toBeNull();
  });

  it("what else a photo's file holds: only the image, or the image and the cut-out video, count as clean", async () => {
    const r = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
    const { mp4 } = await import("./motion/fixtures");
    const video = mp4(500);
    const j = jpeg();
    const clean = (b: Uint8Array, v: { offset: number; length: number } | null) => onlyImageAnd(b.length, r(b), v);
    expect(await clean(j, null)).toBe(true);
    // scan data with stuffed FF 00 and restart markers, and a second scan (a progressive JPEG)
    const scan2 = cat(j.subarray(0, j.length - 2), new Uint8Array([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]), new Uint8Array([0xff, 0xc4, 0, 4, 0, 0]), new Uint8Array([0xff, 0xda, 0, 2, 7, 8, 0xff, 0xd9]));
    expect(await clean(scan2, null)).toBe(true);
    // anything after the end: an MP4 nobody found, a few stray bytes, a cut-short file
    expect(await clean(cat(j, video), null)).toBe(false);
    expect(await clean(cat(j, enc("x")), null)).toBe(false);
    expect(await clean(j.subarray(0, j.length - 1), null)).toBe(false);
    // the video right after the image, after zero padding or Samsung's marker: clean; a trailer after it: not
    expect(await clean(cat(j, video), { offset: j.length, length: video.length })).toBe(true);
    expect(await clean(cat(j, new Uint8Array(16), video), { offset: j.length + 16, length: video.length })).toBe(true);
    expect(await clean(cat(j, enc("MotionPhoto_Data"), video), { offset: j.length + 16, length: video.length })).toBe(true);
    expect(await clean(cat(j, enc("MotionPhoto_Data"), video, enc("SEFHxxxxSEFT")), { offset: j.length + 16, length: video.length })).toBe(false);
    expect(await clean(cat(j, enc("something else"), video), { offset: j.length + 14, length: video.length })).toBe(false);
    // HEIF: its own boxes; a video in an mpvd box after them; another box after them
    const h = cat(ftyp(), box("meta", new Uint8Array(8)), box("mdat", new Uint8Array(30)));
    expect(await clean(h, null)).toBe(true);
    const mpvd = box("mpvd", video);
    expect(await clean(cat(h, mpvd), { offset: h.length + 8, length: video.length })).toBe(true);
    expect(await clean(cat(h, mpvd), null)).toBe(false);
    expect(await clean(cat(h, box("uuid", new Uint8Array(20))), null)).toBe(false);
    // formats it can't tell: not clean
    expect(await clean(png(), null)).toBe(false);
  });

  it("walks long scan data full of stuffed FF bytes quickly, across its read windows, and gives up at a deadline", async () => {
    const r = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
    const j = jpeg();
    const data = new Uint8Array(3 * 1024 * 1024 + 1); // odd: pairs fall across the 1 MiB windows
    for (let i = 1; i + 1 < data.length; i += 2) { data[i] = 0xff; data[i + 1] = i % 6 === 1 ? 0xd3 : 0; }
    const big = cat(j.subarray(0, j.length - 2), data.subarray(0, data.length - 1), new Uint8Array([0xff, 0xd9]));
    const t0 = Date.now();
    expect(await onlyImageAnd(big.length, r(big), null)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    // a look that doesn't answer in time counts as not clean
    expect(await within(new Promise<boolean>(() => {}), 20, false)).toBe(false);
    expect(await within(Promise.resolve(true), 1000, false)).toBe(true);
  });

  it("a HEIC whose box walk would never end is not given to exifr: the upload goes on, without EXIF and not noted as read", async () => {
    const crafted = cat(ftyp("heic", "mif1", "heic"), box("free", new Uint8Array(8), 0), box("meta", new Uint8Array(8)));
    const m = await readMeta(file(crafted, "x.heic", "image/heic"));
    expect(m.gps_read).toBeUndefined();
    expect(m.make).toBeUndefined();
  }, 5000);
});
