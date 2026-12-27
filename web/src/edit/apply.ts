// Edits in this browser (docs/EDITING.md): the original is downloaded and decrypted here, the new thumbnail and preview
// are drawn from it with the turn and crop, encrypted with the item's key and stored next to it; the original stays
// as it is. The metadata (with the edit, the new date or place) goes up encrypted like any other change.
import { ApiError, putBytes } from "../api";
import { getSodium } from "../crypto/sodium";
import { encryptPreview, encryptThumb } from "../crypto/item";
import { fetchOriginal, NOT_OWNED, ownedHere, writable, writeMeta, type Item } from "../items";
import { decodeImage, PREVIEW_PX, THUMB_PX, type Decoded, type ItemMeta } from "../media";
import { drawPlan, normEdit, sameEdit, versionName, withPicture, type Edit } from "./edit";
import { retagJpeg, withExif } from "./exif";
import { stripJpegMeta } from "../jpegmeta";

/** The largest photo that is edited in the browser (it is decoded whole). */
export const EDIT_LIMIT = 200 * 1024 * 1024;

/** Can this item's picture be turned and cropped here? Videos only get a new date or place. */
export const canEditPicture = (it: Item) => it.kind === "image" && !it.broken && !!it.itemKey && it.size <= EDIT_LIMIT;

/** Can anything be changed at all: not in the trash, readable, its newest metadata known here (not stale: a change
 *  made from an older copy would undo a change on every device), and its key made by the owner's own devices
 *  (items.ts ownedHere: nothing the person chooses goes into an item someone else could have added). */
export const canEdit = (it: Item) => !it.trashed_at && writable(it) && ownedHere(it) && (it.kind === "image" || it.kind === "video");

/** The original, decrypted and decoded (EXIF orientation applied, HEIC through its decoder). */
export async function decodeOriginal(it: Item, onProgress?: (done: number, total: number) => void): Promise<Decoded> {
  const blob = await fetchOriginal(it, onProgress);
  const f = new File([blob], it.meta?.name ?? "photo", { type: it.meta?.mime ?? "" });
  return decodeImage(f);
}

/** The edited picture drawn on a canvas, at most maxPx on its longer side (0: full size). */
export function drawEdited(d: Decoded, e: Edit | undefined, maxPx: number): HTMLCanvasElement {
  const p = drawPlan(d.width, d.height, e, maxPx);
  const c = document.createElement("canvas");
  c.width = p.outW;
  c.height = p.outH;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff"; // JPEG has no alpha
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = "high";
  ctx.translate(p.outW / 2, p.outH / 2);
  ctx.rotate((p.rot * Math.PI) / 180);
  ctx.drawImage(d.source, p.sx, p.sy, p.sw, p.sh, -p.dw / 2, -p.dh / 2, p.dw, p.dh);
  return c;
}

export async function canvasJpeg(c: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", quality));
  c.width = c.height = 0;
  if (!blob) throw new Error("Couldn't draw the edited photo.");
  return stripJpegMeta(new Uint8Array(await blob.arrayBuffer())); // a full-size copy gets its date and place after (withExif)
}

const tooOld = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405)
  ? new Error("Couldn't save the edited photo: this server can't store edits yet. Ask whoever runs it to update it.") : e;

/** New thumbnail and preview for the edit, stored with the item; resolves with the version name they go by. */
export async function storePictures(it: Item, d: Decoded, e: Edit | undefined): Promise<string> {
  if (!ownedHere(it)) throw new Error(NOT_OWNED); // the crop would reach whoever made the item key
  const s = await getSodium();
  const thumb = await canvasJpeg(drawEdited(d, e, THUMB_PX), 0.82);
  const preview = await canvasJpeg(drawEdited(d, e, PREVIEW_PX), 0.85);
  try {
    await putBytes(`/api/items/${it.id}/replace/thumb`, encryptThumb(s, thumb, it.itemKey!, it.id));
    await putBytes(`/api/items/${it.id}/replace/preview`, encryptPreview(s, preview, it.itemKey!, it.id));
  } catch (x) { throw tooOld(x); }
  return versionName(s.randombytes_buf(8));
}

/** The item's new metadata, encrypted, to the server as its next version (items.ts writeMeta: refused for a stale
 *  item, and when another device changed it meanwhile); the other devices get it with the next change list. */
export const storeMeta = (it: Item, meta: ItemMeta): Promise<void> => writeMeta(it, meta);

/**
 * Saves new metadata; when its turn or crop differs from the stored one, new pictures are made first (from `decoded`,
 * or from the original, downloaded and decoded now). The pictures go before the metadata, so a device that sees the
 * new edit finds its pictures.
 */
export async function saveEdit(it: Item, next: ItemMeta, decoded?: Decoded | null): Promise<void> {
  if (!writable(it)) throw new Error("This item's newest details aren't known on this device. Reload the page and try again.");
  if (!ownedHere(it)) throw new Error(NOT_OWNED); // before the new pictures, sealed under the item key, go up
  let meta = next;
  if (!sameEdit(it.meta?.edit, next.edit)) {
    const d = decoded ?? await decodeOriginal(it);
    try {
      const v = await storePictures(it, d, normEdit(next.edit));
      meta = withPicture(next, normEdit(next.edit), v);
    } finally {
      if (!decoded) d.close();
    }
  }
  await storeMeta(it, meta);
}

/** The place a copy carries: none for stale metadata (an older copy than seen before: its place may be one removed). */
const placeOut = (it: Item) => (it.stale ? undefined : it.meta?.gps);

/** A photo whose date or place changed (not turned or cropped): its own JPEG bytes with the metadata as last set
 *  (exif.ts retagJpeg: a removed place is in no part of the file). One it can't read as a JPEG is drawn anew. */
export async function retaggedCopy(it: Item, onProgress?: (done: number, total: number) => void): Promise<Blob> {
  const bytes = new Uint8Array(await (await fetchOriginal(it, onProgress)).arrayBuffer());
  try {
    return new Blob([retagJpeg(bytes, { ts: it.meta?.capture_ts, gps: placeOut(it) }) as BlobPart], { type: "image/jpeg" });
  } catch {
    return editedCopy(it);
  } finally {
    bytes.fill(0);
  }
}

/** The photo as edited, at full size, as a JPEG with the date and place (as last set) in its EXIF. */
export async function editedCopy(it: Item, onProgress?: (done: number, total: number) => void): Promise<Blob> {
  const d = await decodeOriginal(it, onProgress);
  try {
    const jpeg = await canvasJpeg(drawEdited(d, normEdit(it.meta?.edit), 0), 0.92);
    return new Blob([withExif(jpeg, { ts: it.meta?.capture_ts, gps: placeOut(it) }) as BlobPart], { type: "image/jpeg" });
  } finally {
    d.close();
  }
}
