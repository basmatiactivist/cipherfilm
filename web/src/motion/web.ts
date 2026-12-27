// The web app's side of motion photos (docs/MOTION.md): Live Photo pairs in an upload, the "Play motion photos"
// setting, and the look into an older upload's own file for its video.
import { readMeta, kindOf } from "../media";
import { fetchOriginal, motionPart, type Item } from "../items";
import { onClear } from "../player";
import { findLivePairs } from "./pair";
import { findMotionInTail } from "./motion";
export { motionAutoplay, reducedMotion, setMotionAutoplay, useMotionAutoplay } from "./setting";

/** The Live Photo pairs among files chosen together: [photo index, MOV index]. */
export function livePairs(files: File[]): Promise<[number, number][]> {
  return findLivePairs(files.map((f) => ({
    name: f.name, mime: f.type, size: f.size,
    read: async (o: number, n: number) => new Uint8Array(await f.slice(o, o + n).arrayBuffer()),
    date: async () => (kindOf(f) === "other" ? undefined : (await readMeta(f)).capture_ts),
  })));
}

// ---- older uploads: the video in the photo's own file ----

/** Photos looked into: only a JPEG or HEIC of at most two parts (8 MiB), whose original this account may fetch. */
export function mayHoldMotion(it: Item): boolean {
  if (it.broken || it.kind !== "image" || it.noOriginal || motionPart(it) || it.meta?.motion) return false;
  const m = it.meta;
  const jpegOrHeic = /^image\/(jpeg|heic|heif)$/i.test(m?.mime ?? "") || /\.(jpe?g|heic|heif)$/i.test(m?.name ?? "");
  return jpegOrHeic && it.segment_count >= 1 && it.segment_count <= 2 && it.size > 0;
}

// by item id: a blob URL of the decrypted video, or null; this tab only, gone at every lock (player.ts clearPlayer)
const probes = new Map<string, Promise<string | null>>();
onClear.add(() => {
  for (const p of probes.values()) p.then((u) => u && URL.revokeObjectURL(u), () => {});
  probes.clear();
});

/** The video inside an older upload's own file (in memory, never uploaded), as a URL to play; null if none. */
export function embeddedMotion(it: Item): Promise<string | null> {
  let p = probes.get(it.id);
  if (!p) {
    p = (async () => {
      const bytes = new Uint8Array(await (await fetchOriginal(it)).arrayBuffer());
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
      const heif = bytes.length > 12 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp";
      const f = jpeg || heif ? findMotionInTail(bytes, 0, bytes.length) : null;
      return f ? URL.createObjectURL(new Blob([bytes.slice(f.offset, f.offset + f.length)], { type: "video/mp4" })) : null;
    })().catch(() => null);
    probes.set(it.id, p);
  }
  return p;
}
