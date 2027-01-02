import { describe, expect, it } from "vitest";
import { locationInMoov, parseIso6709, videoLocation } from "./videoLocation";

const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const u32 = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const box = (t: string | Uint8Array, ...p: Uint8Array[]) => { const body = cat(...p); return cat(u32(8 + body.length), typeof t === "string" ? enc(t) : t, body); };
const bigBox = (t: string, body: Uint8Array) => cat(u32(1), enc(t), u32(0), u32(16 + body.length), body);
const utf8 = (s: string) => new TextEncoder().encode(s);

// Android and most cameras: moov/udta/©xyz
const xyz = (iso: string) => { const b = utf8(iso); return box(cat(new Uint8Array([0xa9]), enc("xyz")), new Uint8Array([b.length >> 8, b.length & 255, 0x15, 0xc7]), b); };
// iPhone: moov/meta (hdlr, keys, ilst)
const appleMeta = (iso: string) => {
  const key = (name: string) => cat(u32(8 + name.length), enc("mdta"), utf8(name));
  const keys = box("keys", u32(0), u32(2), key("com.apple.quicktime.make"), key("com.apple.quicktime.location.ISO6709"));
  const data = (v: string) => box("data", u32(1), u32(0), utf8(v));
  const ilst = box("ilst", box(u32(1), data("Apple")), box(u32(2), data(iso)));
  return box("meta", box("hdlr", u32(0), u32(0), enc("mdta"), new Uint8Array(12)), keys, ilst);
};
const file = (...p: Uint8Array[]) => cat(...p);
const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
const at = (b: Uint8Array) => videoLocation(b.length, reader(b));

describe("where a video was filmed", () => {
  it("reads ISO 6709 strictly", () => {
    expect(parseIso6709("+47.3769+008.5417+408.000/")).toEqual({ lat: 47.3769, lon: 8.5417 });
    expect(parseIso6709("-33.9249+018.4241/")).toEqual({ lat: -33.9249, lon: 18.4241 });
    expect(parseIso6709("+00.0000+000.0000/")).toBeNull();
    expect(parseIso6709("+91.0+008.0/")).toBeNull();
    expect(parseIso6709("+47.0+181.0/")).toBeNull();
    expect(parseIso6709("Zurich")).toBeNull();
  });

  it("finds ©xyz with the moov box at the start or at the end", async () => {
    const moov = box("moov", box("mvhd", new Uint8Array(100)), box("udta", xyz("+48.8584+002.2945/")));
    const mdat = box("mdat", new Uint8Array(5000));
    expect(await at(file(box("ftyp", enc("isom")), moov, mdat))).toEqual({ lat: 48.8584, lon: 2.2945 });
    expect(await at(file(box("ftyp", enc("isom")), mdat, moov))).toEqual({ lat: 48.8584, lon: 2.2945 });
  });

  it("finds the iPhone's location key", async () => {
    const moov = box("moov", box("mvhd", new Uint8Array(100)), appleMeta("+51.5007-000.1246+012.000/"));
    expect(await at(file(box("ftyp", enc("qt  ")), box("wide"), box("mdat", new Uint8Array(100)), moov))).toEqual({ lat: 51.5007, lon: -0.1246 });
  });

  it("finds the location key in a meta box inside udta too (ffmpeg and other tools)", async () => {
    const moov = box("moov", box("mvhd", new Uint8Array(100)), box("udta", appleMeta("+51.5007-000.1246/")));
    expect(await at(file(box("ftyp", enc("qt  ")), box("mdat", new Uint8Array(100)), moov))).toEqual({ lat: 51.5007, lon: -0.1246 });
  });

  it("walks past boxes with 64-bit sizes", async () => {
    const moov = box("moov", box("udta", xyz("+47.0502+008.3093/")));
    expect(await at(file(box("ftyp", enc("isom")), bigBox("mdat", new Uint8Array(300)), moov))).toEqual({ lat: 47.0502, lon: 8.3093 });
  });

  it("none only for a file read through: every top-level box walked, the moov box read whole", async () => {
    expect(await at(file(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(10)))))).toBeNull();
    expect(await at(file(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(10))), box("free"), box("mdat", new Uint8Array(50))))).toBeNull();
    // not known: no moov box at all, a broken header, a box past the end, bytes left over, two moov boxes
    expect(await at(new Uint8Array(0))).toBeUndefined();
    expect(await at(file(box("ftyp", enc("isom")), box("mdat", new Uint8Array(50))))).toBeUndefined();
    expect(await at(cat(u32(4), enc("moov")))).toBeUndefined(); // size smaller than the header
    expect(await at(cat(u32(1000), enc("ftyp"), new Uint8Array(10)))).toBeUndefined(); // past the end
    expect(await at(file(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(10))), new Uint8Array(5)))).toBeUndefined();
    expect(await at(file(box("ftyp", enc("isom")), box("moov"), box("moov", box("udta", xyz("+47.0+008.0/")))))).toBeUndefined();
    // a moov box too large to read, or one the file gives fewer bytes of than it says
    const MB = 1024 * 1024;
    const huge = cat(box("ftyp", enc("isom")), u32(33 * MB + 8), enc("moov"));
    expect(await videoLocation(huge.length - 8 + 33 * MB + 8, async (o, n) => huge.slice(o, o + n))).toBeUndefined();
    const moov = file(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(100))));
    expect(await videoLocation(moov.length, async (o, n) => moov.slice(o, Math.min(o + n, moov.length - 10)))).toBeUndefined();
    expect(locationInMoov(cat(u32(1), enc("udta")))).toBeNull();
    for (let i = 0; i < 300; i++) {
      const junk = Uint8Array.from({ length: 64 + (i % 50) }, (_, j) => (i * 31 + j * 17) & 255);
      await at(junk);
      locationInMoov(junk);
    }
  });

  // a track: its handler, and the sample entries in its stsd
  const trak = (handler: string, ...entries: Uint8Array[]) =>
    box("trak", box("mdia", box("hdlr", u32(0), u32(0), enc(handler), new Uint8Array(12)), box("minf", box("stbl", box("stsd", u32(0), u32(entries.length), ...entries)))));
  const entry = (t: string, body = new Uint8Array(8)) => box(t, body);
  const mdtaKey = (name: string) => cat(u32(8 + name.length), enc("mdta"), utf8(name));
  const mp4With = (...moovParts: Uint8Array[]) => file(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(100)), ...moovParts), box("mdat", new Uint8Array(100)));

  it("not known when a place may sit where it isn't read: other tracks, XMP, a location that doesn't parse, other boxes", async () => {
    // pictures, sound, timecodes; an Apple metadata track (its keys in moov); a Pixel motion photo's own track: none
    expect(await at(mp4With(trak("vide", entry("avc1")), trak("soun", entry("mp4a")), trak("tmcd", entry("tmcd"))))).toBeNull();
    const appleKeys = box("keys", u32(0), u32(1), mdtaKey("com.apple.quicktime.video-orientation"));
    expect(await at(mp4With(trak("vide", entry("hvc1")), trak("meta", entry("mebx", cat(new Uint8Array(8), appleKeys)))))).toBeNull();
    expect(await at(mp4With(trak("vide", entry("avc1")), trak("meta", entry("mett", cat(new Uint8Array(8), utf8("\0application/microvideo-meta-stream\0"))))))).toBeNull();
    // a GPS track (GoPro, DJI, camm), subtitles, another timed metadata track, a track without a handler
    for (const t of [trak("meta", entry("gpmd")), trak("meta", entry("djmd")), trak("camm", entry("camm")), trak("sbtl", entry("tx3g")), trak("text", entry("text")), trak("meta", entry("mett", utf8("application/other"))), trak("meta"), box("trak", box("mdia"))]) {
      expect(await at(mp4With(trak("vide", entry("avc1")), t))).toBeUndefined();
    }
    // an Apple metadata track whose keys name a location, a location in a track's own udta, a ©xyz or ISO 6709 key
    // that doesn't parse, a 3GPP loci box, an XMP packet in udta
    const locKeys = box("keys", u32(0), u32(1), mdtaKey("com.apple.quicktime.location.ISO6709"));
    expect(await at(mp4With(trak("meta", entry("mebx", cat(new Uint8Array(8), locKeys)))))).toBeUndefined();
    expect(await at(mp4With(box("trak", box("udta", xyz("+47.3769+008.5417/")), box("mdia", box("hdlr", u32(0), u32(0), enc("vide"), new Uint8Array(12))))))).toBeUndefined();
    expect(await at(mp4With(box("udta", xyz("somewhere"))))).toBeUndefined();
    expect(await at(mp4With(appleMeta("+00.0000+000.0000/")))).toBeUndefined();
    expect(await at(mp4With(box("udta", box("loci", new Uint8Array(20)))))).toBeUndefined();
    expect(await at(mp4With(box("udta", box("XMP_", utf8('<x:xmpmeta><rdf:Description exif:GPSLatitude="47,22.5N"/></x:xmpmeta>')))))).toBeUndefined();
    // a maker's own box in moov or udta (Canon's uuid, a dashcam's "gps ", Nikon's NCTG), an XMP packet in UTF-16
    const le16 = (m: string) => Uint8Array.from([...m].flatMap((c) => [c.charCodeAt(0), 0]));
    for (const [name, v] of [["moov/uuid", mp4With(box("uuid", new Uint8Array(16), enc("CMT4"), new Uint8Array(40)))], ["moov/gps ", mp4With(box("gps ", new Uint8Array(40)))],
      ["udta/NCTG", mp4With(box("udta", box("NCTG", new Uint8Array(40))))], ["UTF-16 XMP", mp4With(box("udta", box("\u00a9too", new Uint8Array(4)), box("free", le16("<x:xmpmeta xmlns:x='adobe:ns:meta/'>"))))],
      ["trak/uuid", mp4With(box("trak", box("uuid", new Uint8Array(30)), box("mdia", box("hdlr", u32(0), u32(0), enc("vide"), new Uint8Array(12)))))]] as const) {
      expect(await at(v), name).toBeUndefined();
    }
    // plain boxes of the kinds phones write: an encoder tag, an iTunes-style meta with one, a QuickTime meta
    const mdir = box("meta", u32(0), box("hdlr", u32(0), u32(0), enc("mdir"), new Uint8Array(12)), box("ilst", box(cat(new Uint8Array([0xa9]), enc("too")), box("data", u32(1), u32(0), utf8("Lavf")))));
    const qtKeys = box("keys", u32(0), u32(1), mdtaKey("com.apple.quicktime.make"));
    const qtMeta = box("meta", box("hdlr", u32(0), u32(0), enc("mdta"), new Uint8Array(12)), qtKeys, box("ilst", box(u32(1), box("data", u32(1), u32(0), utf8("Apple")))));
    expect(await at(mp4With(box("udta", box(cat(new Uint8Array([0xa9]), enc("too")), utf8("x")), mdir), qtMeta, trak("vide", entry("avc1"))))).toBeNull();
    // a top-level box of another kind: an XMP uuid box, a top-level meta, a movie fragment, a maker's own
    for (const t of ["uuid", "meta", "udta", "moof", "SEFT"]) {
      expect(await at(file(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(100))), box(t, new Uint8Array(30)))), t).toBeUndefined();
    }
  });
});
