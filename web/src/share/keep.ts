// "Save to my library" (docs/SHARING.md §19, WP8): a copy of someone else's shared photo or video becomes the
// account's own. The file is fetched as the share allows it (the original where it is shared, else the preview as a
// JPEG), decrypted here, and uploaded like any new file: a new item with a new item key wrapped under this account's
// master key, counted toward this account's storage, and from then on the account's to edit, share or delete. The
// copy keeps the capture date the share shows and, only when the share included places, the place.
import type { Item } from "../items";
import type { ItemMeta } from "../media";
import { previewName } from "../downloads";
import { motionRef } from "../motion/link";

/** The copy's metadata from what the upload read in the file and the share's copy of the details. `original`: the
 *  saved file is the original (not the preview). The date is the shared one; the place only where the share has one
 *  (a place read from the file but not shared is dropped, and the copy then counts as maybe holding one, so sharing it
 *  again without places leaves the file out); an edit (turned, cropped) only goes along with the original, whose
 *  pixels it applies to (a preview is drawn already edited). */
export function keepMeta(read: ItemMeta, shared: Partial<ItemMeta> | undefined, original: boolean): ItemMeta {
  const m: ItemMeta = { ...read };
  if (shared && typeof shared.capture_ts === "number" && Number.isFinite(shared.capture_ts) && shared.capture_ts > 0) m.capture_ts = shared.capture_ts;
  if (shared?.gps && typeof shared.gps.lat === "number" && typeof shared.gps.lon === "number") {
    m.gps = { lat: shared.gps.lat, lon: shared.gps.lon };
  } else if (m.gps) {
    delete m.gps;
    delete m.gps_read;
  }
  if (original && shared?.edit) m.edit = shared.edit;
  else delete m.edit;
  delete m.orig;
  delete m.archived;
  delete m.locked;
  delete m.mv;
  // the links of a motion photo are the upload's to write, to the copy's own ids (never the shared ones)
  delete m.motion;
  delete m.motion_of;
  return m;
}

/** The shared photo's linked video to copy with it: only with the photo's original (a preview has no moving part), and
 *  only a readable video whose original the share gives out. */
export function keptPart(it: Item, part: Item | undefined): Item | undefined {
  if (!part || it.noOriginal || it.kind !== "image" || part.kind !== "video" || part.noOriginal || part.broken || !part.itemKey || !part.meta) return undefined;
  return part;
}

/** A shared item whose copy this account may make: someone else's, readable. */
export const keepable = (it: Item, self: string): boolean => !!it.src && !it.broken && !!it.itemKey && !!it.meta && it.addedBy !== self;

/** Saves one shared item into the account's library; resolves with the new item's id. */
export async function saveToLibrary(it: Item): Promise<string> {
  if (!it.src || it.broken || !it.itemKey || !it.meta) throw new Error("This photo can't be saved.");
  const name = it.noOriginal ? previewName(it.meta.name || "photo") : it.meta.name || "item";
  let blob: Blob;
  let type: string;
  if (it.noOriginal) {
    const { previewBytes } = await import("../cache");
    blob = new Blob([await previewBytes(it) as BlobPart]);
    type = "image/jpeg";
  } else {
    const { fetchOriginal } = await import("../items");
    blob = await fetchOriginal(it);
    type = it.meta.mime || "application/octet-stream";
  }
  const file = new File([blob], name, { type, lastModified: it.meta.lastModified || it.meta.capture_ts || Date.now() });
  const { uploadFile, fetchOriginal, motionPart } = await import("../items");
  const original = !it.noOriginal;
  // a motion photo's video (docs/MOTION.md), as the share links it: copied too and linked to the new photo; never
  // taken out of the file again (where the share left the video out, the copy stays a still)
  const part = keptPart(it, motionPart(it));
  let pair: File | undefined;
  if (part) {
    try {
      pair = new File([await fetchOriginal(part)], part.meta!.name || "motion.mp4", { type: part.meta!.mime || "video/mp4", lastModified: part.meta!.lastModified || Date.now() });
    } catch { pair = undefined; } // the photo is saved anyway, as a still
  }
  const id = await uploadFile(file, () => {}, undefined, {
    meta: (m) => keepMeta(m, it.meta, original), noMotion: true,
    ...(pair && part ? { pair, pairMeta: (m: ItemMeta) => keepMeta(m, part.meta, true), pairFrom: motionRef(it.meta)?.from ?? "pair" } : {}),
  });
  noteSaved(it);
  return id;
}

/** Saves several, one after another; skips what this tab saved already. Resolves with how many were saved. */
const saved = new Set<string>();
export async function saveAllToLibrary(items: Item[], self: string, onProgress?: (done: number, total: number) => void, stop?: { cancelled: boolean }): Promise<{ saved: number; skipped: number }> {
  const todo = items.filter((it) => keepable(it, self) && !saved.has(`${it.src!.key}:${it.id}`));
  let n = 0;
  for (const it of todo) {
    if (stop?.cancelled) break;
    await saveToLibrary(it);
    saved.add(`${it.src!.key}:${it.id}`);
    onProgress?.(++n, todo.length);
  }
  return { saved: n, skipped: items.length - todo.length };
}
export const noteSaved = (it: Item) => { if (it.src) saved.add(`${it.src.key}:${it.id}`); };
export const forgetSaved = () => saved.clear();
