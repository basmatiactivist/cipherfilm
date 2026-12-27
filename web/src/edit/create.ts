// Create from a selection (docs/EDITING.md, "Collages and animations"): several photos made into one new item on the
// device, a collage (one JPEG) or an animation (a short looping video). The sources stay as they are; the result is
// uploaded like any other file (a new item key, encrypted metadata), with a note of what it was made from:
//
//   created: { kind: "collage" | "animation", from: [item ids] }   inside the encrypted metadata; older apps ignore it
//
// Pure functions only (layouts, cropping inside a cell, frame timing, the new item's metadata, which items qualify),
// shared by the web app and the Android app (mobile/ imports it as @edit/create). Metadata from other devices is
// checked like everything else read (normCreated).

import type { Gps } from "./edit";

export type CreateKind = "collage" | "animation";
/** What a created item says about itself, inside its encrypted metadata. */
export interface Created { kind: CreateKind; from: string[] }

/** How many photos each can take. */
export const LIMITS: Record<CreateKind, { min: number; max: number }> = { collage: { min: 2, max: 9 }, animation: { min: 2, max: 30 } };

// ---- which items qualify ----

/** The fields of an item this looks at (web and Android items both have them). */
export interface Candidate {
  id: string;
  kind: string;
  broken?: boolean;
  stale?: boolean;
  trashed_at?: number | null;
  has_thumb?: boolean;
  has_preview?: boolean;
  itemKey?: unknown;
  meta?: { locked?: unknown; capture_ts?: number; gps?: Gps; width?: number; height?: number } | null;
  /** a shared album's photo (Android `share`, web `src`): not the person's own, not offered */
  share?: unknown;
  src?: unknown;
}

/** A photo that can go into a collage or an animation: readable, its newest metadata known (not stale: which folder
 *  it is in isn't certain then), not in the trash, a picture to draw from. Videos don't qualify. */
export const canUse = (it: Candidate): boolean =>
  it.kind === "image" && !it.broken && !it.stale && !it.trashed_at && !!it.itemKey && !!it.meta && !it.share && !it.src && (!!it.has_preview || !!it.has_thumb);

export type Refusal = "few" | "many" | "unusable";
/** Whether the selection can make this: null when it can, else why not. */
export function refusal(items: readonly Candidate[], kind: CreateKind): Refusal | null {
  if (items.some((it) => !canUse(it))) return "unusable";
  if (items.length < LIMITS[kind].min) return "few";
  if (items.length > LIMITS[kind].max) return "many";
  return null;
}

/** Only `true` counts, as in edit/folders.ts. */
const lockedMeta = (it: Candidate) => it.meta?.locked === true;
/** A result made from anything in the locked folder goes into the locked folder too, never into the library. */
export const resultLocked = (items: readonly Candidate[]): boolean => items.some(lockedMeta);

// ---- collage layouts ----

/** A part of the canvas, as fractions (0..1) from the top left. */
export interface Cell { x: number; y: number; w: number; h: number }
export type LayoutId = "grid" | "stack" | "bigtop" | "bigleft";
export interface Layout { id: LayoutId; label: string; cells: Cell[] }
export type Shape = "square" | "portrait" | "landscape";
/** width / height */
export const SHAPES: Record<Shape, number> = { square: 1, portrait: 3 / 4, landscape: 4 / 3 };

/** Rows of cells, `counts[i]` in row i, the rows of equal height (or of the heights given, summing to 1). */
function rows(counts: number[], top = 0, height = 1): Cell[] {
  const out: Cell[] = [];
  const h = height / counts.length;
  counts.forEach((n, r) => { for (let i = 0; i < n; i++) out.push({ x: i / n, y: top + r * h, w: 1 / n, h }); });
  return out;
}
const cols = (counts: number[], left = 0, width = 1): Cell[] => rows(counts, left, width).map((c) => ({ x: c.y, y: c.x, w: c.h, h: c.w }));

/** n split into k nearly equal parts, the larger ones last ("2 + 3" for 5 in 2). */
export function spread(n: number, k: number): number[] {
  const base = Math.floor(n / k), extra = n % k;
  return Array.from({ length: k }, (_, i) => base + (i >= k - extra ? 1 : 0));
}

/** The grid for n photos: 2 side by side, 3 in a row, 2×2, 3×2, 3×3; other counts in balanced rows. */
export function gridCounts(n: number): number[] {
  const fixed: Record<number, number[]> = { 2: [2], 3: [3], 4: [2, 2], 6: [3, 3], 9: [3, 3, 3] };
  return fixed[n] ?? spread(n, Math.max(1, Math.round(Math.sqrt(n))));
}

/** The layouts offered for n photos, the first the default. */
export function layoutsFor(n: number): Layout[] {
  if (n < 1) return [];
  const out: Layout[] = [{ id: "grid", label: "Grid", cells: rows(gridCounts(n)) }];
  if (n === 2) out.push({ id: "stack", label: "Stacked", cells: rows([1, 1]) });
  if (n >= 3) {
    const small = n - 1, lines = Math.ceil(small / 4);
    // one big photo over two thirds, the others in rows (or columns) of at most four beside it
    out.push({ id: "bigtop", label: "Big on top", cells: [{ x: 0, y: 0, w: 1, h: 2 / 3 }, ...rows(spread(small, lines), 2 / 3, 1 / 3)] });
    out.push({ id: "bigleft", label: "Big on the left", cells: [{ x: 0, y: 0, w: 2 / 3, h: 1 }, ...cols(spread(small, lines), 2 / 3, 1 / 3)] });
  }
  return out;
}

export const layoutOf = (n: number, id: LayoutId): Layout => layoutsFor(n).find((l) => l.id === id) ?? layoutsFor(n)[0];

/** The longer side of a collage, in pixels. */
export const COLLAGE_PX = 3000;
/** The colour of the gaps: the design's paper (DESIGN.md), the same in light and dark mode (it is part of the picture). */
export const PAPER = "#faf7f2";
/** A thin gap, as a fraction of the shorter side. */
export const THIN_GAP = 0.012;

/** The canvas size for a shape, `long` pixels on its longer side. */
export function canvasSize(shape: Shape, long = COLLAGE_PX): { w: number; h: number } {
  const r = SHAPES[shape] ?? 1;
  return r >= 1 ? { w: long, h: Math.round(long / r) } : { w: Math.round(long * r), h: long };
}

export interface PxRect { x: number; y: number; w: number; h: number }
/** The cells in pixels on a w × h canvas, with `gap` pixels around and between them (whole pixels, never below 1). */
export function cellRects(cells: readonly Cell[], w: number, h: number, gap: number): PxRect[] {
  const g = Math.max(0, gap);
  // the cells tile the canvas less half a gap all round; each then gives up half a gap on every side
  const X = (f: number) => g / 2 + f * (w - g), Y = (f: number) => g / 2 + f * (h - g);
  return cells.map((c) => {
    const x0 = Math.round(X(c.x) + g / 2), y0 = Math.round(Y(c.y) + g / 2);
    const x1 = Math.round(X(c.x + c.w) - g / 2), y1 = Math.round(Y(c.y + c.h) - g / 2);
    return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  });
}

// ---- a photo inside its cell: cover, then pan and zoom ----

/** Where a photo sits in its cell: `z` ≥ 1 zooms in, (cx, cy) is the middle of what shows, as fractions of the photo. */
export interface View { z: number; cx: number; cy: number }
export const CENTER: View = { z: 1, cx: 0.5, cy: 0.5 };
export const MAX_ZOOM = 4;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The part of the photo that shows, as fractions of it (vw, vh), for a photo of aspect `src` (w/h) in a cell of
 *  aspect `cell`, zoomed by z: at z = 1 the photo just covers the cell. */
export function visible(src: number, cell: number, z: number): { vw: number; vh: number } {
  const zz = clamp(Number.isFinite(z) ? z : 1, 1, MAX_ZOOM);
  const base = src > cell ? { vw: cell / src, vh: 1 } : { vw: 1, vh: src / cell };
  return { vw: base.vw / zz, vh: base.vh / zz };
}

/** The view kept inside the photo: nothing outside it ever shows. */
export function clampView(v: View, src: number, cell: number): View {
  const z = clamp(Number.isFinite(v.z) ? v.z : 1, 1, MAX_ZOOM);
  const { vw, vh } = visible(src, cell, z);
  const cx = clamp(Number.isFinite(v.cx) ? v.cx : 0.5, vw / 2, 1 - vw / 2), cy = clamp(Number.isFinite(v.cy) ? v.cy : 0.5, vh / 2, 1 - vh / 2);
  return { z, cx, cy };
}

/** The view after dragging by (dx, dy), as fractions of the cell's width and height: the photo follows the finger. */
export function panBy(v: View, dx: number, dy: number, src: number, cell: number): View {
  const { vw, vh } = visible(src, cell, v.z);
  return clampView({ z: v.z, cx: v.cx - dx * vw, cy: v.cy - dy * vh }, src, cell);
}

/** The view zoomed to z, around the same middle. */
export const zoomTo = (v: View, z: number, src: number, cell: number): View => clampView({ ...v, z }, src, cell);

/** The source rectangle in the photo's pixels to draw into the cell (canvas drawImage, Android's drawBitmap). */
export function sourceCrop(srcW: number, srcH: number, cellW: number, cellH: number, v: View): PxRect {
  const src = srcW / srcH, cell = cellW / cellH;
  const c = clampView(v, src, cell);
  const { vw, vh } = visible(src, cell, c.z);
  const w = vw * srcW, h = vh * srcH;
  return { x: clamp((c.cx - vw / 2) * srcW, 0, srcW - w), y: clamp((c.cy - vh / 2) * srcH, 0, srcH - h), w, h };
}

/** Where to put the whole photo, relative to a cell of cellW × cellH on screen, so that the view shows (an image
 *  positioned inside a cell that clips it). */
export function placeImage(cellW: number, cellH: number, src: number, v: View): PxRect {
  const cell = cellW / cellH;
  const c = clampView(v, src, cell);
  const { vw, vh } = visible(src, cell, c.z);
  const w = cellW / vw, h = cellH / vh;
  return { x: -(c.cx - vw / 2) * w, y: -(c.cy - vh / 2) * h, w, h };
}

/** Which cell a point (fractions of the canvas) is in, or -1. */
export const cellAt = (cells: readonly Cell[], x: number, y: number): number =>
  cells.findIndex((c) => x >= c.x && x < c.x + c.w && y >= c.y && y < c.y + c.h);

/** The order with cells i and j swapped (the photo in each, by index into the selection). */
export function swapped<T>(order: readonly T[], i: number, j: number): T[] {
  const out = order.slice();
  if (i < 0 || j < 0 || i >= out.length || j >= out.length || i === j) return out;
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

// ---- animation ----

/** How long each photo shows, in ms (the choice offered; the first one is the default). */
export const FRAME_MS = [500, 250, 1000, 2000] as const;
export const isFrameMs = (ms: number) => (FRAME_MS as readonly number[]).includes(ms);

/** The video's size for a shape: multiples of 16 (what every H.264 encoder takes), about 1280 on the longer side. */
export function animSize(shape: Shape): { w: number; h: number } {
  return shape === "landscape" ? { w: 1280, h: 960 } : shape === "portrait" ? { w: 960, h: 1280 } : { w: 1088, h: 1088 };
}

/** The shape that suits most of the photos (their width / height), square when they disagree. */
export function shapeFor(aspects: readonly number[]): Shape {
  let land = 0, port = 0;
  for (const a of aspects) if (Number.isFinite(a) && a > 0) { if (a > 1.1) land++; else if (a < 0.9) port++; }
  const n = aspects.length;
  return land > n / 2 ? "landscape" : port > n / 2 ? "portrait" : "square";
}

/** When each frame starts and how long it lasts, in microseconds (what encoders and containers count in); the
 *  last frame ends at n × ms, so a loop shows every photo equally long. */
export function frameTimes(n: number, ms: number): { ts: number; dur: number }[] {
  const d = Math.round(ms * 1000);
  return Array.from({ length: Math.max(0, n) }, (_, i) => ({ ts: i * d, dur: d }));
}

/** The whole animation's length in ms. */
export const animLength = (n: number, ms: number) => n * ms;

/** The frames per second to tell an encoder (at least 1, as some take only whole numbers). */
export const encoderFps = (ms: number) => Math.max(1, Math.round(1000 / ms));

/** A bit rate for about `bytesPerFrame` bytes a frame (each photo is a new picture: about one key frame's worth). */
export const bitRate = (ms: number, bytesPerFrame = 250_000) => Math.round(bytesPerFrame * 8 * (1000 / ms));

// ---- the new item's metadata ----

/** Two places within this many metres count as the same place. */
export const SAME_PLACE_M = 1000;

/** Metres between two places (haversine). */
export function metres(a: Gps, b: Gps): number {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

const isGps = (g: unknown): g is Gps => !!g && typeof g === "object" && Number.isFinite((g as Gps).lat) && Number.isFinite((g as Gps).lon) && Math.abs((g as Gps).lat) <= 90 && Math.abs((g as Gps).lon) <= 180;

interface Source { id: string; meta?: { capture_ts?: number; gps?: Gps; locked?: unknown } | null }

/** The newest source: its date is the result's. */
export function newest<T extends Source>(sources: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const s of sources) if (Number.isFinite(s.meta?.capture_ts) && (!best || s.meta!.capture_ts! > best.meta!.capture_ts!)) best = s;
  return best ?? sources[0];
}

/** The place every source shares (each within SAME_PLACE_M of the newest one's), or undefined when any has none or
 *  they are apart. */
export function sharedPlace(sources: readonly Source[]): Gps | undefined {
  if (!sources.length || !sources.every((s) => isGps(s.meta?.gps))) return undefined;
  const at = newest(sources)!.meta!.gps!;
  return sources.every((s) => metres(at, s.meta!.gps!) <= SAME_PLACE_M) ? { lat: at.lat, lon: at.lon } : undefined;
}

/** "Collage 2026-12-27.jpg" or "Animation 2026-12-27.mp4", the day it was made, in this device's time zone. */
export function resultName(kind: CreateKind, now: number, ext: string): string {
  const d = new Date(now), p = (n: number) => String(n).padStart(2, "0");
  return `${kind === "collage" ? "Collage" : "Animation"} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.${ext}`;
}

/** The fields of the result's metadata set from its sources; the rest (name, size, type, dimensions, hash) the
 *  upload fills in from the file itself. */
export interface CreatedFields {
  capture_ts: number;
  gps?: Gps;
  /** the file is made here and holds no place (no EXIF, no location box): see crypto/share.ts origFor */
  gps_read: true;
  created: Created;
  locked?: true;
}

/**
 * What the result's metadata takes from its sources, in the order they were placed (cells, frames): the date of the
 * newest source; a place only when every source shares one and `keepPlace` is on; the source ids; the locked folder
 * when any source is in it.
 */
export function createdFields(kind: CreateKind, sources: readonly Source[], keepPlace: boolean): CreatedFields {
  const n = newest(sources);
  const ts = n?.meta?.capture_ts;
  const out: CreatedFields = { capture_ts: Number.isFinite(ts) ? ts! : 0, gps_read: true, created: { kind, from: sources.map((s) => s.id).slice(0, LIMITS.animation.max) } };
  const place = keepPlace ? sharedPlace(sources) : undefined;
  if (place) out.gps = place;
  if (sources.some((s) => s.meta?.locked === true)) out.locked = true;
  return out;
}

/** The file's own metadata (as the upload read it) with the fields from the sources laid over it; never archived. */
export function withCreated<M extends object>(fileMeta: M, f: CreatedFields): M & CreatedFields {
  const m = { ...fileMeta } as M & CreatedFields & { gps?: Gps; archived?: true; locked?: true; make?: string; model?: string };
  delete m.gps;
  delete m.archived;
  delete m.locked;
  delete m.make;
  delete m.model;
  Object.assign(m, f);
  if (!f.capture_ts) m.capture_ts = (fileMeta as { capture_ts?: number }).capture_ts ?? 0;
  return m;
}

const ITEM_ID = /^[0-9a-f]{32}$/;
/** A created note as written by any device, checked: undefined when it isn't one (then it is dropped, not trusted). */
export function normCreated(c: unknown): Created | undefined {
  if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
  const { kind, from } = c as Record<string, unknown>;
  if (kind !== "collage" && kind !== "animation") return undefined;
  if (!Array.isArray(from)) return undefined;
  const ids = from.filter((x): x is string => typeof x === "string" && ITEM_ID.test(x)).slice(0, LIMITS.animation.max);
  return { kind, from: ids };
}

/** Checks the note in a decrypted metadata object in place (like normEdit, normFolders). */
export function normCreatedIn<T extends object>(meta: T): T {
  const m = meta as T & { created?: unknown };
  if (m.created === undefined) return meta;
  const c = normCreated(m.created);
  if (c) m.created = c; else delete m.created;
  return meta;
}

/** Plays in a loop: an animation made here. */
export const loops = (meta: { created?: unknown } | null | undefined): boolean => normCreated(meta?.created)?.kind === "animation";
