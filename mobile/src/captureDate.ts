// When a photo or video from this phone was taken, by the same order as on the web (web/src/places/captureDate.ts):
// the file's own date (EXIF, or the video's creation time), then the phone's media library (DATE_TAKEN, DATE_MODIFIED,
// DATE_ADDED), only then the upload. Files saved from other apps often have no date of their own.
import { captureDate, exifCapture, parseRetrieverDate, videoDate, type DateSource } from "@places/captureDate";
import N from "../modules/cf-native/src/CfNativeModule";
import { bounded } from "./bounded";

export type MediaInfo = Awaited<ReturnType<typeof N.mediaInfo>>;

/** The date in the file itself: EXIF for a photo; for a video Android's reading of mvhd, else the reader the web uses
 *  (QuickTime's creation date, mvhd), through the native file reads. */
export async function fileDate(info: MediaInfo, video: boolean, uri: string, size: number): Promise<number | undefined> {
  if (!video) return exifCapture(info.exif);
  const android = parseRetrieverDate(info.videoDate);
  if (android !== undefined || !(size > 0)) return android;
  return bounded(videoDate(size, (offset, length) => N.readRange(uri, offset, Math.min(length, size - offset))), 30_000).catch(() => undefined);
}

/** The date an upload gets, and where it came from. */
export async function uploadDate(info: MediaInfo, video: boolean, uri: string, size: number, now: number): Promise<{ ts: number; source: DateSource }> {
  return captureDate(await fileDate(info, video, uri, size), info.phone, now);
}
