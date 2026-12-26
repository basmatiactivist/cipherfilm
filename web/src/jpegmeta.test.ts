// @ts-nocheck (exifr's full build has loose types; vitest only)
import { describe, expect, it } from "vitest";
import exifr from "exifr/dist/full.esm.mjs";
import { withExif } from "./edit/exif";
import { hasJpegMeta, stripJpegMeta } from "./jpegmeta";

const jfif = [0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
const scan = [0xff, 0xda, 0, 4, 1, 2, 3, 4, 5, 0xff, 0xd9];
const jpeg = (...segs: number[][]) => new Uint8Array([0xff, 0xd8, ...segs.flat(), ...scan]);
const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];

describe("thumbnails and previews carry no metadata (docs/SHARING.md §3.6)", () => {
  it("a JPEG with a place and a date in its EXIF has neither after", async () => {
    const withPlace = withExif(jpeg(jfif), { ts: Date.UTC(2024, 0, 2), gps: { lat: 47.37, lon: 8.54 } });
    expect((await exifr.gps(withPlace)).latitude).toBeCloseTo(47.37, 3); // the test's input does have it
    const out = stripJpegMeta(withPlace);
    expect(hasJpegMeta(out)).toBe(false);
    expect(await exifr.gps(out)).toBeUndefined();
    expect(await exifr.parse(out)).toBeUndefined();
    expect([...out.subarray(out.length - scan.length)]).toEqual(scan); // the picture stays
    expect([...out.subarray(2, 2 + jfif.length)]).toEqual(jfif);
  });
  it("drops XMP, ICC, IPTC and comments too", () => {
    const xmp = seg(0xe1, [...new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>")]);
    const icc = seg(0xe2, [1, 2, 3]);
    const iptc = seg(0xed, [4, 5]);
    const com = seg(0xfe, [...new TextEncoder().encode("Zurich")]);
    const dqt = seg(0xdb, [0, 1, 1, 1]);
    const out = stripJpegMeta(jpeg(jfif, xmp, icc, dqt, iptc, com));
    expect([...out]).toEqual([...jpeg(jfif, dqt)]);
  });
  it("leaves a clean JPEG and anything that isn't one as it is", () => {
    const clean = jpeg(jfif);
    expect(stripJpegMeta(clean)).toBe(clean);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    expect(stripJpegMeta(png)).toBe(png);
    const cut = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x10, 0x00, 1]);
    expect(stripJpegMeta(cut)).toBe(cut);
  });
});
