// A minimal MP4 writer for one H.264 video track (docs/EDITING.md, "Collages and animations"): the browser's video
// encoder (WebCodecs) gives encoded frames and the decoder configuration (avcC); this puts them into an ISO base media
// file every player reads (ftyp, moov, mdat: one chunk, no audio, no edit list, no location or other metadata).
// Small on purpose instead of a muxer library: an animation is at most a few dozen frames.

export interface Sample {
  data: Uint8Array;
  /** in microseconds */
  dur: number;
  key: boolean;
}

/** The time scale of the movie and the track: 1/1000 s, so frame times in whole milliseconds are exact. */
const SCALE = 1000;
const enc = new TextEncoder();

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const size = 8 + parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, size);
  out.set(enc.encode(type), 4);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
/** Big-endian fields: [bytes, value] pairs. */
function fields(...f: [1 | 2 | 4, number][]): Uint8Array {
  const out = new Uint8Array(f.reduce((a, [n]) => a + n, 0));
  const dv = new DataView(out.buffer);
  let o = 0;
  for (const [n, v] of f) {
    if (n === 1) dv.setUint8(o, v); else if (n === 2) dv.setUint16(o, v); else dv.setUint32(o, v >>> 0);
    o += n;
  }
  return out;
}
const full = (type: string, version: number, flags: number, ...parts: Uint8Array[]) => box(type, fields([1, version], [1, (flags >> 16) & 255], [2, flags & 0xffff]), ...parts);
const zeros = (n: number) => new Uint8Array(n);
// the identity matrix of tkhd and mvhd
const MATRIX = fields([4, 0x00010000], [4, 0], [4, 0], [4, 0], [4, 0x00010000], [4, 0], [4, 0], [4, 0], [4, 0x40000000]);

/** Run-length time-to-sample entries: [count, delta in the time scale]. */
export function sttsEntries(durs: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const d of durs) {
    const last = out[out.length - 1];
    if (last && last[1] === d) last[0]++; else out.push([1, d]);
  }
  return out;
}

/** The MP4 file for w × h frames; `avcC` is the encoder's decoder configuration (AVCDecoderConfigurationRecord). */
export function mp4(samples: readonly Sample[], w: number, h: number, avcC: Uint8Array): Uint8Array {
  if (!samples.length) throw new Error("no frames");
  if (!samples[0].key) throw new Error("the first frame must be a key frame");
  const durs = samples.map((s) => Math.max(1, Math.round(s.dur / (1_000_000 / SCALE))));
  const total = durs.reduce((a, d) => a + d, 0);
  const ftyp = box("ftyp", enc.encode("isom"), fields([4, 0x200]), enc.encode("isomiso2avc1mp41"));

  const build = (chunkOffset: number) => {
    const mvhd = full("mvhd", 0, 0, fields([4, 0], [4, 0], [4, SCALE], [4, total], [4, 0x00010000], [2, 0x0100], [2, 0], [4, 0], [4, 0]), MATRIX, zeros(24), fields([4, 2]));
    const tkhd = full("tkhd", 0, 3, fields([4, 0], [4, 0], [4, 1], [4, 0], [4, total], [4, 0], [4, 0], [2, 0], [2, 0], [2, 0], [2, 0]), MATRIX, fields([4, w * 65536], [4, h * 65536]));
    const mdhd = full("mdhd", 0, 0, fields([4, 0], [4, 0], [4, SCALE], [4, total], [2, 0x55c4], [2, 0]));
    const hdlr = full("hdlr", 0, 0, fields([4, 0]), enc.encode("vide"), zeros(12), enc.encode("VideoHandler\0"));
    const vmhd = full("vmhd", 0, 1, fields([2, 0], [2, 0], [2, 0], [2, 0]));
    const dinf = box("dinf", full("dref", 0, 0, fields([4, 1]), full("url ", 0, 1)));
    const avc1 = box("avc1", zeros(6), fields([2, 1]), zeros(16), fields([2, w], [2, h], [4, 0x00480000], [4, 0x00480000], [4, 0], [2, 1]), zeros(32), fields([2, 0x18], [2, 0xffff]), box("avcC", avcC));
    const stsd = full("stsd", 0, 0, fields([4, 1]), avc1);
    const runs = sttsEntries(durs);
    const stts = full("stts", 0, 0, fields([4, runs.length], ...runs.flatMap(([c, d]) => [[4, c], [4, d]] as [4, number][])));
    const keys = samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
    const stss = full("stss", 0, 0, fields([4, keys.length], ...keys.map((k) => [4, k] as [4, number])));
    const stsc = full("stsc", 0, 0, fields([4, 1], [4, 1], [4, samples.length], [4, 1]));
    const stsz = full("stsz", 0, 0, fields([4, 0], [4, samples.length], ...samples.map((s) => [4, s.data.length] as [4, number])));
    const stco = full("stco", 0, 0, fields([4, 1], [4, chunkOffset]));
    const stbl = box("stbl", stsd, stts, stss, stsc, stsz, stco);
    return box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", vmhd, dinf, stbl))));
  };
  // the moov's size doesn't depend on the offset it holds: built once to measure, once with the real offset
  const moovLen = build(0).length;
  const dataLen = samples.reduce((a, s) => a + s.data.length, 0);
  const offset = ftyp.length + moovLen + 8;
  if (offset + dataLen > 0xffffffff) throw new Error("too large");
  const moov = build(offset);
  const out = new Uint8Array(offset + dataLen);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  new DataView(out.buffer).setUint32(ftyp.length + moov.length, 8 + dataLen);
  out.set(enc.encode("mdat"), ftyp.length + moov.length + 4);
  let o = offset;
  for (const s of samples) { out.set(s.data, o); o += s.data.length; }
  return out;
}
