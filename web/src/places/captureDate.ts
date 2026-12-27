// When a photo or video was taken, for the timeline (capture_ts in the item's encrypted metadata). One order, on the
// web and on Android, from the most to the least telling:
//   1. the file's own date: EXIF DateTimeOriginal, then CreateDate, then DateTime (ModifyDate), each with its offset
//      when the file has one; for a video the QuickTime creation date (com.apple.quicktime.creationdate), then the
//      mvhd creation time;
//   2. on Android, what the phone's media library knows: DATE_TAKEN;
//   3. when the file was saved on the device (DATE_MODIFIED on Android, the dropped file's lastModified on the web);
//   4. when the phone's media library first saw it (DATE_ADDED);
//   5. only then the time of the upload.
// Files saved from social apps, screenshots and edited exports often carry no date at all; without 2–4 they landed on
// the day they were uploaded. Here because the MP4 reading shares videoLocation's box walker (and the @places alias
// with the Android app).
import { children, metaStrings, moovOf, u32, type ReadAt } from "./videoLocation";

export type DateSource = "file" | "taken" | "modified" | "added" | "upload";

const DAY = 86_400_000;
const MIN = Date.UTC(1905, 0, 1); // an MP4 counts from 1904, and 0 there means "not set"
const MAX = 8.64e15; // the largest Date

/** A date that can be a real one: not before 1905, not the 1970 epoch (a zero in a Unix-time field, in any time
 *  zone), within what a Date can hold. */
export const plausible = (ts: unknown): ts is number =>
  typeof ts === "number" && Number.isFinite(ts) && ts >= MIN && ts <= MAX && Math.abs(ts) >= DAY;

/** "+02:00", "-0530", "Z": minutes east of UTC; undefined for anything else. */
function offsetMinutes(v: string | null | undefined): number | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (s === "Z") return 0;
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(s);
  if (!m || +m[2] > 14 || +m[3] > 59) return undefined;
  return (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]);
}

/** Calendar parts as a time: in the given offset, else in this device's time zone (as cameras write it); undefined
 *  when the parts aren't a real date ("0000:00:00 00:00:00", the 31st of February). */
function at(y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number, offset: number | undefined): number | undefined {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return undefined;
  const utc = new Date(Date.UTC(y, mo - 1, d, h, mi, Math.min(s, 59), ms));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return undefined;
  if (offset !== undefined) return utc.getTime() - offset * 60_000;
  const local = new Date(y, mo - 1, d, h, mi, Math.min(s, 59), ms);
  local.setFullYear(y); // two-digit years would land in the 1900s
  return local.getTime();
}

/** An EXIF date ("2024:05:01 14:03:09", also with "-" and fractions), with its OffsetTime* value when there is one.
 *  Some software leaves out the leading zero or puts a blank there ("2024:05:01 9:03:09", "2024:05:01  9:03:09"):
 *  read like the camera's, as the earlier reader did. */
export function parseExifDate(v: unknown, offset?: string | null): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^\s*(\d{4})[:-] ?(\d{1,2})[:-] ?(\d{1,2})[ T] ?(\d{1,2}): ?(\d{1,2}): ?(\d{1,2})(?:\.(\d{1,3})\d*)?\s*(Z|[+-]\d\d:?\d\d)?\s*$/.exec(v);
  if (!m) return undefined;
  const ts = at(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], m[7] ? +m[7].padEnd(3, "0") : 0, offsetMinutes(m[8] ?? offset));
  return plausible(ts) ? ts : undefined;
}

/** The EXIF fields that date a photo, as the file has them (strings, unparsed). */
export interface ExifDates {
  DateTimeOriginal?: string | null; OffsetTimeOriginal?: string | null;
  CreateDate?: string | null; OffsetTimeDigitized?: string | null;
  /** DateTime (0x0132), which exifr calls ModifyDate */
  ModifyDate?: string | null; OffsetTime?: string | null;
}

/** The photo's date from its EXIF: DateTimeOriginal, then CreateDate, then DateTime, each with its own offset. */
export function exifCapture(x: ExifDates | null | undefined): number | undefined {
  if (!x) return undefined;
  return parseExifDate(x.DateTimeOriginal, x.OffsetTimeOriginal) ?? parseExifDate(x.CreateDate, x.OffsetTimeDigitized) ?? parseExifDate(x.ModifyDate, x.OffsetTime);
}

/** "2023-05-01T12:34:56+0200" (QuickTime's creationdate, ISO 8601); without a zone in this device's time zone. */
export function parseIsoDate(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^\s*(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3})\d*)?)?\s*(Z|[+-]\d\d:?\d\d)?\s*$/.exec(v);
  if (!m) return undefined;
  const ts = at(+m[1], +m[2], +m[3], +m[4], +m[5], m[6] ? +m[6] : 0, m[7] ? +m[7].padEnd(3, "0") : 0, offsetMinutes(m[8]));
  return plausible(ts) ? ts : undefined;
}

/** Android's video date (MediaMetadataRetriever METADATA_KEY_DATE, "20230501T123456.000Z", from the mvhd box, UTC). */
export function parseRetrieverDate(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^\s*(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(?:\.(\d{1,3}))?Z?\s*$/.exec(v);
  if (!m) return undefined;
  const ts = at(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], m[7] ? +m[7].padEnd(3, "0") : 0, 0);
  return plausible(ts) ? ts : undefined;
}

const EPOCH_1904 = 2_082_844_800; // seconds from 1904-01-01 to 1970-01-01

/** A video's own date inside its moov box: the QuickTime creation date (with the zone it was filmed in), then the
 *  mvhd creation time. 0, 1904 and a 1970 written as 0 are no date. */
export function dateInMoov(moov: Uint8Array): number | undefined {
  const boxes = children(moov, 0, moov.length);
  for (const box of boxes) {
    const metas = box.type === "meta" ? [box] : box.type === "udta" ? children(moov, box.start, box.end).filter((c) => c.type === "meta") : [];
    for (const m of metas) for (const v of metaStrings(moov, m, "com.apple.quicktime.creationdate")) {
      const ts = parseIsoDate(v);
      if (ts !== undefined) return ts;
    }
  }
  const mvhd = boxes.find((b) => b.type === "mvhd");
  if (!mvhd || mvhd.end - mvhd.start < 8) return undefined;
  const v1 = moov[mvhd.start] === 1;
  if (v1 && mvhd.end - mvhd.start < 12) return undefined;
  const secs = v1 ? u32(moov, mvhd.start + 4) * 2 ** 32 + u32(moov, mvhd.start + 8) : u32(moov, mvhd.start + 4);
  if (secs === 0 || secs === EPOCH_1904) return undefined;
  const ts = (secs - EPOCH_1904) * 1000;
  return plausible(ts) ? ts : undefined;
}

/** The video's own date, read through `read` (only the box headers and the moov box); undefined: none, or unreadable. */
export async function videoDate(size: number, read: ReadAt): Promise<number | undefined> {
  try {
    const moov = await moovOf(size, read);
    return moov ? dateInMoov(moov) : undefined;
  } catch {
    return undefined;
  }
}

/** What the device knows of the file, in ms since 1970 (null or 0: not known). */
export interface DeviceDates { taken?: number | null; modified?: number | null; added?: number | null }

/** The capture time by the order above. `file`: the date from the file itself (already checked); `now`: the upload.
 *  The device's dates count only up to a day past `now` (a file can't be saved after it was uploaded). */
export function captureDate(file: number | null | undefined, device: DeviceDates | null | undefined, now: number): { ts: number; source: DateSource } {
  if (plausible(file)) return { ts: file, source: "file" };
  const ok = (ts: unknown): ts is number => plausible(ts) && ts <= now + DAY;
  if (ok(device?.taken)) return { ts: Math.round(device.taken), source: "taken" };
  if (ok(device?.modified)) return { ts: Math.round(device.modified), source: "modified" };
  if (ok(device?.added)) return { ts: Math.round(device.added), source: "added" };
  return { ts: now, source: "upload" };
}
