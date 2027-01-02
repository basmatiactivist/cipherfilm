// The photos of a shared album (docs/SHARING.md section 3.4): listed through the share, each item key opened with the
// share's key (bound to the share, the epoch and the item), the metadata the shared copy (an allow-list; the place
// only when the person adding included places), the thumbnails decrypted here into memory (data: URIs, never the
// encrypted cache folder or the native thumbnail pipeline: like the locked folder), dropped at every lock.
import { getSodium, type Sodium } from "@crypto/sodium";
import type { SharedMeta } from "@crypto/share";
import { openShareRow, sharedItemMeta, WHOLE_MS } from "@shared/record";
import { api } from "./api";
import { onWipe, session } from "./session";
import { thumbBytes, type Item, type ItemMeta } from "./library";
import N from "../modules/cf-native/src/CfNativeModule";

export interface RawShareItem {
  id: string; kind: "image" | "video" | "other"; size: number; segment_count: number; has_thumb: boolean; has_preview: boolean;
  created_at: number; added_by: string; added_at: number; key_wrap: string; meta_enc: string; orig: boolean | number;
}

/** One listed photo, opened; broken when its id, key or metadata didn't check out, or the server's plain record (its
 *  size and number of segments) doesn't match the metadata (shown as a plain tile, never trusted). Its kind comes from
 *  the metadata, as in the library: never the server's plain `kind` (@shared/record openShareRow, as on the web). */
export function openShareItem(s: Sodium, key: Uint8Array, shareId: string, epoch: number, myId: string, r: RawShareItem): Item {
  const share = { id: shareId, orig: r.orig === true || r.orig === 1, addedBy: r.added_by, addedAt: r.added_at, own: r.added_by === myId, metaEnc: r.meta_enc };
  const base: Item = {
    id: r.id, kind: "other", size: r.size, segment_count: r.segment_count, created_at: r.created_at,
    has_thumb: !!r.has_thumb, has_preview: !!r.has_preview, share,
  };
  try {
    return { ...base, ...openShareRow<ItemMeta>(s, key, shareId, epoch, r, WHOLE_MS) };
  } catch {
    return { ...base, broken: true };
  }
}

/** The shared copy as the library's metadata (@shared/record sharedItemMeta). */
export const toItemMeta = (m: SharedMeta, createdAt = 0): ItemMeta => sharedItemMeta<ItemMeta>(m, createdAt, WHOLE_MS);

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
