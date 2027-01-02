// Live Photos among files uploaded together (docs/MOTION.md): one share to the app, one run of the backup. The pairing
// itself is the web app's (@motion/pair findLivePairs: Apple's content identifier, else the same base name and capture
// times at most 1 second apart); here it reads through the native file reads, and the capture time is the file's own
// date, as the upload reads it (captureDate.ts fileDate), asked only for files whose base name meets one of the other
// kind. A file that can't be read just doesn't pair.
import { findLivePairs } from "@motion/pair";
import N from "../modules/cf-native/src/CfNativeModule";
import { bounded } from "./bounded";
import { fileDate } from "./captureDate";
import { kindOf } from "@shared/kind";

export interface PairFile { uri: string; name: string; size: number; mime: string; duration?: number }

const READ_MS = 60_000;
const INFO_MS = 30_000;

/** The Live Photo pairs among `files`: [photo index, video index] each. */
export function livePairsOf(files: PairFile[]): Promise<[number, number][]> {
  return findLivePairs(files.map((f) => ({
    name: f.name, mime: f.mime, size: f.size, duration: f.duration,
    read: (o: number, n: number) => bounded(N.readRange(f.uri, o, Math.min(n, f.size - o)), READ_MS),
    date: async () => {
      const video = kindOf(f) === "video";
      const info = await bounded(N.mediaInfo(f.uri, video), INFO_MS);
      return fileDate(info, video, f.uri, f.size);
    },
  })));
}
