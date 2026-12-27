// "Save to my library" (docs/SHARING.md section 19, WP8): a photo or video someone else shared (a shared album, or a
// library shared with this account) becomes a new item of this account's own, uploaded through the app's normal upload
// path (upload.ts uploadShared: a new item key under the master key, noted as this phone's own upload). The file is
// the original where the person who shared it gave it out (orig), else the preview members see (a JPEG, a video's
// still). Its date comes from the shared copy, its place only if the shared copy carries one (the person sharing
// included places); a place the file itself may hold but the shared copy doesn't is dropped, and the copy then counts
// as "may hold a place" (no gps_read), so sharing it on later never gives out its original without places. The decrypted
// file sits in the outbox folder only while it uploads.
import { Directory, File } from "expo-file-system";
import type { Item, ItemMeta } from "./library";
import { decryptTo, OUT, previewTo, sweepLater } from "./outbox";
import { uploadShared, type Shared } from "./upload";
import { motionPart } from "./motionParts";
import { motionRef } from "@motion/link";
import { t, tn } from "./i18n";

/** What is offered: a readable photo of someone else's, in a share. */
export const keepable = (it: Item): boolean => !!it.share && !it.share.own && !it.broken && !!it.itemKey && !!it.meta;

/** Saved in this session (share/item), so "Save all" doesn't save the same photo twice. Dropped at every start. */
const kept = new Set<string>();
const keyOf = (it: Item) => `${it.share?.id ?? ""}/${it.id}`;
export const keptAlready = (it: Item) => kept.has(keyOf(it));

/** The metadata of the saved copy: as read from the file at upload (size, dimensions, the hash), with the shared
 *  copy's date and name, its place only when it carries one, and its edit only for the original (the preview has the
 *  edit drawn in already). */
export function keptMeta(shared: ItemMeta, fromFile: ItemMeta, original: boolean): ItemMeta {
  const out: ItemMeta = { ...fromFile };
  delete out.gps; delete out.gps_read; delete out.edit; delete out.orig; delete out.archived; delete out.locked; delete out.mv;
  // a motion photo's links are the upload's to write, to the copy's own ids (never the shared ones)
  delete out.motion; delete out.motion_of;
  if (original) {
    if (shared.name) out.name = shared.name;
    if (shared.mime) out.mime = shared.mime;
    if (shared.edit) out.edit = shared.edit;
  } else {
    out.name = (shared.name || fromFile.name || "photo").replace(/\.[^.]*$/, "") + ".jpg";
    out.mime = "image/jpeg";
  }
  if (Number.isFinite(shared.capture_ts) && shared.capture_ts > 0) out.capture_ts = Math.round(shared.capture_ts);
  const g = shared.gps;
  if (g && Number.isFinite(g.lat) && Number.isFinite(g.lon)) out.gps = { lat: g.lat, lon: g.lon };
  // the file was read for a place and holds none: that stays true of the copy (a place found in it was dropped above,
  // so it then counts as one that may hold a place)
  else if (fromFile.gps_read && !fromFile.gps) out.gps_read = true;
  return out;
}

/** The shared photo's linked video (docs/MOTION.md) to copy with it: only with the photo's original (a preview has no
 *  moving part), and only a readable video whose original the share gives out. */
export function keptPart(it: Item, part: Item | undefined): Item | undefined {
  if (!part || !it.share?.orig || it.kind !== "image" || part.kind !== "video" || !part.share?.orig || part.broken || !part.itemKey || !part.meta) return undefined;
  return part;
}

const MAX_ALL = 500;

/** Saves copies of `items` (those keepable and not saved in this session yet) into this account's library, one after
 *  the other; returns how many were saved and how many were skipped. Stops at a lock or sign-out. */
export async function keepShared(items: Item[], onProgress?: (done: number, total: number) => void, signal: { cancelled: boolean } = { cancelled: false }): Promise<{ saved: number; skipped: number }> {
  const todo = items.filter((it) => keepable(it) && !keptAlready(it)).slice(0, MAX_ALL);
  let saved = 0;
  const dir = new Directory(OUT(), "keep");
  dir.create({ intermediates: true, idempotent: true });
  sweepLater(); // a copy cut short by a crash mid-upload goes too
  const used = new Set<string>();
  try {
    for (const it of todo) {
      if (signal.cancelled) break;
      const original = !!it.share?.orig;
      let f: File;
      if (original) f = await decryptTo(dir, it, used, () => {});
      else if (it.has_preview || it.has_thumb) f = await previewTo(dir, it, used, () => {});
      else continue; // no original given out and nothing to show: nothing to save
      // the share's linked video goes along, linked to the copy; the file is never searched for one again (where the
      // share left the video out, the copy stays a still)
      const part = keptPart(it, motionPart(it));
      let pf: File | undefined;
      if (part) { try { pf = await decryptTo(dir, part, used, () => {}); } catch { pf = undefined; } }
      const pair: Shared | undefined = pf && part ? { uri: pf.uri, name: pf.name, size: pf.size ?? 0, mime: part.meta!.mime || "video/mp4", deletable: false } : undefined;
      try {
        await uploadShared({ uri: f.uri, name: f.name, size: f.size ?? 0, mime: original ? it.meta!.mime || "application/octet-stream" : "image/jpeg", deletable: false },
          () => {}, signal, {
            meta: (m) => keptMeta(it.meta!, m, original), noMotion: true,
            ...(pair && part ? { pair, pairMeta: (m: ItemMeta) => keptMeta(part.meta!, m, true), pairFrom: motionRef(it.meta)?.from ?? "pair" } : {}),
          });
      } finally {
        try { f.delete(); } catch { /* the outbox is emptied anyway */ }
        try { pf?.delete(); } catch { /* the same */ }
      }
      kept.add(keyOf(it));
      saved++;
      onProgress?.(saved, todo.length);
    }
  } finally {
    try { dir.delete(); } catch { /* already gone */ }
  }
  if (saved) void import("./libraryStore").then((m) => m.refreshLibrary({ quiet: true })).catch(() => {});
  return { saved, skipped: items.length - saved };
}

/** What a save says. */
export function keptNote(r: { saved: number; skipped: number }): string {
  if (!r.saved) return t("Nothing to save: these are yours already, or were saved before.");
  return tn(r.saved, "Saved {n} copy to your library.", "Saved {n} copies to your library.");
}
