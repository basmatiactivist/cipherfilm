import { beforeAll, describe, expect, it, vi } from "vitest";
import { readMeta } from "./media";
import { appSegment, exifSegment, jpeg } from "./places/testFiles";
import { gpsFromTags, heifMetaReachable, imageFormat, mayHoldXmp, scanFile, XmpScan, XMP_SCAN_MAX } from "./places/fileLocation";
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

  it("a HEIC whose box walk would never end is not given to exifr: the upload goes on, without EXIF and not noted as read", async () => {
    const crafted = cat(ftyp("heic", "mif1", "heic"), box("free", new Uint8Array(8), 0), box("meta", new Uint8Array(8)));
    const m = await readMeta(file(crafted, "x.heic", "image/heic"));
    expect(m.gps_read).toBeUndefined();
    expect(m.make).toBeUndefined();
  }, 5000);
});
