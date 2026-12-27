import { describe, expect, it } from "vitest";
import { mp4, sttsEntries, type Sample } from "./mp4";

/** The boxes in a part of the file: type, start of its contents, end. */
function boxes(b: Uint8Array, from = 0, to = b.length): { type: string; start: number; end: number }[] {
  const dv = new DataView(b.buffer, b.byteOffset);
  const out = [];
  for (let o = from; o < to;) {
    const size = dv.getUint32(o);
    expect(size).toBeGreaterThanOrEqual(8);
    out.push({ type: new TextDecoder().decode(b.subarray(o + 4, o + 8)), start: o + 8, end: o + size });
    o += size;
    expect(o).toBeLessThanOrEqual(to);
  }
  return out;
}
const find = (b: Uint8Array, path: string[]): { start: number; end: number } => {
  let range = { start: 0, end: b.length };
  for (const t of path) {
    // stsd's entries and the full boxes start after their version and count
    const skip = t === "avc1" ? 8 : 0;
    const got = boxes(b, range.start + skip, range.end).find((x) => x.type === t);
    if (!got) throw new Error(`no ${t}`);
    range = got;
  }
  return range;
};

const AVCC = new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80]);
const sample = (n: number, key = true): Sample => ({ data: new Uint8Array(n).fill(n & 255), dur: 500_000, key });

describe("mp4", () => {
  it("runs time-to-sample entries together", () => {
    expect(sttsEntries([500, 500, 500])).toEqual([[3, 500]]);
    expect(sttsEntries([500, 250, 250, 500])).toEqual([[1, 500], [2, 250], [1, 500]]);
    expect(sttsEntries([])).toEqual([]);
  });

  it("writes ftyp, moov and mdat, the chunk offset pointing at the first frame", () => {
    const s = [sample(100), sample(37, false), sample(55)];
    const f = mp4(s, 1088, 1088, AVCC);
    expect(boxes(f).map((x) => x.type)).toEqual(["ftyp", "moov", "mdat"]);
    const dv = new DataView(f.buffer);
    const stco = find(f, ["moov", "trak", "mdia", "minf", "stbl", "stco"]);
    const offset = dv.getUint32(stco.start + 8);
    expect(f.subarray(offset, offset + 100)).toEqual(s[0].data);
    expect(f.subarray(offset + 100, offset + 137)).toEqual(s[1].data);
    expect(f.length).toBe(offset + 192);
    // sizes, key frames, durations, the track's length
    const stsz = find(f, ["moov", "trak", "mdia", "minf", "stbl", "stsz"]);
    expect([dv.getUint32(stsz.start + 8), dv.getUint32(stsz.start + 12), dv.getUint32(stsz.start + 16), dv.getUint32(stsz.start + 20)]).toEqual([3, 100, 37, 55]);
    const stss = find(f, ["moov", "trak", "mdia", "minf", "stbl", "stss"]);
    expect([dv.getUint32(stss.start + 4), dv.getUint32(stss.start + 8), dv.getUint32(stss.start + 12)]).toEqual([2, 1, 3]);
    const stts = find(f, ["moov", "trak", "mdia", "minf", "stbl", "stts"]);
    expect([dv.getUint32(stts.start + 4), dv.getUint32(stts.start + 8), dv.getUint32(stts.start + 12)]).toEqual([1, 3, 500]);
    const mvhd = find(f, ["moov", "mvhd"]);
    expect([dv.getUint32(mvhd.start + 12), dv.getUint32(mvhd.start + 16)]).toEqual([1000, 1500]);
    const tkhd = find(f, ["moov", "trak", "tkhd"]);
    expect([dv.getUint32(tkhd.start + 76) / 65536, dv.getUint32(tkhd.start + 80) / 65536]).toEqual([1088, 1088]);
    // the sample entry carries the size and the encoder's configuration as it is
    const avc1 = find(f, ["moov", "trak", "mdia", "minf", "stbl", "stsd", "avc1"]);
    expect([dv.getUint16(avc1.start + 24), dv.getUint16(avc1.start + 26)]).toEqual([1088, 1088]);
    const avcC = boxes(f, avc1.start + 78, avc1.end).find((x) => x.type === "avcC")!;
    expect(f.subarray(avcC.start, avcC.end)).toEqual(AVCC);
  });

  it("holds no location or other metadata box", () => {
    const f = mp4([sample(10)], 960, 1280, AVCC);
    const text = new TextDecoder("latin1").decode(f);
    for (const t of ["udta", "meta", "\u00a9xyz", "loci"]) expect(text.includes(t)).toBe(false);
  });

  it("refuses nothing to write, or a first frame that isn't a key frame", () => {
    expect(() => mp4([], 16, 16, AVCC)).toThrow();
    expect(() => mp4([sample(5, false)], 16, 16, AVCC)).toThrow();
  });
});
