// What the server's plain record of an item must agree on with its encrypted, authenticated metadata, as in the web app
// (web/src/items.ts): kept apart from library.ts so the shared albums (shareItems.ts) use the same checks.
import { segmentCount } from "@crypto/file";

/** A time a Date can hold (±8.64e15 ms): formatting any other throws and takes the timeline with it. */
export const isTime = (t: unknown): t is number => Number.isFinite(t) && Math.abs(t as number) <= 8.64e15;

/** The size the server lists must be the metadata's, and its number of segments the one that size makes
 *  (@crypto/file). A mismatch marks the item broken. */
export const sizeMatches = (meta: { size: number }, size: unknown, segments: unknown): boolean =>
  meta.size === size && segments === segmentCount(meta.size);
