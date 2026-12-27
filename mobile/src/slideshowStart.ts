// Starting the slideshow (app/slideshow.tsx) from the viewer, an album, a trip, a person, the locked folder or a
// selection: the items it shows are handed over here (ids only, in memory, gone at sign-out or lock), like the
// viewer's list (viewerList.ts). The choices (interval, shuffle, sound) are kept for as long as the app runs.
import { router } from "expo-router";
import { DEFAULT_INTERVAL, type Interval } from "@memories/slideshow";
import type { Item } from "./library";
import { onWipe } from "./session";

let ids: string[] = [];
export const slideshowIds = () => ids;
onWipe(() => { ids = []; });

export const prefs: { interval: Interval; shuffle: boolean; muted: boolean } = { interval: DEFAULT_INTERVAL, shuffle: false, muted: true };

/** within "locked": only from inside the locked folder (its items only); shared: a shared album's id. */
export function startSlideshow(items: readonly Item[], opts: { start?: string; within?: "locked"; shared?: string } = {}) {
  ids = items.map((i) => i.id);
  const params: Record<string, string> = {};
  if (opts.start) params.start = opts.start;
  if (opts.within) params.within = opts.within;
  if (opts.shared) params.shared = opts.shared;
  router.push({ pathname: "/slideshow", params });
}
