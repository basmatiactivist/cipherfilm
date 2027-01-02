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
function exifHeaderAt(b: Uint8Array, p: number, riff: boolean): { n: number; len: number; jpeg?: true } {
  if (b[p] === 0xff && b[p + 1] === 0xe1 && at(b, p + 4, EXIF)) return { n: 1, len: 10, jpeg: true };
  if (b[p] === 0x69 && at(b, p, INFE)) {
    if (b[p + 4] === 2 && at(b, p + 12, EXIF_TYPE)) return { n: 1, len: 16 };
    if (b[p + 4] === 3 && at(b, p + 14, EXIF_TYPE)) return { n: 1, len: 18 };
  }
  if (riff && b[p] === 0x45 && at(b, p, RIFF_EXIF)) return { n: 1, len: 4 };
  return { n: 0, len: 0 };
}

/** Looks through a file fed to it in order, in pieces of any size (a marker across two pieces is found): for an XMP
 *  packet (`found`), how many EXIF blocks it holds (`exifBlocks`), and where the first JPEG EXIF segment starts
 *  (`jpegExifAt`, its FF E1 marker's offset in the file). */
export class XmpScan {
  private tail = new Uint8Array(0);
  private fed = 0; // bytes pushed so far
  private riff: boolean | undefined; // the file starts as a WebP (told by its first 12 bytes)
  found = false;
  exifBlocks = 0;
  jpegExifAt: number | undefined;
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
export async function scanFile(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, piece = 4 << 20): Promise<{ xmp: boolean; exifBlocks: number; jpegExifAt?: number }> {
  if (size > XMP_SCAN_MAX) return { xmp: true, exifBlocks: 0 };
  const scan = new XmpScan();
  for (let p = 0; p < size && !scan.found; p += piece) {
    const b = await read(p, Math.min(piece, size - p));
    if (b.length === 0) return { xmp: true, exifBlocks: scan.exifBlocks }; // shorter than it said: not known
    scan.push(b);
  }
  return { xmp: scan.found, exifBlocks: scan.exifBlocks, ...(scan.jpegExifAt !== undefined ? { jpegExifAt: scan.jpegExifAt } : {}) };
}

/** Whether the file may hold an XMP packet: one is found anywhere in it, or it is too large to look through. */
export async function mayHoldXmp(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, piece = 4 << 20): Promise<boolean> {
  return (await scanFile(size, read, piece)).xmp;
}

/**
 * Whether a TIFF structure (a TIFF file from `base` 0, or the one in a JPEG's EXIF segment) may point to a GPS block
 * that exifr doesn't read: exifr (7.1.3, TiffExif.parseIfd0Block) follows only IFD0's GPS pointer, never one in IFD1
 * or a later IFD of the chain (a multi-page TIFF's further pages, a JPEG's thumbnail IFD), nor the sub-IFDs (tag
 * 0x014A) an IFD may list. True for such a pointer, for sub-IFDs, and for a chain it can't walk to its end within
 * `limit` bytes from `base` (broken, a loop, more than 64 IFDs): then the file isn't noted as read.
 */
export async function laterIfdGps(base: number, limit: number, read: (offset: number, length: number) => Promise<Uint8Array>): Promise<boolean> {
  const h = await read(base, 8);
  if (h.length < 8) return true;
  const le = h[0] === 0x49 && h[1] === 0x49;
  if (!le && !(h[0] === 0x4d && h[1] === 0x4d)) return true;
  const u16 = (b: Uint8Array, o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (b: Uint8Array, o: number) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24 : ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) + b[o] * 2 ** 24);
  const seen = new Set<number>();
  for (let n = 0, off = u32(h, 4); off !== 0; n++) {
    if (n >= 64 || seen.has(off) || off < 8 || off + 2 > limit) return true;
    seen.add(off);
    const c = await read(base + off, 2);
    if (c.length < 2) return true;
    const count = u16(c, 0), len = count * 12 + 4;
    if (off + 2 + len > limit) return true;
    const e = await read(base + off + 2, len);
    if (e.length < len) return true;
    for (let i = 0; i < count; i++) {
      const tag = u16(e, i * 12);
      if (tag === 0x014a || (n > 0 && tag === 0x8825)) return true;
    }
    off = u32(e, count * 12);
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
