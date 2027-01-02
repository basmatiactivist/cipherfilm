import { describe, expect, it } from "vitest";
import { heifExifrBounded } from "./heifBoxes";

// Synthetic box chains only, built here.
const enc = (s: string) => new TextEncoder().encode(s);
const be32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const box = (kind: string, body: Uint8Array, len = 8 + body.length) => cat(be32(len), enc(kind), body);
const full = (kind: string, ...body: Uint8Array[]) => box(kind, cat(be32(0), ...body));
const ftyp = box("ftyp", cat(enc("heic"), be32(0), enc("mif1"), enc("heic")));
const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
const bounded = (b: Uint8Array) => heifExifrBounded(b.length, reader(b));

describe("exifr's HEIF sub-box walk, checked first", () => {
  it("passes a HEIC laid out as cameras write it", async () => {
    const meta = full("meta", full("hdlr", new Uint8Array(20)), full("pitm", new Uint8Array(2)),
      full("iinf", new Uint8Array(2), full("infe", new Uint8Array(4), enc("Exif"), new Uint8Array(1))),
      full("iloc", new Uint8Array(12)), box("iprp", box("ipco", box("ispe", new Uint8Array(12)))), full("iref", new Uint8Array(8)));
    const f = cat(ftyp, meta, box("mdat", new Uint8Array(5000)));
    expect(await bounded(f)).toBe(true);
    // an mdat of length 0 runs to the end
    expect(await bounded(cat(ftyp, meta, box("mdat", new Uint8Array(100), 0)))).toBe(true);
  });

  it("refuses a file whose sub-box walk from meta runs through tiny boxes to the end", async () => {
    const tiny = new Uint8Array(4 * 100_000);
    for (let i = 0; i < tiny.length; i += 4) tiny[i + 3] = 4; // boxes of length 4
    const f = cat(ftyp, full("meta", full("hdlr", new Uint8Array(20))), tiny);
    expect(await bounded(f)).toBe(false);
  });

  it("refuses a 64-bit length that moves the walk back, as exifr reads it", async () => {
    // hi | lo = 0xfffffff0, a negative signed 32-bit number: exifr would walk back and forth for ever
    const back = cat(be32(1), enc("free"), be32(0), be32(0xfffffff0));
    const f = cat(ftyp, full("meta", full("hdlr", new Uint8Array(20))), back, new Uint8Array(32));
    expect(await bounded(f)).toBe(false);
  });

  it("refuses a top-level walk that doesn't reach meta", async () => {
    expect(await bounded(cat(ftyp, box("free", new Uint8Array(8), 0), full("meta")))).toBe(false);
    expect(await bounded(cat(ftyp, box("free", new Uint8Array(8))))).toBe(false);
  });
});
