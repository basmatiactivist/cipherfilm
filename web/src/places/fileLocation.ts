import { children, type as boxType, u32 as be32 } from "./videoLocation";

// Whether a photo's file was read for a place (shared by the web and Android, @places/fileLocation). A share without
// places gives members a photo's original only when its file is known to hold no place (crypto/share.ts origFor): the
// app read it at upload with a reader that finds the place in that format, and found none. So the upload notes
// `gps_read` only for a format its reader covers, told by the file's first bytes, not its name or type.

export type ImageFormat = "jpeg" | "png" | "webp" | "heic" | "avif" | "tiff" | "other";

/** How many of the file's first bytes imageFormat looks at. */
export const HEAD_BYTES = 64;

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
const ascii = (b: Uint8Array, at: number) => String.fromCharCode(...b.subarray(at, at + 4));

/** The image format the file's first bytes say. */
export function imageFormat(b: Uint8Array): ImageFormat {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1).startsWith("PNG") && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 12 && ascii(b, 0) === "RIFF" && ascii(b, 8) === "WEBP") return "webp";
  if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a))) return "tiff";
  if (b.length >= 16 && ascii(b, 4) === "ftyp") {
    const end = Math.min(b.length, (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0);
    const brands = [ascii(b, 8)];
    for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(b, at));
    const major = brands[0];
    if (AVIF_BRANDS.has(major)) return "avif";
    if (HEIC_BRANDS.has(major) && major !== "mif1" && major !== "msf1") return "heic";
    // a general HEIF brand first: the compatible ones say which
    if (brands.some((x) => AVIF_BRANDS.has(x))) return "avif";
    if (brands.some((x) => HEIC_BRANDS.has(x))) return "heic";
  }
  return "other";
}

/** Formats whose place the web's EXIF reader (exifr) finds: JPEG, TIFF and HEIF's EXIF. Not WebP (it doesn't read
 *  it), not PNG (a place may sit in a text chunk it doesn't read). */
export const WEB_READS: ReadonlySet<ImageFormat> = new Set(["jpeg", "tiff", "heic", "avif"]);
/** Formats whose place Android's ExifInterface finds: JPEG, WebP and HEIC. Not PNG (as above), not AVIF. */
export const ANDROID_READS: ReadonlySet<ImageFormat> = new Set(["jpeg", "webp", "heic"]);

// Neither reader finds a place stored in XMP (exif:GPSLatitude in an XMP packet, which JPEG and HEIC may carry next
// to or instead of EXIF): a file with an XMP packet is never noted as read. Its markers, as bytes: the XMP namespace,
// the packet's wrapper and its root element (in UTF-8, the encoding JPEG and HEIF use for it).
const XMP_MARKS = ["http://ns.adobe.com/xap/1.0/", "adobe:ns:meta/", "<x:xmpmeta", "<?xpacket"].map((m) => Uint8Array.from(m, (c) => c.charCodeAt(0)));
const XMP_OVERLAP = Math.max(...XMP_MARKS.map((m) => m.length)) - 1;

function holdsMark(b: Uint8Array): boolean {
  for (const m of XMP_MARKS) {
    for (let at = b.indexOf(m[0]); at !== -1 && at + m.length <= b.length; at = b.indexOf(m[0], at + 1)) {
      let k = 1;
      while (k < m.length && b[at + k] === m[k]) k++;
      if (k === m.length) return true;
    }
  }
  return false;
}

// Both readers read one EXIF block: exifr the first it comes across (a JPEG's first APP1 "Exif" segment, a HEIF's
// first "Exif" item), Android's reader the main image's (in a WebP its first EXIF chunk). A file can hold more: a
// second APP1 segment some tools write, the EXIF of a further image after the first (a multi-picture file's, a depth
// map's), a second EXIF chunk in a WebP, and a place in one of those isn't read. So a file is noted as read only with
// at most one EXIF block anywhere in it. Counted by their headers, wherever they are (exifr too finds a segment by its
// marker, not by walking the file's structure):
// JPEG: FF E1, two length bytes, "Exif\0\0". HEIF: an item info entry (infe) of version 2 (16-bit item id) or 3
// (32-bit), then the protection index (2 bytes), then the item type "Exif". WebP (a file that starts as RIFF WEBP):
// a chunk "EXIF", counted wherever the four letters are (more than there are chunks only ever holds a file back).
const EXIF = Uint8Array.from("Exif\0\0", (c) => c.charCodeAt(0));
const INFE = Uint8Array.from("infe", (c) => c.charCodeAt(0));
const EXIF_TYPE = EXIF.subarray(0, 4);
const RIFF_EXIF = Uint8Array.from("EXIF", (c) => c.charCodeAt(0));
const EXIF_OVERLAP = 18; // the longest header above (infe version 3: 4 + 4 + 4 + 2 + 4) less one

const at = (b: Uint8Array, p: number, m: Uint8Array) => {
  if (p < 0 || p + m.length > b.length) return false;
  for (let k = 0; k < m.length; k++) if (b[p + k] !== m[k]) return false;
  return true;
};

/** The EXIF block headers that start at p in b (0 or 1), and the bytes the header there needs. */
function exifHeaderAt(b: Uint8Array, p: number, riff: boolean): { n: number; len: number; jpeg?: true; webp?: true } {
  if (b[p] === 0xff && b[p + 1] === 0xe1 && at(b, p + 4, EXIF)) return { n: 1, len: 10, jpeg: true };
  if (b[p] === 0x69 && at(b, p, INFE)) {
    if (b[p + 4] === 2 && at(b, p + 12, EXIF_TYPE)) return { n: 1, len: 16 };
    if (b[p + 4] === 3 && at(b, p + 14, EXIF_TYPE)) return { n: 1, len: 18 };
  }
  if (riff && b[p] === 0x45 && at(b, p, RIFF_EXIF)) return { n: 1, len: 4, webp: true };
  return { n: 0, len: 0 };
}

/** Looks through a file fed to it in order, in pieces of any size (a marker across two pieces is found): for an XMP
 *  packet (`found`), how many EXIF blocks it holds (`exifBlocks`), and where the first JPEG EXIF segment starts
 *  (`jpegExifAt`, its FF E1 marker's offset in the file) or a WebP's first EXIF chunk (`webpExifAt`). */
export class XmpScan {
  private tail = new Uint8Array(0);
  private fed = 0; // bytes pushed so far
  private riff: boolean | undefined; // the file starts as a WebP (told by its first 12 bytes)
  found = false;
  exifBlocks = 0;
  jpegExifAt: number | undefined;
  webpExifAt: number | undefined;
  push(chunk: Uint8Array): void {
    if (this.found || chunk.length === 0) return;
    const b = new Uint8Array(this.tail.length + chunk.length);
    b.set(this.tail);
    b.set(chunk, this.tail.length);
    const base = this.fed - this.tail.length; // b's first byte in the file
    this.fed += chunk.length;
    if (this.riff === undefined && (base > 0 || b.length >= 12)) this.riff = base === 0 && imageFormat(b.subarray(0, 12)) === "webp";
    if (holdsMark(b)) { this.found = true; this.tail = new Uint8Array(0); return; }
    // a header wholly inside the tail was counted with the piece before; one that reaches into this piece wasn't
    for (const first of [0xff, 0x69, 0x45]) {
      for (let p = b.indexOf(first); p !== -1; p = b.indexOf(first, p + 1)) {
        const h = exifHeaderAt(b, p, this.riff !== false);
        if (h.n && p + h.len > this.tail.length) {
          this.exifBlocks += h.n;
          if (h.jpeg && this.jpegExifAt === undefined) this.jpegExifAt = base + p;
          if (h.webp && this.webpExifAt === undefined) this.webpExifAt = base + p;
        }
      }
    }
    this.tail = b.slice(Math.max(0, b.length - Math.max(XMP_OVERLAP, EXIF_OVERLAP)));
  }
}

/** Files up to this size are looked through for XMP at upload on the web; a larger one counts as holding some. */
export const XMP_SCAN_MAX = 256 * 1024 * 1024;

/** Looks through the whole file (scanFile): whether it may hold an XMP packet (one is found anywhere in it, or it is
 *  too large or short to look through), and how many EXIF blocks it holds. */
export async function scanFile(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, piece = 4 << 20): Promise<{ xmp: boolean; exifBlocks: number; jpegExifAt?: number; webpExifAt?: number }> {
  if (size > XMP_SCAN_MAX) return { xmp: true, exifBlocks: 0 };
  const scan = new XmpScan();
  for (let p = 0; p < size && !scan.found; p += piece) {
    const b = await read(p, Math.min(piece, size - p));
    if (b.length === 0) return { xmp: true, exifBlocks: scan.exifBlocks }; // shorter than it said: not known
    scan.push(b);
  }
  return { xmp: scan.found, exifBlocks: scan.exifBlocks, ...(scan.jpegExifAt !== undefined ? { jpegExifAt: scan.jpegExifAt } : {}), ...(scan.webpExifAt !== undefined ? { webpExifAt: scan.webpExifAt } : {}) };
}

/** Whether the file may hold an XMP packet: one is found anywhere in it, or it is too large to look through. */
export async function mayHoldXmp(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, piece = 4 << 20): Promise<boolean> {
  return (await scanFile(size, read, piece)).xmp;
}

/**
 * Whether a TIFF structure (a TIFF file from `base` 0, or the one in a JPEG's EXIF segment) may point to a GPS block
 * that exifr doesn't read: exifr (7.1.3, TiffExif.parseIfd0Block) follows only IFD0's GPS pointer, never one in IFD1
 * or a later IFD of the chain (a multi-page TIFF's further pages, a JPEG's thumbnail IFD), nor one inside the Exif
 * sub-IFD (tag 0x8769), nor the sub-IFDs (tag 0x014A) an IFD may list. True for such a pointer, for sub-IFDs, and for
 * a chain or Exif IFD it can't walk within `limit` bytes from `base` (broken, a loop, more than 64 IFDs): then the file
 * isn't noted as read. With `ifd0Gps`, IFD0's own GPS pointer counts too (the reader found no place behind it, so the
 * GPS block there wasn't read: Android, where only the reader's result is known).
 */
export async function laterIfdGps(base: number, limit: number, read: (offset: number, length: number) => Promise<Uint8Array>, ifd0Gps = false): Promise<boolean> {
  const h = await read(base, 8);
  if (h.length < 8) return true;
  const le = h[0] === 0x49 && h[1] === 0x49;
  if (!le && !(h[0] === 0x4d && h[1] === 0x4d)) return true;
  const u16 = (b: Uint8Array, o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (b: Uint8Array, o: number) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24 : ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) + b[o] * 2 ** 24);
  /** The entries of the IFD at off (and its next IFD's offset), or undefined when it isn't within the structure. */
  const ifd = async (off: number): Promise<{ tags: number[]; value: (i: number) => number; next: number } | undefined> => {
    if (off < 8 || off + 2 > limit) return undefined;
    const c = await read(base + off, 2);
    if (c.length < 2) return undefined;
    const count = u16(c, 0), len = count * 12 + 4;
    if (off + 2 + len > limit) return undefined;
    const e = await read(base + off + 2, len);
    if (e.length < len) return undefined;
    return { tags: Array.from({ length: count }, (_, i) => u16(e, i * 12)), value: (i) => u32(e, i * 12 + 8), next: u32(e, count * 12) };
  };
  const seen = new Set<number>();
  for (let n = 0, off = u32(h, 4); off !== 0; n++) {
    if (n >= 64 || seen.has(off)) return true;
    seen.add(off);
    const d = await ifd(off);
    if (!d) return true;
    if (d.tags.includes(0x014a) || (d.tags.includes(0x8825) && (n > 0 || ifd0Gps))) return true;
    const exifAt = d.tags.indexOf(0x8769);
    if (exifAt >= 0) {
      const x = await ifd(d.value(exifAt));
      if (!x || x.tags.includes(0x8825) || x.tags.includes(0x014a)) return true;
    }
    off = d.next;
  }
  return false;
}

/** The place in an EXIF reader's GPS tags (degrees, minutes, seconds, or a single value; S and W count negative), or
 *  undefined when they don't give one. */
export function gpsFromTags(x: { GPSLatitude?: unknown; GPSLatitudeRef?: unknown; GPSLongitude?: unknown; GPSLongitudeRef?: unknown } | null | undefined): { lat: number; lon: number } | undefined {
  const deg = (v: unknown): number | undefined => {
    const a = Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v as ArrayLike<number>) : [v];
    if (a.length < 1 || a.length > 3 || !a.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
    const [d, m = 0, s = 0] = a as number[];
    return d + m / 60 + s / 3600;
  };
  const lat = deg(x?.GPSLatitude), lon = deg(x?.GPSLongitude);
  if (lat === undefined || lon === undefined) return undefined;
  const ref = (r: unknown) => (typeof r === "string" ? r.trim().toUpperCase() : "");
  const out = { lat: ref(x?.GPSLatitudeRef) === "S" ? -lat : lat, lon: ref(x?.GPSLongitudeRef) === "W" ? -lon : lon };
  return Math.abs(out.lat) <= 90 && Math.abs(out.lon) <= 180 ? out : undefined;
}

/**
 * Whether exifr's HEIF reader (exifr 7.1.3, HeifFileParser.parse) gets to the file's meta box: it walks the top-level
 * boxes until one is "meta", and a box of length 0 never moves it on, so it loops for ever and freezes the page. The
 * same walk here, bounded: false for a length below a box header, a walk past the end, or more than `most` boxes, and
 * then exifr isn't asked. Only for a file exifr takes as HEIF (its first two bytes are 0).
 */
export async function heifMetaReachable(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, most = 256): Promise<boolean> {
  const u32 = (b: Uint8Array, at: number) => (b[at] << 24 | b[at + 1] << 16 | b[at + 2] << 8 | b[at + 3]) >>> 0;
  let at = u32(await read(0, 4), 0); // after ftyp, as exifr starts
  for (let n = 0; n < most; n++) {
    if (at + 16 > size) return false;
    const h = await read(at, 16);
    if (h.length < 16) return false;
    let len = u32(h, 0);
    const big = len === 1;
    if (big) len = u32(h, 8) * 2 ** 32 + u32(h, 12);
    if (ascii(h, 4) === "meta") return true;
    if (len < (big ? 16 : 8)) return false;
    at += len;
  }
  return false;
}

type Read = (offset: number, length: number) => Promise<Uint8Array>;
const le32at = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24;

/** The TIFF structure in the JPEG EXIF segment at `at` (FF E1, length, "Exif\0\0"): where it starts and how long it
 *  is (the segment's length less its header). */
async function jpegTiff(at: number, read: Read): Promise<{ base: number; limit: number }> {
  const h = await read(at, 4);
  const len = h.length === 4 ? (h[2] << 8) | h[3] : 0;
  return { base: at + 10, limit: Math.max(0, len - 8) };
}

/** The TIFF structure in a WebP's EXIF chunk at `at` ("EXIF", a 32-bit little-endian length, the data; some writers
 *  put "Exif\0\0" first), or undefined when no chunk starts there. */
async function webpTiff(pos: number, read: Read): Promise<{ base: number; limit: number } | undefined> {
  const h = await read(pos, 14);
  if (h.length < 14 || !(h[0] === 0x45 && h[1] === 0x58 && h[2] === 0x49 && h[3] === 0x46)) return undefined;
  const len = le32at(h, 4);
  const pre = at(h, 8, EXIF) ? 6 : 0;
  return { base: pos + 8 + pre, limit: Math.max(0, len - pre) };
}

const HEIF_META_MAX = 16 * 1024 * 1024;
const uN = (b: Uint8Array, o: number, n: number) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[o + i]; return v; };

/**
 * The TIFF structure of a HEIF's (HEIC, AVIF) one Exif item, found as exifr finds it: the top-level meta box, its
 * item info (iinf) for the item of type "Exif", its location (iloc). null: the file has no Exif item. undefined: not
 * known (no meta box or one too large, more than one Exif item, one stored in more than one extent, in the meta box
 * itself or with a length not given, anything that doesn't parse); the file then isn't noted as read.
 */
export async function heifExifTiff(size: number, read: Read): Promise<{ base: number; limit: number } | null | undefined> {
  let o = 0, meta: Uint8Array | undefined;
  for (let n = 0; n < 256 && o + 8 <= size; n++) {
    const h = await read(o, 16);
    if (h.length < 8) return undefined;
    let len = be32(h, 0), head = 8;
    if (len === 1) { if (h.length < 16) return undefined; len = be32(h, 8) * 2 ** 32 + be32(h, 12); head = 16; } else if (len === 0) len = size - o;
    if (len < head || o + len > size) return undefined;
    if (boxType(h, 4) === "meta") {
      if (len - head > HEIF_META_MAX) return undefined;
      meta = await read(o + head, len - head);
      if (meta.length !== len - head) return undefined;
      break;
    }
    o += len;
  }
  if (!meta || meta.length < 4) return undefined;
  const parts = children(meta, 4, meta.length); // a full box: version and flags first
  const iinf = parts.find((p) => p.type === "iinf");
  if (!iinf || iinf.end - iinf.start < 6) return undefined;
  const ids: number[] = [];
  const first = iinf.start + (meta[iinf.start] === 0 ? 6 : 8);
  for (const e of children(meta, first, iinf.end)) {
    if (e.type !== "infe" || e.end - e.start < 4) continue;
    const v = meta[e.start];
    if (v === 2 && e.end - e.start >= 12 && boxType(meta, e.start + 8) === "Exif") ids.push(uN(meta, e.start + 4, 2));
    else if (v === 3 && e.end - e.start >= 14 && boxType(meta, e.start + 10) === "Exif") ids.push(uN(meta, e.start + 4, 4));
    else if (v < 2 && /Exif/.test(String.fromCharCode(...meta.subarray(e.start, e.end)))) return undefined; // an old form, not read here
  }
  if (ids.length === 0) return null;
  if (ids.length > 1) return undefined;
  const iloc = parts.find((p) => p.type === "iloc");
  if (!iloc || iloc.end - iloc.start < 8) return undefined;
  const b = meta, v = b[iloc.start];
  if (v > 2) return undefined;
  const offSize = b[iloc.start + 4] >> 4, lenSize = b[iloc.start + 4] & 15, baseSize = b[iloc.start + 5] >> 4, indexSize = v ? b[iloc.start + 5] & 15 : 0;
  if (![0, 4, 8].includes(offSize) || ![0, 4, 8].includes(lenSize) || ![0, 4, 8].includes(baseSize) || ![0, 4, 8].includes(indexSize)) return undefined;
  let p = iloc.start + 6;
  const need = (n: number) => p + n <= iloc.end;
  if (!need(v < 2 ? 2 : 4)) return undefined;
  const count = uN(b, p, v < 2 ? 2 : 4); p += v < 2 ? 2 : 4;
  for (let i = 0; i < count; i++) {
    const idLen = v < 2 ? 2 : 4;
    if (!need(idLen + (v ? 2 : 0) + 2 + baseSize + 2)) return undefined;
    const id = uN(b, p, idLen); p += idLen;
    const method = v ? uN(b, p, 2) & 15 : 0; p += v ? 2 : 0;
    p += 2; // data reference index
    const baseOff = uN(b, p, baseSize); p += baseSize;
    const extents = uN(b, p, 2); p += 2;
    const per = indexSize + offSize + lenSize;
    if (!need(extents * per)) return undefined;
    if (id === ids[0]) {
      if (method !== 0 || extents !== 1) return undefined;
      const off = baseOff + uN(b, p + indexSize, offSize), len = uN(b, p + indexSize + offSize, lenSize);
      if (len < 12 || off + len > size) return undefined;
      const h = await read(off, 4);
      if (h.length < 4) return undefined;
      const skip = 4 + be32(h, 0);
      if (skip + 8 > len) return undefined;
      return { base: off + skip, limit: len - skip };
    }
    p += extents * per;
  }
  return undefined;
}

/**
 * Whether the photo's EXIF may point to a GPS block its reader doesn't read (laterIfdGps), for a file of `format`: a
 * TIFF file, a JPEG's first EXIF segment or a WebP's first EXIF chunk (where the look through the file found them:
 * scanFile, XmpScan), a HEIF's Exif item (heifExifTiff). False for a file without EXIF; true whenever the EXIF can't
 * be found or walked, and for any other format.
 */
export async function exifMayPointElsewhere(format: ImageFormat, size: number, read: Read, found: { jpegExifAt?: number; webpExifAt?: number }, ifd0Gps = false): Promise<boolean> {
  let t: { base: number; limit: number } | null | undefined;
  if (format === "tiff") t = { base: 0, limit: size };
  else if (format === "jpeg") t = found.jpegExifAt === undefined ? null : await jpegTiff(found.jpegExifAt, read);
  else if (format === "webp") t = found.webpExifAt === undefined ? null : await webpTiff(found.webpExifAt, read);
  else if (format === "heic" || format === "avif") t = await heifExifTiff(size, read);
  else return true;
  if (t === null) return false;
  if (t === undefined) return true;
  return laterIfdGps(t.base, t.limit, read, ifd0Gps);
}

/** p, or `late` once ms have passed (the work itself goes on, its answer unused). */
export function within<T>(p: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((res) => { timer = setTimeout(() => res(late), ms); })]).finally(() => clearTimeout(timer));
}

// ---- what else a photo's file holds (a motion photo's video, anything appended) ----

/** Reads forward through a file in windows, so a byte-by-byte walk doesn't read for every byte. */
class Windowed {
  private start = 0;
  private buf: Uint8Array = new Uint8Array(0);
  constructor(private size: number, private read: Read, private win = 1 << 20) {}
  private async load(p: number): Promise<boolean> {
    if (p >= this.start && p < this.start + this.buf.length) return true;
    if (p >= this.size) return false;
    this.buf = await this.read(p, Math.min(this.win, this.size - p));
    this.start = p;
    return this.buf.length > 0;
  }
  async at(p: number): Promise<number | undefined> {
    return (await this.load(p)) ? this.buf[p - this.start] : undefined;
  }
  /** Where the next marker starts at or after p in a JPEG's entropy-coded data: FF, then neither 00 (a stuffed FF)
   *  nor a restart marker. */
  async nextMarker(p: number): Promise<number | undefined> {
    while (await this.load(p)) {
      // the whole window at once; only an FF on its last byte needs the next one
      const b = this.buf, end = b.length;
      let i = p - this.start;
      for (;;) {
        i = b.indexOf(0xff, i);
        if (i < 0 || i + 1 >= end) break;
        const m = b[i + 1];
        if (m !== 0 && !(m >= 0xd0 && m <= 0xd7)) return this.start + i;
        i += 2;
      }
      if (i < 0) { p = this.start + end; continue; }
      if (i >= end) { p = this.start + i; continue; } // a stuffed pair ended the window
      const q = this.start + i, m = await this.at(q + 1);
      if (m === undefined) return undefined;
      if (m !== 0 && !(m >= 0xd0 && m <= 0xd7)) return q;
      p = q + 2;
    }
    return undefined;
  }
}

/** Where a JPEG's own data ends (after its EOI marker), walked segment by segment and through each scan's data;
 *  undefined when the walk breaks or runs past the end. */
async function jpegEnd(size: number, read: Read): Promise<number | undefined> {
  const w = new Windowed(size, read);
  let p = 2;
  for (let n = 0; n < 1_000_000; n++) {
    if (p + 2 > size || (await w.at(p)) !== 0xff) return undefined;
    const m = await w.at(p + 1);
    if (m === 0xff) { p++; continue; } // a fill byte
    if (m === 0xd9) return p + 2;
    if (m === undefined) return undefined;
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
    const hi = await w.at(p + 2), lo = await w.at(p + 3);
    if (hi === undefined || lo === undefined) return undefined;
    const len = (hi << 8) | lo;
    if (len < 2) return undefined;
    p += 2 + len;
    if (m === 0xda) {
      const q = await w.nextMarker(p);
      if (q === undefined) return undefined;
      p = q;
    }
  }
  return undefined;
}

/** HEIF top-level boxes that are the image's own; anything else (a Samsung mpvd box with the video, a maker's box)
 *  isn't. */
const HEIF_OWN = new Set(["ftyp", "meta", "mdat", "free", "skip"]);

/** Where a HEIF's own top-level boxes end: the first box of another kind, a broken box or the file's end. */
async function heifEnd(size: number, read: Read): Promise<number> {
  let o = 0;
  for (let n = 0; n < 10_000 && o < size; n++) {
    if (o + 8 > size) return o;
    const h = await read(o, 16);
    if (h.length < 8) return o;
    let len = be32(h, 0), head = 8;
    if (len === 1) { if (h.length < 16) return o; len = be32(h, 8) * 2 ** 32 + be32(h, 12); head = 16; } else if (len === 0) len = size - o;
    if (len < head || o + len > size || !HEIF_OWN.has(boxType(h, 4))) return o;
    o += len;
  }
  return o;
}

/** Where a WebP's own data ends: the RIFF chunk's length (padded to even). */
async function webpEnd(size: number, read: Read): Promise<number | undefined> {
  const h = await read(0, 8);
  if (h.length < 8) return undefined;
  const end = 8 + le32at(h, 4);
  return Math.min(size + 1, end + (end & 1));
}

const SAMSUNG_MARK = Uint8Array.from("MotionPhoto_Data", (c) => c.charCodeAt(0));
const FILLER_MAX = 64 * 1024;

/**
 * Whether every byte of a photo's file is the image's own (up to a JPEG's EOI, a HEIF's own top-level boxes, a WebP's
 * RIFF chunk) or the video cut out of it (`video`, the motion photo's as motion.ts findMotion found it): that video
 * reaching to the file's end, and before it at most Samsung's "MotionPhoto_Data" marker, zero padding or the 8-byte
 * header of the box it sits in. False for anything else: data appended after the image that isn't that video (an
 * MP4 findMotion didn't find, a trailer after the video), a video inside the image's own bytes, a walk that breaks, a
 * TIFF, PNG or other format, a file too large to look through. A photo for which this is false isn't noted as read for a
 * place: what is in those bytes wasn't read.
 */
export async function onlyImageAnd(size: number, read: Read, video: { offset: number; length: number } | null): Promise<boolean> {
  if (size > XMP_SCAN_MAX) return false;
  const format = imageFormat(await read(0, Math.min(HEAD_BYTES, size)));
  const end = format === "jpeg" ? await jpegEnd(size, read) : format === "heic" || format === "avif" ? await heifEnd(size, read) : format === "webp" ? await webpEnd(size, read) : undefined;
  if (end === undefined || end > size) return false;
  if (end === size) return !video;
  if (!video || video.offset < end || video.offset + video.length !== size || video.offset - end > FILLER_MAX) return false;
  const gap = video.offset === end ? new Uint8Array(0) : await read(end, video.offset - end);
  if (gap.length !== video.offset - end) return false;
  if (gap.every((x) => x === 0)) return true;
  if (gap.length === SAMSUNG_MARK.length && at(gap, 0, SAMSUNG_MARK)) return true;
  return gap.length === 8 && boxType(gap, 4) === "mpvd" && be32(gap, 0) === size - end;
}
