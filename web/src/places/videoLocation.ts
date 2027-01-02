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

// What a file may hold a place in besides the two forms read above, as bytes anywhere in its moov box: a ©xyz or a
// location key whose value isn't read as a place (ISO 6709 that doesn't parse, or a place in a track's own udta or
// meta), a 3GPP location box (loci) and an XMP packet (udta/XMP_, where exif:GPSLatitude may sit).
const OTHER_PLACE = ["\u00a9xyz", "location", "loci", "XMP_", "http://ns.adobe.com/xap/1.0/", "adobe:ns:meta/", "<x:xmpmeta", "<?xpacket"]
  .map((m) => Uint8Array.from(m, (c) => c.charCodeAt(0) & 0xff));
/** Top-level boxes that never carry a place; any other (a uuid box with XMP, a top-level meta or udta, a maker's own)
 *  may. */
const TOP_PLAIN = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "pdin", "moof", "mfra", "styp", "sidx"]);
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

/** Whether a moov box may hold a place that locationInMoov doesn't read: a marker above anywhere in it, or a track
 *  that isn't a plain one. A timed metadata track is plain only when each of its sample entries is an Apple "mebx" one
 *  (its key names are in moov, looked through above) or a Pixel motion photo's own. */
export function mayHoldOtherPlace(moov: Uint8Array): boolean {
  if (OTHER_PLACE.some((m) => holds(moov, m))) return true;
  for (const trak of children(moov, 0, moov.length)) {
    if (trak.type !== "trak") continue;
    const mdia = child(moov, trak, "mdia");
    const hdlr = child(moov, mdia, "hdlr");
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
