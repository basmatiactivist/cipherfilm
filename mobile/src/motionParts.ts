// Motion photos and Live Photos in the lists the app shows (docs/MOTION.md): a photo's linked video (@motion/link
// linkMotion: both name each other, both in the same list) is left out of every screen and kept here for its photo,
// by the photo's object (the viewer, the grid's Live badge) and by the photo's id per list, so trash, restore, delete
// for good and moves take it along. A shared album's list is linked the same way, per share. Ids and item objects
// only; the item keys belong to the lists that hold them (library.ts, sharesStore.ts) and go with them.
import { linkMotion, withParts } from "@motion/link";
import type { Item } from "./library";

const partOf = new WeakMap<Item, Item>();
let libParts = new Map<string, Item>();
let trashParts = new Map<string, Item>();
let shareParts = new Map<string, Map<string, Item>>();

/** Leaves the linked videos out of a list and notes them for their photos (their objects). */
export function linkParts(items: Item[]): { shown: Item[]; parts: Map<string, Item> } {
  const r = linkMotion(items);
  for (const it of r.shown) {
    const v = it.kind === "image" ? r.parts.get(it.id) : undefined;
    if (v) partOf.set(it, v); else partOf.delete(it);
  }
  return r;
}

/** The library's linked videos, by photo id (the whole list, locked ones too: libraryStore.ts). */
export function setLibraryParts(parts: Map<string, Item>) { libParts = parts; }
export function setTrashParts(parts: Map<string, Item>) { trashParts = parts; }
export function setShareParts(shareId: string, parts: Map<string, Item>) { shareParts = new Map(shareParts).set(shareId, parts); }

/** The library's linked videos (for what counts the whole library: the backup's list of what is there already). */
export const libraryParts = (): Item[] => [...libParts.values()];

/** The photo's moving part, when it has one in the same list. A copy of the photo made on screen (a favorite marked)
 *  is found by its id in the library or the trash, a shared one in its share. */
export function motionPart(it: Item): Item | undefined {
  const v = partOf.get(it);
  if (v || it.kind !== "image") return v;
  if (it.share) return shareParts.get(it.share.id)?.get(it.id);
  return libParts.get(it.id) ?? trashParts.get(it.id);
}

/** The ids with the linked videos of the photos among them added: trash and moves take the library's, restore and
 *  delete for good the trash's. */
export function withMotion(ids: Iterable<string>, where: "library" | "trash" | "both"): string[] {
  if (where === "library") return withParts(ids, libParts);
  if (where === "trash") return withParts(ids, trashParts);
  return withParts(withParts(ids, libParts), trashParts);
}

/** The video row of a shared album's photo, if the photo has one linked in that share. */
export const sharePart = (shareId: string, photoId: string): Item | undefined => shareParts.get(shareId)?.get(photoId);

/** Every lock and sign-out: the lists go, these with them. */
export function forgetParts() {
  libParts = new Map(); trashParts = new Map(); shareParts = new Map();
}
