// Apple Live Photos (docs/MOTION.md): a photo and a short MOV taken together, paired at upload by Apple's content
// identifier or, failing that, the same base name and a capture time at most 1 second apart. Plain TypeScript over a
// read(offset, length) callback, shared with the Android app.
import type { Read } from "./motion";

/** How much of a photo's start is looked through for Apple's MakerNote (JPEG: in APP1; an iPhone HEIC: near the start). */
export const PHOTO_HEAD = 1024 * 1024;
/** A Live Photo's MOV is a few MB: its metadata is read only from files up to this size. */
export const MOV_MAX = 64 * 1024 * 1024;
/** A Live Photo's video is about 3 seconds; anything longer than this is an ordinary video. */
export const MAX_LIVE_S = 15;

const ascii = (b: Uint8Array, at: number, n: number) => {
  let s = "";
  for (let i = 0; i < n && at + i < b.length; i++) s += String.fromCharCode(b[at + i]);
  return s;
};
const u16 = (b: Uint8Array, at: number, le: boolean) => (le ? b[at] | (b[at + 1] << 8) : (b[at] << 8) | b[at + 1]);
const u32 = (b: Uint8Array, at: number, le = false) =>
  le ? (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + b[at + 3] * 2 ** 24 : b[at] * 2 ** 24 + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

const ID_RE = /^[0-9A-Za-z-]{8,64}$/;
const clean = (s: string) => {
  const v = s.replace(/\0+$/, "").trim();
  return ID_RE.test(v) ? v.toUpperCase() : undefined;
};

const MAKER = "Apple iOS\0";

/** The content identifier in an Apple MakerNote found in `b` (tag 0x0011), or undefined. */
export function makerNoteId(b: Uint8Array): string | undefined {
  outer: for (let i = 0; i + 16 <= b.length; i++) {
    for (let j = 0; j < MAKER.length; j++) if (b[i + j] !== MAKER.charCodeAt(j)) continue outer;
    // "Apple iOS\0" 00 01 "MM" (or "II"), then the IFD at 14; offsets count from the MakerNote's start
    const order = ascii(b, i + 12, 2);
    const le = order === "II";
    if (!le && order !== "MM") continue;
    const ifd = i + 14;
    if (ifd + 2 > b.length) return undefined;
    const n = u16(b, ifd, le);
    if (n > 200) continue;
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (e + 12 > b.length) break;
      if (u16(b, e, le) !== 0x0011 || u16(b, e + 2, le) !== 2) continue;
      const count = u32(b, e + 4, le);
      if (count < 2 || count > 128) continue;
      const at = count <= 4 ? e + 8 : i + u32(b, e + 8, le);
      if (at + count > b.length) continue;
      return clean(ascii(b, at, count));
    }
  }
  return undefined;
}

/** A photo's content identifier (JPEG or HEIC), read from its first MiB. */
export async function photoContentId(size: number, read: Read): Promise<string | undefined> {
  if (size <= 0) return undefined;
  return makerNoteId(await read(0, Math.min(PHOTO_HEAD, size)));
}

interface Box { type: string; start: number; body: number; end: number }

/** The boxes directly inside b[from, to). */
function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    let size = u32(b, pos), head = 8;
    if (size === 1) { if (pos + 16 > to) break; size = u32(b, pos + 8) * 2 ** 32 + u32(b, pos + 12); head = 16; }
    else if (size === 0) size = to - pos;
    if (size < head || pos + size > to) break;
    out.push({ type: ascii(b, pos + 4, 4), start: pos, body: pos + head, end: pos + size });
    pos += size;
  }
  return out;
}

const KEY = "com.apple.quicktime.content.identifier";

/** The content identifier in a QuickTime `meta` box's body (hdlr, keys, ilst), or undefined. */
export function quickTimeMetaId(b: Uint8Array, meta: Box): string | undefined {
  // QuickTime's meta has no version/flags; ISO's has 4 bytes of them: try both
  for (const skip of [0, 4]) {
    const kids = boxes(b, meta.body + skip, meta.end);
    const keys = kids.find((k) => k.type === "keys"), ilst = kids.find((k) => k.type === "ilst");
    if (!keys || !ilst) continue;
    const count = u32(b, keys.body + 4);
    let pos = keys.body + 8, index = 0;
    for (let i = 1; i <= count && pos + 8 <= keys.end; i++) {
      const len = u32(b, pos);
      if (len < 8 || pos + len > keys.end) break;
      if (ascii(b, pos + 8, len - 8) === KEY) { index = i; break; }
      pos += len;
    }
    if (!index) return undefined;
    for (const item of boxes(b, ilst.body, ilst.end)) {
      if (u32(b, item.start + 4) !== index) continue;
      const data = boxes(b, item.body, item.end).find((d) => d.type === "data");
      if (!data || data.body + 8 > data.end) return undefined;
      return clean(ascii(b, data.body + 8, data.end - data.body - 8));
    }
  }
  return undefined;
}

/** A MOV's content identifier, from moov/meta (or moov/udta/meta). Reads the top-level box headers, then moov. */
export async function movieContentId(size: number, read: Read): Promise<string | undefined> {
  if (size <= 16 || size > MOV_MAX) return undefined;
  let pos = 0;
  for (let n = 0; n < 64 && pos + 8 <= size; n++) {
    const h = await read(pos, Math.min(16, size - pos));
    if (h.length < 8) return undefined;
    let len = u32(h, 0);
    if (len === 1 && h.length >= 16) len = u32(h, 8) * 2 ** 32 + u32(h, 12);
    else if (len === 0) len = size - pos;
    if (len < 8 || pos + len > size) return undefined;
    if (ascii(h, 4, 4) === "moov") {
      const b = await read(pos, len);
      const moov = boxes(b, 0, b.length)[0];
      if (!moov) return undefined;
      for (const k of boxes(b, moov.body, moov.end)) {
        if (k.type === "meta") { const id = quickTimeMetaId(b, k); if (id) return id; }
        if (k.type === "udta") for (const u of boxes(b, k.body, k.end)) if (u.type === "meta") { const id = quickTimeMetaId(b, u); if (id) return id; }
      }
      return undefined;
    }
    pos += len;
  }
  return undefined;
}

/** One file of an upload batch, as the pairing needs it. */
export interface Candidate {
  kind: "image" | "video" | "other";
  name: string;
  /** capture time, ms since epoch */
  ts?: number;
  /** seconds, videos */
  duration?: number;
  contentId?: string;
}

/** The base name for pairing: without its extension, case ignored (IMG_1234.HEIC and IMG_1234.MOV). */
export const baseName = (name: string) => name.replace(/^.*[\\/]/, "").replace(/\.[^.]{1,5}$/, "").toLowerCase();

/** Photos that look like a Live Photo's still (HEIC or JPEG) and videos that look like its MOV. */
export const livePhotoKind = (name: string, mime: string) => /^image\/(heic|heif|jpeg)$/i.test(mime) || /\.(heic|heif|jpe?g)$/i.test(name);
export const liveMovieKind = (name: string, mime: string) => /^video\/quicktime$/i.test(mime) || /\.mov$/i.test(name);

/**
 * Pairs photos with their Live Photo videos: [photo index, video index] each. By content identifier first; then by the
 * same base name with both capture times known and at most 1 s apart, where neither has an identifier the other
 * doesn't share. One to one; a video longer than MAX_LIVE_S never pairs.
 */
export function pairLive(files: Candidate[]): [number, number][] {
  const out: [number, number][] = [];
  const used = new Set<number>();
  const photos = files.map((f, i) => ({ f, i })).filter(({ f }) => f.kind === "image");
  const videos = files.map((f, i) => ({ f, i })).filter(({ f }) => f.kind === "video" && !(typeof f.duration === "number" && f.duration > MAX_LIVE_S));
  const take = (p: number, v: number) => { out.push([p, v]); used.add(p); used.add(v); };
  for (const p of photos) {
    if (!p.f.contentId) continue;
    const match = videos.filter((v) => !used.has(v.i) && v.f.contentId === p.f.contentId);
    if (match.length === 1) take(p.i, match[0].i);
  }
  for (const p of photos) {
    if (used.has(p.i) || typeof p.f.ts !== "number") continue;
    const b = baseName(p.f.name);
    const match = videos.filter((v) => !used.has(v.i) && baseName(v.f.name) === b && typeof v.f.ts === "number" && Math.abs(v.f.ts - p.f.ts!) <= 1000
      && !(p.f.contentId && v.f.contentId && p.f.contentId !== v.f.contentId));
    if (match.length === 1) take(p.i, match[0].i);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** One file of an upload batch, as findLivePairs reads it. */
export interface BatchFile {
  name: string;
  mime: string;
  size: number;
  read: Read;
  /** the capture time, ms since epoch, as the upload would set it from the file's own date; asked only for files whose
   *  base name is shared with a file of the other kind */
  date: () => Promise<number | undefined>;
  /** seconds, when known without reading (Android's media library) */
  duration?: number;
}

/**
 * The Live Photo pairs in one batch (one web upload, one share to the Android app, one backup run): [photo index,
 * video index] each. Reads only HEIC/JPEG photos and QuickTime movies (up to MOV_MAX), and only when the batch has
 * both: content identifiers from each, dates only where base names meet. A file that can't be read just doesn't pair.
 */
export async function findLivePairs(files: BatchFile[]): Promise<[number, number][]> {
  const photos = files.map((f, i) => ({ f, i })).filter(({ f }) => f.size > 0 && livePhotoKind(f.name, f.mime));
  const videos = files.map((f, i) => ({ f, i })).filter(({ f }) => f.size > 0 && f.size <= MOV_MAX && liveMovieKind(f.name, f.mime));
  if (!photos.length || !videos.length) return [];
  const cands: (Candidate & { index: number })[] = [];
  const safe = async <T>(p: () => Promise<T>): Promise<T | undefined> => { try { return await p(); } catch { return undefined; } };
  const videoNames = new Set(videos.map(({ f }) => baseName(f.name))), photoNames = new Set(photos.map(({ f }) => baseName(f.name)));
  for (const { f, i } of photos) {
    const contentId = await safe(() => photoContentId(f.size, f.read));
    const ts = videoNames.has(baseName(f.name)) ? await safe(f.date) : undefined;
    cands.push({ index: i, kind: "image", name: f.name, contentId, ts });
  }
  for (const { f, i } of videos) {
    const contentId = await safe(() => movieContentId(f.size, f.read));
    const ts = photoNames.has(baseName(f.name)) ? await safe(f.date) : undefined;
    cands.push({ index: i, kind: "video", name: f.name, contentId, ts, duration: f.duration });
  }
  return pairLive(cands).map(([p, v]) => [cands[p].index, cands[v].index] as [number, number]);
}
