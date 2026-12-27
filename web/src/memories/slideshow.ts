// The slideshow's rules, shared by the web app and the Android app (mobile: the @memories alias): which items of a
// list may be shown, in which order (as listed, or shuffled with the first photo kept first), how long each stays,
// and stepping forward and back round the list. Nothing here touches the network: the apps show what they already
// load for the viewer (previews, and videos the way the viewer plays them).
import { asLocked } from "../edit/folders";

/** The seconds a photo stays, to choose from. */
export const INTERVALS = [3, 5, 10] as const;
export type Interval = (typeof INTERVALS)[number];
export const DEFAULT_INTERVAL: Interval = 5;
/** The crossfade at most; shorter on a short interval, none with reduced motion (a cut). */
export const MAX_FADE_MS = 800;

/** A saved or chosen interval, anything unknown read as the default. */
export const normInterval = (v: unknown): Interval => ((INTERVALS as readonly unknown[]).includes(v) ? (v as Interval) : DEFAULT_INTERVAL);

/** What the rules read of an item: both apps' Item types fit. */
export interface SlideItem {
  id: string;
  kind: string;
  broken?: boolean;
  stale?: boolean;
  trashed_at?: number | null;
  has_preview?: boolean;
  has_thumb?: boolean;
  meta?: { locked?: unknown; archived?: unknown } | null;
}

/**
 * The items of a source list a slideshow shows, in the list's order: photos and videos only, nothing unreadable or in
 * the trash, nothing without a picture to show. Locked items only when the slideshow starts inside the locked folder,
 * and there only locked ones. Archived items are kept exactly when the source list has them (the timeline doesn't,
 * an album or a search does): this never adds anything the list didn't hold.
 */
export function eligible<T extends SlideItem>(items: readonly T[], opts: { locked?: boolean } = {}): T[] {
  return items.filter((it) =>
    !it.broken && !it.trashed_at && (it.kind === "image" || it.kind === "video")
    && (it.kind === "video" || it.has_preview !== false || it.has_thumb !== false)
    && (opts.locked ? asLocked(it) : !asLocked(it)));
}

/** A small seeded generator (mulberry32): the same seed gives the same shuffle, so tests can check it. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The order to show `items` in and where to start. As listed: the list itself, from the start item. Shuffled: the
 * start item first, the others in a random order after it (Fisher–Yates). Turning shuffle on or off during a show
 * passes the photo on screen as `start`, so it stays on screen.
 */
export function slideOrder<T extends { id: string }>(items: readonly T[], opts: { start?: string; shuffle?: boolean; seed?: number } = {}): { list: T[]; index: number } {
  const at = Math.max(0, opts.start === undefined ? 0 : items.findIndex((i) => i.id === opts.start));
  if (!opts.shuffle || items.length < 2) return { list: [...items], index: items.length ? at : 0 };
  const rest = items.filter((_, i) => i !== at);
  const r = rng(opts.seed ?? Date.now());
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return { list: [items[at], ...rest], index: 0 };
}

/** The next (delta 1) or previous (delta -1) position: the show goes round, the last photo is followed by the first. */
export const step = (index: number, delta: number, length: number): number => (length ? (((index + delta) % length) + length) % length : 0);

/**
 * When the slide moves on: a photo after the interval; a video that can play when it ends (however long), one that
 * can't (too large for this browser, shared without its file, failed) shows its still for the interval.
 */
export function advanceOn(item: SlideItem, playable: boolean): "timer" | "ended" {
  return item.kind === "video" && playable ? "ended" : "timer";
}

/** Milliseconds a slide that moves on by the timer stays. */
export const slideMs = (interval: Interval): number => interval * 1000;

/** The crossfade between two photos: none with reduced motion, else at most MAX_FADE_MS and a quarter of the interval. */
export const fadeMs = (interval: Interval, reduced: boolean): number => (reduced ? 0 : Math.min(MAX_FADE_MS, slideMs(interval) / 4));

/** The neighbours worth loading ahead: the next one (and the one after, for a short interval), never the current. */
export function ahead(index: number, length: number, interval: Interval): number[] {
  if (length < 2) return [];
  const out = [step(index, 1, length)];
  if (interval <= 3 && length > 2) out.push(step(index, 2, length));
  return out.filter((i) => i !== index);
}
