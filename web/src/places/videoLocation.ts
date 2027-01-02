// Where a video was filmed, from an MP4 or QuickTime (.mov) file (docs/MAP.md). Phones write it in one of two places:
// moov/udta/©xyz (Android, most cameras) or moov/meta keys + ilst under com.apple.quicktime.location.ISO6709 (iPhone),
// both as an ISO 6709 string ("+47.3769+008.5417+408.000/"). The moov box is at the start or at the end of the file;
// only the box headers on the way to it and the moov box itself are read, never the video data.

/** Bytes [offset, offset+length) of the file; fewer only at its end. */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

const MAX_MOOV = 32 * 1024 * 1024; // a moov box that large is not a phone's video: not read
const MAX_BOXES = 10_000;

export const type = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
export const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];

/** "+47.3769+008.5417/" and the like: latitude and longitude in degrees; none for 0,0, out of range or anything else. */
export function parseIso6709(v: string): { lat: number; lon: number } | null {
  const m = /^([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)/.exec(v.trim());
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
  return { lat, lon };
}

export interface Box { type: string; start: number; end: number } // start: first byte after the header

/** The boxes in b[from, to). */
export function children(b: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let o = from;
  while (o + 8 <= to && out.length < MAX_BOXES) {
    let size = u32(b, o), head = 8;
    if (size === 1) {
      if (o + 16 > to) break;
      size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12);
      head = 16;
    } else if (size === 0) size = to - o;
    if (size < head || o + size > to) break;
    out.push({ type: type(b, o + 4), start: o + head, end: o + size });
    o += size;
  }
  return out;
}

export const text = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(b);

/** The text values in a meta box (keys + ilst), from QuickTime (no version and flags, starts with hdlr) or ISO style,
 *  by key name ("com.apple.quicktime.location.ISO6709"), in the order the file lists them. */
export function metaStrings(b: Uint8Array, box: Box, key: string): string[] {
  const start = type(b, box.start + 4) === "hdlr" ? box.start : box.start + 4;
  const parts = children(b, start, box.end);
  const keys: string[] = [];
  const k = parts.find((p) => p.type === "keys");
  if (k && k.end - k.start >= 8) {
    const count = u32(b, k.start + 4);
    let o = k.start + 8;
    for (let i = 0; i < count && o + 8 <= k.end; i++) {
      const size = u32(b, o);
      if (size < 8 || o + size > k.end) break;
      keys.push(text(b.subarray(o + 8, o + size)));
      o += size;
    }
  }
  const out: string[] = [];
  const ilst = parts.find((p) => p.type === "ilst");
  if (!ilst) return out;
  for (const entry of children(b, ilst.start, ilst.end)) {
    const t = entry.type; // the entry's type is its 1-based number in keys, as 4 bytes
    const index = ((t.charCodeAt(0) << 24) >>> 0) + (t.charCodeAt(1) << 16) + (t.charCodeAt(2) << 8) + t.charCodeAt(3);
    if (keys[index - 1] !== key) continue;
    for (const d of children(b, entry.start, entry.end)) {
      if (d.type === "data" && d.end - d.start > 8) out.push(text(b.subarray(d.start + 8, d.end)));
    }
  }
  return out;
}

/** The location in a meta box (keys + ilst). */
function inMeta(b: Uint8Array, box: Box): { lat: number; lon: number } | null {
  for (const v of metaStrings(b, box, "com.apple.quicktime.location.ISO6709")) {
    const g = parseIso6709(v);
    if (g) return g;
  }
  return null;
}

/** The location inside a moov box's bytes: udta/©xyz, or a meta box in moov (iPhone) or in udta (other tools). */
export function locationInMoov(moov: Uint8Array): { lat: number; lon: number } | null {
  for (const box of children(moov, 0, moov.length)) {
    if (box.type === "udta") {
      for (const c of children(moov, box.start, box.end)) {
        // ©xyz: a 2-byte length and a 2-byte language, then the string
        if (c.type === "\u00a9xyz" && c.end - c.start >= 4) {
          const n = (moov[c.start] << 8) | moov[c.start + 1];
          const g = parseIso6709(text(moov.subarray(c.start + 4, Math.min(c.end, c.start + 4 + n))));
          if (g) return g;
        }
        if (c.type === "meta") {
          const g = inMeta(moov, c);
          if (g) return g;
        }
      }
    }
    if (box.type === "meta") {
      const g = inMeta(moov, box);
      if (g) return g;
    }
  }
  return null;
}

/** The moov box's bytes (without its header) of an MP4 or QuickTime file of `size` bytes, read through `read`; null
 *  when there is none, or it is unreadable or too large. */
export async function moovOf(size: number, read: ReadAt): Promise<Uint8Array | null> {
  let o = 0;
  for (let n = 0; o + 8 <= size && n < MAX_BOXES; n++) {
    const h = await read(o, 16);
    if (h.length < 8) return null;
    let len = u32(h, 0), head = 8;
    if (len === 1) {
      if (h.length < 16) return null;
      len = u32(h, 8) * 2 ** 32 + u32(h, 12);
      head = 16;
    } else if (len === 0) len = size - o;
    if (len < head || o + len > size) return null;
    if (type(h, 4) === "moov") {
      if (len - head > MAX_MOOV) return null;
      const moov = await read(o + head, len - head);
      return moov.length === len - head ? moov : null;
    }
    o += len;
  }
  return null;
}

// Whether a moov box may hold a place the reader above doesn't read. An allow-list: moov, its tracks, udta and meta
// boxes may hold only boxes of the kinds below, which hold no place (anything else, such as a maker's own box with GPS
// in it: Canon's uuid, Nikon's NCTG, a dashcam's "gps ", an XMP_ box, a 3GPP loci box, means "may"). On top, a marker
// of a place anywhere in moov's bytes (a ©xyz or location key whose value isn't read as a place, an XMP packet in
// UTF-8 or UTF-16) means "may" too.
const utf16 = (m: string, le: boolean) => Uint8Array.from([...m].flatMap((c) => (le ? [c.charCodeAt(0), 0] : [0, c.charCodeAt(0)])));
const OTHER_PLACE = [
  ...["\u00a9xyz", "location", "loci", "XMP_", "http://ns.adobe.com/xap/1.0/", "adobe:ns:meta/", "<x:xmpmeta", "<?xpacket"].map((m) => Uint8Array.from(m, (c) => c.charCodeAt(0) & 0xff)),
  ...["<x:xmpmeta", "<?xpacket", "adobe:ns:meta/"].flatMap((m) => [utf16(m, true), utf16(m, false)]),
];
/** Top-level boxes that never carry a place; any other (a uuid box with XMP, a top-level meta or udta, a movie
 *  fragment's moof, a maker's own) may. */
const TOP_PLAIN = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "pdin"]);
/** What moov, a track and its media may hold (mdia's minf holds only sample tables; their sample entries are looked
 *  at for timed metadata tracks below). */
const MOOV_OK = new Set(["mvhd", "trak", "udta", "meta", "iods", "free", "skip"]);
const TRAK_OK = new Set(["tkhd", "edts", "tref", "mdia", "udta", "meta", "tapt", "load", "free", "skip"]);
const MDIA_OK = new Set(["mdhd", "hdlr", "minf", "elng"]);
/** udta (and iTunes-style ilst) entries of text and tool fields, none of which is a place store. */
const UDTA_OK = new Set(["meta", "free", "skip", "name", "hnti", "\u00a9too", "\u00a9swr", "\u00a9nam", "\u00a9day", "\u00a9mak", "\u00a9mod", "\u00a9fmt", "\u00a9inf", "\u00a9enc", "\u00a9cmt", "\u00a9des", "\u00a9ART", "\u00a9alb", "titl", "cprt", "perf", "auth", "gnre", "desc", "dscp", "albm", "yrrc", "kywd"]);
/** meta key names that may name a place; any other is plain. */
const PLACE_KEY = /locat|gps|geo|xmp|coord|lat|lon/i;
/** Tracks of these kinds hold pictures, sound, timecodes or hints, never a place. Others may: a GPS track (GoPro's
 *  gpmd, DJI's djmd, camm), subtitles with the place in them (drones), a timed metadata track. */
const PLAIN_TRACKS = new Set(["vide", "soun", "tmcd", "hint"]);
/** A Pixel motion photo's own metadata track (frame timing, no place). */
const MICROVIDEO = Uint8Array.from("application/microvideo-meta-stream", (c) => c.charCodeAt(0));

const holds = (b: Uint8Array, m: Uint8Array) => {
  for (let p = b.indexOf(m[0]); p !== -1 && p + m.length <= b.length; p = b.indexOf(m[0], p + 1)) {
    let k = 1;
    while (k < m.length && b[p + k] === m[k]) k++;
    if (k === m.length) return true;
  }
  return false;
};
const child = (b: Uint8Array, box: Box | undefined, t: string) => (box ? children(b, box.start, box.end).find((c) => c.type === t) : undefined);
/** The boxes in box, or undefined when they don't fill it exactly (a broken walk, bytes that aren't boxes). */
function exactly(b: Uint8Array, from: number, to: number): Box[] | undefined {
  const out = children(b, from, to);
  return (out.length ? out[out.length - 1].end : from) === to ? out : undefined;
}

/** A meta box (QuickTime style: hdlr, keys, ilst; or ISO style, after version and flags) holds no place store: only
 *  hdlr, keys, ilst and free boxes, key names that don't name a place, and in iTunes-style ilst only plain fields. */
function plainMeta(b: Uint8Array, box: Box): boolean {
  const start = type(b, box.start + 4) === "hdlr" ? box.start : box.start + 4;
  const parts = exactly(b, start, box.end);
  if (!parts || !parts.every((p) => ["hdlr", "keys", "ilst", "free", "skip"].includes(p.type))) return false;
  const keys = parts.find((p) => p.type === "keys");
  if (keys) {
    if (keys.end - keys.start < 8) return false;
    const list = exactly(b, keys.start + 8, keys.end);
    if (!list || list.some((k) => PLACE_KEY.test(text(b.subarray(k.start, k.end))))) return false;
  }
  const ilst = parts.find((p) => p.type === "ilst");
  if (ilst) {
    const items = exactly(b, ilst.start, ilst.end);
    if (!items) return false;
    // with keys the entries are numbered (their 4 bytes are the key's number); without, they are iTunes fields
    if (!keys && !items.every((i) => UDTA_OK.has(i.type) && i.type !== "meta")) return false;
  }
  return true;
}

function plainUdta(b: Uint8Array, box: Box): boolean {
  const parts = exactly(b, box.start, box.end);
  // a udta may end in 4 zero bytes (QuickTime)
  const list = parts ?? (box.end - box.start >= 4 && b[box.end - 4] === 0 && b[box.end - 3] === 0 && b[box.end - 2] === 0 && b[box.end - 1] === 0 ? exactly(b, box.start, box.end - 4) : undefined);
  if (!list) return false;
  return list.every((c) => UDTA_OK.has(c.type) && (c.type !== "meta" || plainMeta(b, c)));
}

/** Whether a moov box may hold a place that locationInMoov doesn't read (the allow-list and markers above). A timed
 *  metadata track is plain only when each of its sample entries is an Apple "mebx" one (its key names are in moov,
 *  looked through for markers) or a Pixel motion photo's own. */
export function mayHoldOtherPlace(moov: Uint8Array): boolean {
  if (OTHER_PLACE.some((m) => holds(moov, m))) return true;
  const top = exactly(moov, 0, moov.length);
  if (!top) return true;
  for (const box of top) {
    if (!MOOV_OK.has(box.type)) return true;
    if (box.type === "udta" && !plainUdta(moov, box)) return true;
    if (box.type === "meta" && !plainMeta(moov, box)) return true;
    if (box.type !== "trak") continue;
    const parts = exactly(moov, box.start, box.end);
    if (!parts || !parts.every((p) => TRAK_OK.has(p.type))) return true;
    for (const p of parts) {
      if (p.type === "udta" && !plainUdta(moov, p)) return true;
      if (p.type === "meta" && !plainMeta(moov, p)) return true;
    }
    const mdia = parts.find((p) => p.type === "mdia");
    const mparts = mdia && exactly(moov, mdia.start, mdia.end);
    if (!mparts || !mparts.every((p) => MDIA_OK.has(p.type))) return true;
    const hdlr = mparts.find((p) => p.type === "hdlr");
    if (!hdlr || hdlr.end - hdlr.start < 12) return true;
    const handler = type(moov, hdlr.start + 8);
    if (PLAIN_TRACKS.has(handler)) continue;
    if (handler !== "meta") return true;
    const stsd = child(moov, child(moov, child(moov, mdia, "minf"), "stbl"), "stsd");
    if (!stsd || stsd.end - stsd.start < 8) return true;
    const entries = children(moov, stsd.start + 8, stsd.end);
    if (!entries.length || !entries.every((e) => e.type === "mebx" || (e.type === "mett" && holds(moov.subarray(e.start, e.end), MICROVIDEO)))) return true;
  }
  return false;
}

/**
 * The location of an MP4 or QuickTime video of `size` bytes, read through `read`. null only when the file was read
 * through and holds none anywhere a place may be: its top-level boxes walked to the end (each of a kind that holds
 * none, besides one moov box), the moov box read whole, and no other place store in it (mayHoldOtherPlace).
 * undefined: not known (no moov box, a broken or cut-short box, one too large, too many boxes, or a place may sit
 * where it isn't read); the upload then doesn't note the file as read for a place, so a share without places asks
 * before it gives out the original.
 */
export async function videoLocation(size: number, read: ReadAt): Promise<{ lat: number; lon: number } | null | undefined> {
  let o = 0, moov: Uint8Array | undefined, other = false;
  for (let n = 0; o < size; n++) {
    if (n >= MAX_BOXES || o + 8 > size) return undefined;
    const h = await read(o, 16);
    if (h.length < 8) return undefined;
    let len = u32(h, 0), head = 8;
    if (len === 1) {
      if (h.length < 16) return undefined;
      len = u32(h, 8) * 2 ** 32 + u32(h, 12);
      head = 16;
    } else if (len === 0) len = size - o;
    if (len < head || o + len > size) return undefined;
    const t = type(h, 4);
    if (t === "moov") {
      if (moov || len - head > MAX_MOOV) return undefined;
      const b = await read(o + head, len - head);
      if (b.length !== len - head) return undefined;
      moov = b;
    } else if (!TOP_PLAIN.has(t)) other = true;
    o += len;
  }
  if (!moov) return undefined;
  const g = locationInMoov(moov);
  if (g) return g;
  return other || mayHoldOtherPlace(moov) ? undefined : null;
}

/** For an upload: the location of a video file; null: it holds none; undefined: not known (videoLocation). */
export const fileVideoLocation = (f: Blob): Promise<{ lat: number; lon: number } | null | undefined> =>
  videoLocation(f.size, async (offset, length) => new Uint8Array(await f.slice(offset, offset + length).arrayBuffer())).catch(() => undefined);
