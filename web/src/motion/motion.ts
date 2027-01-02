// Motion photos (docs/MOTION.md): finds the short video appended to an Android motion photo (Google's XMP
// MicroVideo or MotionPhoto directory, Samsung's MotionPhoto_Data trailer). Plain TypeScript over a read(offset,
// length) callback, so the web (File.slice), the Android app (native readRange) and the viewer (a decrypted part of
// the original) all use the same code. Whatever points at the video, its bytes must walk as an MP4/QuickTime file.

export type Read = (offset: number, length: number) => Promise<Uint8Array>;

/** Where the video is inside the file. */
export interface Found { offset: number; length: number }

/** How much of the file's start is looked through for the XMP packet (it sits in the first segments of a JPEG). */
export const HEAD = 256 * 1024;
/** How much of the end is looked through for Samsung's marker or, with markers but no usable offset, an MP4. */
export const TAIL = 8 * 1024 * 1024;
/** A motion photo's video is a few MB; anything this large is not taken for one. */
export const MAX_MOTION = 64 * 1024 * 1024;

const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis", "mif2", "miaf"]);

const ascii = (b: Uint8Array, at: number, n: number) => {
  let s = "";
  for (let i = 0; i < n; i++) s += String.fromCharCode(b[at + i]);
  return s;
};
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const printable = (b: Uint8Array, at: number) => {
  for (let i = 0; i < 4; i++) { const c = b[at + i]; if (c < 0x20 || c > 0x7e) return false; }
  return true;
};

/**
 * Walks the boxes of an MP4 that starts at `at` in `b` (to `limit`). Returns where the walk ended (the end of the
 * last well-formed box) when the first box is `ftyp` with a video brand and a `moov` box was seen; else -1. A
 * trailer after the video (Samsung's SEFT block) isn't a box and ends the walk.
 */
export function mp4End(b: Uint8Array, at: number, limit = b.length, budget?: Budget, seen?: Set<number>): number {
  let pos = at, first = true, moov = false;
  while (pos + 8 <= limit) {
    if (budget && budget.boxes-- <= 0) return -1;
    if (seen && !first) seen.add(pos);
    let size = u32(b, pos);
    if (!printable(b, pos + 4)) break;
    const type = ascii(b, pos + 4, 4);
    let head = 8;
    if (size === 1) {
      if (pos + 16 > limit) break;
      const hi = u32(b, pos + 8), lo = u32(b, pos + 12);
      if (hi > 0x1fffff) break;
      size = hi * 2 ** 32 + lo;
      head = 16;
    } else if (size === 0) size = limit - pos; // to the end
    if (size < head || pos + size > limit) break;
    if (first) {
      if (type !== "ftyp" || size < 16) return -1;
      if (HEIF_BRANDS.has(ascii(b, pos + 8, 4))) return -1;
      first = false;
    }
    if (type === "moov") moov = true;
    pos += size;
  }
  return !first && moov ? pos : -1;
}

/** Text of the XMP packet(s) in the head, or "" (as Latin-1; the attributes looked for are ASCII). */
function xmpText(head: Uint8Array): string {
  const s = ascii(head, 0, head.length);
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const a = s.indexOf("<x:xmpmeta", from);
    if (a < 0) break;
    const z = s.indexOf("</x:xmpmeta>", a);
    out.push(s.slice(a, z < 0 ? s.length : z));
    if (z < 0) break;
    from = z;
  }
  return out.join("\n");
}

const attr = (x: string, name: string): string | undefined => {
  // attribute form (name="v") or element form (<name>v</name>)
  const re = new RegExp(`${name.replace(":", "\\:")}\\s*=\\s*["']([^"']*)["']|<${name.replace(":", "\\:")}>([^<]*)<`);
  const m = re.exec(x);
  return m ? (m[1] ?? m[2]) : undefined;
};
const int = (v: string | undefined) => (v !== undefined && /^\s*\d+\s*$/.test(v) ? parseInt(v, 10) : undefined);

/** The offset from the end of the file the XMP gives, if any; and whether it names the photo a motion photo at all. */
export function xmpMotion(head: Uint8Array): { fromEnd?: number; marked: boolean } {
  const x = xmpText(head);
  if (!x) return { marked: false };
  const micro = attr(x, "GCamera:MicroVideo"), off = int(attr(x, "GCamera:MicroVideoOffset"));
  const mp = attr(x, "Camera:MotionPhoto") ?? attr(x, "GCamera:MotionPhoto");
  const marked = micro === "1" || mp === "1" || off !== undefined;
  // the directory: items in file order; the video starts its own length plus all later items' lengths before the end
  const items = [...x.matchAll(/<Container:Item\b[\s\S]*?(?:\/>|<\/Container:Item>)/g)].map((m) => m[0]);
  const at = items.findIndex((it) => /Item:Semantic\s*=\s*["']MotionPhoto["']|<Item:Semantic>MotionPhoto</.test(it));
  if (at >= 0) {
    let sum = 0, ok = true;
    for (const it of items.slice(at)) {
      const len = int(attr(it, "Item:Length"));
      if (len === undefined) { ok = false; break; }
      sum += len;
    }
    if (ok && sum > 0) return { fromEnd: sum, marked: true };
  }
  if (off !== undefined && off > 0) return { fromEnd: off, marked: true };
  return { marked };
}

const SAMSUNG = "MotionPhoto_Data";

/** The last position of `needle` (ASCII) in `b`, or -1. */
function lastIndex(b: Uint8Array, needle: string): number {
  const n = needle.length;
  outer: for (let i = b.length - n; i >= 0; i--) {
    for (let j = 0; j < n; j++) if (b[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** What a search may still spend: box reads over all its walks. */
type Budget = { boxes: number };

// searchTail looks at this many "ftyp" candidates and reads this many boxes in all: a crafted tail of many tiny ftyp
// boxes would otherwise cost a walk to the end of the buffer for each one.
const SEARCH_MAX_CANDS = 64;
const SEARCH_MAX_BOXES = 200_000;

/** In bytes from the end of a file (`tail` starts at file offset `base`, `size` in all): the earliest MP4 whose box
 *  walk checks out and ends within 64 KiB of the end. Never one that starts the file (a HEIC is itself one). */
export function searchTail(tail: Uint8Array, base: number, size: number): Found | null {
  // A box start that an earlier walk (past its first box) went over can't begin a video that passes: its walk would
  // end where that one did, having seen at most the moov boxes that one saw, so it is skipped without a walk.
  const budget: Budget = { boxes: SEARCH_MAX_BOXES }, over = new Set<number>();
  let cands = 0;
  for (let p = 4; p + 12 <= tail.length; p++) {
    if (tail[p] !== 0x66 || tail[p + 1] !== 0x74 || tail[p + 2] !== 0x79 || tail[p + 3] !== 0x70) continue; // "ftyp"
    const at = p - 4;
    if (base + at === 0 || over.has(at)) continue;
    if (++cands > SEARCH_MAX_CANDS || budget.boxes <= 0) return null;
    const end = mp4End(tail, at, tail.length, budget, over);
    if (end > 0 && base + end >= size - 64 * 1024) return { offset: base + at, length: end - at };
  }
  return null;
}

/**
 * Finds the video of an Android motion photo, or null. Reads at most the head (XMP) and the tail of the file. A file
 * without any motion marker is never searched (an MP4 just appended to some JPEG isn't taken for one), except with
 * `anyTail` (the viewer's look at an older upload, which has only the tail).
 */
export async function findMotion(size: number, read: Read): Promise<Found | null> {
  if (size < 64) return null;
  const head = await read(0, Math.min(HEAD, size));
  const sig = head[0] === 0xff && head[1] === 0xd8 ? "jpeg" : ascii(head, 4, 4) === "ftyp" ? "heif" : "";
  if (!sig) return null;
  const xmp = xmpMotion(head);
  const tailStart = Math.max(0, size - TAIL);
  let tail: Uint8Array | undefined;
  const getTail = async () => (tail ??= await read(tailStart, size - tailStart));
  if (xmp.fromEnd !== undefined && xmp.fromEnd < size && xmp.fromEnd <= MAX_MOTION) {
    const at = size - xmp.fromEnd;
    const b = await read(at, xmp.fromEnd);
    const end = mp4End(b, 0);
    if (end > 0) return { offset: at, length: end };
  }
  const t = await getTail();
  const s = lastIndex(t, SAMSUNG);
  if (s >= 0) {
    const at = s + SAMSUNG.length;
    const end = mp4End(t, at);
    if (end > 0) return { offset: tailStart + at, length: end - at };
  }
  if (!xmp.marked && s < 0) return null;
  return searchTail(t, tailStart, size);
}

/** The viewer's look at an older upload: only the decrypted end of the original is at hand (`tail`, from file offset
 *  `base`). The file must start as a JPEG or HEIF (`head`: its first bytes, when known). */
export function findMotionInTail(tail: Uint8Array, base: number, size: number): Found | null {
  const t = base === 0 ? tail.subarray(0, size) : tail;
  const s = lastIndex(t, SAMSUNG);
  if (s >= 0) {
    const at = s + SAMSUNG.length;
    const end = mp4End(t, at);
    if (end > 0) return { offset: base + at, length: end - at };
  }
  const f = searchTail(t, base, size);
  return f && f.length <= MAX_MOTION ? f : null;
}

/** The file name for the extracted video: the photo's, with ".mp4" (PXL_1.MP.jpg -> PXL_1.MP.mp4). */
export const motionName = (photo: string) => (photo.replace(/\.[^./\\]{1,5}$/, "") || "motion") + ".mp4";
