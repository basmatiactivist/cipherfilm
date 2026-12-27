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
