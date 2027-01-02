// Which own photos may be offered for a share (docs/SHARING.md §3.4): a leaf, so the store, upkeep and adding can all
// use it.
import { writable, type Item } from "../items";

/** Whether an item can go into a share at all: an own, readable photo, not a shared copy, not in the trash or the
 *  locked folder (planAdd skips the rest). */
export const addable = (it: Item): boolean => !it.src && writable(it) && !it.trashed_at && it.meta!.locked !== true;

/** The photos of an own album that sharing it may offer: the album's list of ids comes from the server
 *  unauthenticated, so this is only what is offered, never added without the person choosing the photos on screen
 *  (AddDialog, the first link's form). Archived photos are left out: the person put them out of sight, and a server
 *  could list any of them in the album. */
export function albumPhotos(itemIds: readonly string[], library: readonly Item[]): Item[] {
  const lib = new Map(library.map((i) => [i.id, i]));
  return [...new Set(itemIds)].map((id) => lib.get(id)).filter((i): i is Item => !!i && !i.broken && addable(i) && i.meta?.archived !== true);
}

/** The selection after the offered list changed while the dialog is shown (a refresh, a live update): what the person
 *  left out stays out, and a photo new to the list starts unselected, so a change from the server never selects one. */
export function keepPicked(prev: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const now = new Set(ids);
  return new Set([...prev].filter((id) => now.has(id)));
}
