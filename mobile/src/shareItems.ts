// The photos of a shared album (docs/SHARING.md section 3.4): listed through the share, each item key opened with the
// share's key (bound to the share, the epoch and the item), the metadata the shared copy (an allow-list; the place
// only when the person adding included places), the thumbnails decrypted here into memory (data: URIs, never the
// encrypted cache folder or the native thumbnail pipeline: like the locked folder), dropped at every lock.
import { getSodium, unb64, type Sodium } from "@crypto/sodium";
import { decryptSharedMeta, unwrapShareItemKey, type SharedMeta } from "@crypto/share";
import { metaDigest } from "@crypto/metaVersion";
import { api } from "./api";
import { onWipe, session } from "./session";
import { thumbBytes, type Item, type ItemMeta } from "./library";
import { isTime, sizeMatches } from "./itemChecks";
import { isItemId } from "./itemPath";
import { kindOf } from "@shared/kind";
import N from "../modules/cf-native/src/CfNativeModule";
import { motionOf, motionRef } from "@motion/link";

export interface RawShareItem {
  id: string; kind: "image" | "video" | "other"; size: number; segment_count: number; has_thumb: boolean; has_preview: boolean;
  created_at: number; added_by: string; added_at: number; key_wrap: string; meta_enc: string; orig: boolean | number;
}

/** One listed photo, opened; broken when its key or metadata didn't open, or the server's plain record (its size and
 *  number of segments) doesn't match the metadata (shown as a plain tile, never trusted). Its kind comes from the
 *  metadata (@shared/kind), as in the library: never the server's plain `kind`. */
export function openShareItem(s: Sodium, key: Uint8Array, shareId: string, epoch: number, myId: string, r: RawShareItem): Item {
  const share = { id: shareId, orig: r.orig === true || r.orig === 1, addedBy: r.added_by, addedAt: r.added_at, own: r.added_by === myId, metaEnc: r.meta_enc };
  const base: Item = {
    id: r.id, kind: "other", size: r.size, segment_count: r.segment_count, created_at: r.created_at,
    has_thumb: !!r.has_thumb, has_preview: !!r.has_preview, share,
  };
  try {
    if (!isItemId(r.id)) throw new Error("bad item id");
    const itemKey = unwrapShareItemKey(s, unb64(s, r.key_wrap), key, shareId, epoch, r.id);
    try {
      const meta = toItemMeta(decryptSharedMeta(s, unb64(s, r.meta_enc), itemKey, shareId, r.id), r.created_at);
      if (!sizeMatches(meta, r.size, r.segment_count)) throw new Error("size mismatch");
      return { ...base, kind: kindOf(meta), itemKey, meta, base: metaDigest(r.meta_enc) };
    } catch (e) {
      s.memzero(itemKey);
      throw e;
    }
  } catch {
    return { ...base, broken: true };
  }
}

/** The shared copy as the library's metadata: only the allowed fields, a date a Date can hold (else the file's date,
 *  else when it was added: as the library and the web app do). */
export function toItemMeta(m: SharedMeta, createdAt = 0): ItemMeta {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("bad metadata");
  const lastModified = isTime(m.lastModified) ? m.lastModified : 0;
  const out: ItemMeta = {
    name: typeof m.name === "string" ? m.name.slice(0, 255) : "", mime: typeof m.mime === "string" ? m.mime : "",
    size: Number.isFinite(m.size) ? m.size : 0, lastModified,
    capture_ts: Math.round(isTime(m.capture_ts) ? m.capture_ts : isTime(m.lastModified) ? m.lastModified : createdAt * 1000),
  };
  for (const f of ["width", "height", "duration"] as const) if (Number.isFinite(m[f])) out[f] = m[f];
  if (m.gps && Number.isFinite(m.gps.lat) && Number.isFinite(m.gps.lon)) out.gps = { lat: m.gps.lat, lon: m.gps.lon };
  if (m.edit && typeof m.edit === "object") out.edit = m.edit as ItemMeta["edit"];
  // the link between a motion photo and its video (docs/MOTION.md), in the checked forms only
  const motion = motionRef(m), of = motionOf(m);
  if (motion) out.motion = motion;
  if (of) out.motion_of = of;
  return out;
}

/** All photos of a share, a page after the other (newest added last on the server: sorted by date here). */
export async function loadShareItems(sh: { id: string; epoch: number; key?: Uint8Array }): Promise<Item[]> {
  if (!sh.key) return [];
  const key = sh.key;
  const myId = session().me?.user.id ?? "";
  const s = await getSodium();
  const out: Item[] = [];
  let after = "";
  for (let i = 0; i < 400; i++) {
    const r = await api<{ items: RawShareItem[]; next: string }>("GET", `/api/shares/${sh.id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    if (!session().masterKey || key.every((b) => b === 0)) throw new Error("locked");
    for (const x of r.items ?? []) out.push(openShareItem(s, key, sh.id, sh.epoch, myId, x));
    if (!r.next || r.next === after) break;
    after = r.next;
  }
  return out.sort((a, b) => when(b) - when(a));
}
const when = (it: Item) => (it.meta?.capture_ts || it.created_at * 1000);

// ---- thumbnails, in memory only ----

const MAX_THUMBS = 600;
const thumbs = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();
let gen = 0;
onWipe(() => { gen++; thumbs.clear(); inflight.clear(); });

/** A shared photo's thumbnail as a data: URI (the newest few hundred stay in memory until the next lock). */
export function sharedThumbUri(it: Item): Promise<string | null> {
  if (!it.share || !it.has_thumb || it.broken || !it.itemKey) return Promise.resolve(null);
  const k = `${it.share.id}/${it.id}`;
  const hit = thumbs.get(k);
  if (hit) { thumbs.delete(k); thumbs.set(k, hit); return Promise.resolve(hit); }
  let p = inflight.get(k);
  if (!p) {
    const mine = gen;
    p = (async () => {
      const plain = await thumbBytes(it);
      try {
        if (mine !== gen || !session().masterKey) return null;
        const uri = "data:image/jpeg;base64," + N.base64(plain);
        thumbs.set(k, uri);
        while (thumbs.size > MAX_THUMBS) thumbs.delete(thumbs.keys().next().value!);
        return uri;
      } finally { plain.fill(0); }
    })().catch(() => null).finally(() => { if (mine === gen) inflight.delete(k); });
    inflight.set(k, p);
  }
  return p;
}
