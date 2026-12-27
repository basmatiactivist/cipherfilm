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

/** Looks for an XMP packet in a file fed to it in order, in pieces of any size (a marker across two pieces is found). */
export class XmpScan {
  private tail = new Uint8Array(0);
  found = false;
  push(chunk: Uint8Array): void {
    if (this.found || chunk.length === 0) return;
    const b = new Uint8Array(this.tail.length + chunk.length);
    b.set(this.tail);
    b.set(chunk, this.tail.length);
    if (holdsMark(b)) { this.found = true; this.tail = new Uint8Array(0); return; }
    this.tail = b.slice(Math.max(0, b.length - XMP_OVERLAP));
  }
}

/** Files up to this size are looked through for XMP at upload on the web; a larger one counts as holding some. */
export const XMP_SCAN_MAX = 256 * 1024 * 1024;

/** Whether the file may hold an XMP packet: one is found anywhere in it, or it is too large to look through. */
export async function mayHoldXmp(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, piece = 4 << 20): Promise<boolean> {
  if (size > XMP_SCAN_MAX) return true;
  const scan = new XmpScan();
  for (let at = 0; at < size && !scan.found; at += piece) {
    const b = await read(at, Math.min(piece, size - at));
    if (b.length === 0) return true; // shorter than it said: not known
    scan.push(b);
  }
  return scan.found;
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
