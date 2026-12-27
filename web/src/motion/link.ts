// Which video is a photo's moving part (docs/MOTION.md, "Linked"): the photo's `motion.id` names the video, the
// video's `motion_of` names the photo, both are in the same list, the photo is an image and the video a video. Only a
// linked pair counts; a video whose photo is missing or doesn't name it back stays an ordinary video, so a field alone
// can't make anything disappear. Shared with the Android app.
import { editedInFile, origFor } from "../crypto/share";

export interface MotionRef { id: string; from: "file" | "pair" }

const ID = /^[0-9a-f]{32}$/;

/** The photo's `motion` field, if well formed. */
export function motionRef(meta: unknown): MotionRef | undefined {
  const m = (meta as { motion?: unknown } | null | undefined)?.motion as { id?: unknown; from?: unknown } | null | undefined;
  if (!m || typeof m !== "object" || typeof m.id !== "string" || !ID.test(m.id)) return undefined;
  return { id: m.id, from: m.from === "pair" ? "pair" : "file" };
}

/** The video's `motion_of` field, if well formed. */
export function motionOf(meta: unknown): string | undefined {
  const v = (meta as { motion_of?: unknown } | null | undefined)?.motion_of;
  return typeof v === "string" && ID.test(v) ? v : undefined;
}

export interface Linkable { id: string; kind: string; meta?: unknown; broken?: boolean }

/** Whether the item's metadata puts it in the locked folder. */
const lockedMeta = (meta: unknown) => (meta as { locked?: unknown } | null | undefined)?.locked === true;

/**
 * Splits a list into what is shown (photos and everything unlinked) and the linked videos, by the id of their photo.
 * The order of what is shown stays as it was. A photo and a video in different folders as to the locked one (one
 * moved without the other, by an app that didn't know the link, or a move that went through for only one of them)
 * are not linked: each stays where it is, so a locked video never goes along, unseen, with an open photo (to a
 * share, the viewer), nor an open one hides behind a locked photo.
 */
export function linkMotion<T extends Linkable>(items: T[]): { shown: T[]; parts: Map<string, T> } {
  const byId = new Map<string, T>();
  for (const it of items) byId.set(it.id, it);
  const parts = new Map<string, T>();
  const hidden = new Set<string>();
  for (const p of items) {
    if (p.broken || p.kind !== "image") continue;
    const ref = motionRef(p.meta);
    if (!ref || ref.id === p.id) continue;
    const v = byId.get(ref.id);
    if (!v || v.broken || v.kind !== "video" || motionOf(v.meta) !== p.id || hidden.has(v.id)) continue;
    if (lockedMeta(p.meta) !== lockedMeta(v.meta)) continue;
    parts.set(p.id, v);
    hidden.add(v.id);
  }
  return { shown: hidden.size ? items.filter((it) => !hidden.has(it.id)) : items, parts };
}

/** The ids with the linked videos of the photos among them added (trash, restore, delete, move together). */
export function withParts(ids: Iterable<string>, parts: Map<string, { id: string }>): string[] {
  const out = new Set<string>();
  for (const id of ids) {
    out.add(id);
    const v = parts.get(id);
    if (v) out.add(v.id);
  }
  return [...out];
}

/**
 * Whether a photo's linked video goes into a share, and with its original (docs/MOTION.md, "Sharing"): never when the
 * photo's date or place was changed (the video's file still holds the old values), else only with its original, when
 * places are included or the video's own file was read for a place and holds none. Never "ask": a video that would
 * need asking stays out.
 */
export function motionGoesAlong(photo: { orig?: unknown } | undefined, video: { gps?: unknown; orig?: unknown; gps_read?: unknown } | undefined, includePlaces: boolean): boolean {
  if (!photo || !video) return false;
  if (editedInFile(photo) || editedInFile(video)) return false;
  return origFor(video, includePlaces, "video") === 1;
}
