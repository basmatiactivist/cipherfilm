// Collages and animations made on the phone (docs/EDITING.md, "Collages and animations"), with the rules shared with
// the web app (@edit/create). The photos are the decrypted previews (2048 px, already turned and cropped as edited),
// read into memory; the native module draws or encodes them (Create.kt) into a file in the outbox, which goes up like
// any upload (a new item key, encrypted metadata) and is removed right after (and with the outbox at every lock).
import { Directory, File } from "expo-file-system";
import { getSodium } from "@crypto/sodium";
import {
  animSize, bitRate, canvasSize, cellRects, CENTER, createdFields, PAPER, resultName, sourceCrop, THIN_GAP, withCreated,
  type CreateKind, type Layout, type Shape, type View,
} from "@edit/create";
import N from "../modules/cf-native/src/CfNativeModule";
import { imageBytes, type Item } from "./library";
import { OUT, sweepLater } from "./outbox";
import { holdOutbox } from "./outboxLease";
import { uploadShared } from "./upload";
import { t } from "./i18n";

/** The part of a photo of aspect `aspect` (width / height) to draw into a cellW × cellH cell, as fractions
 *  [x, y, w, h] of the photo (what Create.kt takes: it knows the decoded size, this doesn't need to). */
export function cropFractions(aspect: number, cellW: number, cellH: number, v: View): number[] {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const c = sourceCrop(a, 1, cellW, cellH, v);
  return [c.x / a, c.y, c.w / a, c.h];
}

/** "#rrggbb" as Android's ARGB colour int (opaque, as a signed 32-bit number). */
export const argb = (hex: string): number => (0xff000000 | parseInt(hex.replace("#", ""), 16)) | 0;

/** The photos one after the other, with their lengths (one array crosses to native code faster than many). */
export function joined(parts: readonly Uint8Array[]): { blob: Uint8Array; lengths: number[] } {
  const blob = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { blob.set(p, o); o += p.length; }
  return { blob, lengths: parts.map((p) => p.length) };
}

/** What to make: the photos in the order placed (cells, frames), each one's width / height as shown. */
export interface Plan {
  kind: CreateKind;
  items: Item[];
  aspects: number[];
  shape: Shape;
  keepPlace: boolean;
  /** collage */
  layout?: Layout;
  views?: View[];
  gap?: boolean;
  /** animation: how long each photo shows */
  ms?: number;
}

/** The collage's cells in pixels and what to draw in each, for Create.kt. */
export function collageJob(p: Plan): { size: [number, number]; src: number[][]; dst: number[][] } {
  const { w, h } = canvasSize(p.shape);
  const rects = cellRects(p.layout!.cells, w, h, p.gap ? Math.round(THIN_GAP * Math.min(w, h)) : 0);
  return { size: [w, h], src: rects.map((r, k) => cropFractions(p.aspects[k], r.w, r.h, p.views?.[k] ?? CENTER)), dst: rects.map((r) => [r.x, r.y, r.w, r.h]) };
}

/** The animation's frames for Create.kt: each photo covering the frame, centred. */
export function animationJob(p: Plan): { size: [number, number]; src: number[][] } {
  const { w, h } = animSize(p.shape);
  return { size: [w, h], src: p.aspects.map((a) => cropFractions(a, w, h, CENTER)) };
}

/** Makes it and uploads it as a new item; resolves with its id and whether it went into the locked folder. */
export async function createItem(p: Plan, onStep: (label: string, progress: number) => void, signal: { cancelled: boolean }): Promise<{ id: string; locked: boolean }> {
  const s = await getSodium();
  const dir = new Directory(OUT(), "create", s.to_hex(s.randombytes_buf(8)));
  dir.create({ intermediates: true, idempotent: true });
  const release = holdOutbox(dir); // the clean-ups while the app is open leave it until it is uploaded
  sweepLater();
  let blob: Uint8Array | undefined;
  try {
    const parts: Uint8Array[] = [];
    try {
      for (let i = 0; i < p.items.length; i++) {
        onStep(t("Decrypting the photos"), i / p.items.length);
        parts.push(await imageBytes(p.items[i]));
        if (signal.cancelled) throw new Error(t("Stopped."));
      }
      ({ blob } = joined(parts));
    } finally { parts.forEach((x) => x.fill(0)); }
    const lengths = parts.map((x) => x.length);
    const now = Date.now();
    let file: File, mime: string;
    if (p.kind === "collage") {
      onStep(t("Drawing the collage"), 0);
      const job = collageJob(p);
      file = new File(dir, resultName("collage", now, "jpg"));
      mime = "image/jpeg";
      await N.collage(blob, lengths, job.src, job.dst, job.size, argb(PAPER), file.uri, 90);
    } else {
      onStep(t("Making the video"), 0);
      const job = animationJob(p);
      file = new File(dir, resultName("animation", now, "mp4"));
      mime = "video/mp4";
      const sub = N.addListener("onCreateFrame", (e) => onStep(t("Making the video"), e.total ? e.done / e.total : 0));
      try { await N.animation(blob, lengths, job.src, job.size, p.ms ?? 500, bitRate(p.ms ?? 500), file.uri); } finally { sub.remove(); }
    }
    blob.fill(0);
    if (signal.cancelled) throw new Error(t("Stopped."));
    const fields = createdFields(p.kind, p.items, p.keepPlace);
    const id = await uploadShared({ uri: file.uri, name: file.name, size: file.size ?? 0, mime, deletable: false },
      (d, total) => onStep(t("Encrypting and uploading"), total ? d / total : 0), signal, { meta: (m) => withCreated(m, fields) });
    return { id, locked: !!fields.locked };
  } finally {
    blob?.fill(0);
    release();
    try { if (dir.exists) dir.delete(); } catch { /* the outbox is cleared anyway */ }
  }
}
