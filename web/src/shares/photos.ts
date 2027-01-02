// Shared albums (shares.ts): the photos of a share, a ListSync per share, whole again at a new epoch.
import { api } from "../api";
import { getSodium, unb64, type Sodium } from "../crypto/sodium";
import { decryptSharedMeta, unwrapShareItemKey } from "../crypto/share";
import { segmentCount } from "../crypto/file";
import { metaDigest } from "../crypto/metaVersion";
import { byCapture, isItemId, linkParts, wellFormed, type Item } from "../items";
import { kindOfMeta, type ItemMeta } from "../media";
import { mem } from "../state";
import { ListSync, type Page } from "../shared/sync";
import { shareSource } from "../source";
import { items, keys, type RawRow, type Share, ShareError, shareKeyOf } from "./store";

// ---- the photos of a share ----



function decryptRows(s: Sodium, share: Share, key: Uint8Array, known: Map<string, { wrap: string; meta: string; item: Item }>, raw: RawRow[]): Item[] {
  const self = mem.me!.user.id;
  const src = shareSource(share.id);
  return raw.map((x): Item => {
    const k = known.get(x.id);
    if (k && k.wrap === x.key_wrap && k.meta === x.meta_enc && k.item.has_thumb === x.has_thumb && k.item.has_preview === x.has_preview && k.item.size === x.size) return k.item;
    const it: Item = {
      id: x.id, kind: x.kind, size: x.size, segment_count: x.segment_count, created_at: x.created_at, has_thumb: !!x.has_thumb, has_preview: !!x.has_preview,
      src, addedBy: x.added_by, addedAt: x.added_at, noOriginal: !x.orig && x.added_by !== self, sharedOrig: !!x.orig,
    };
    try {
      if (!isItemId(x.id)) throw new Error("bad item id");
      it.base = metaDigest(x.meta_enc);
      it.itemKey = unwrapShareItemKey(s, unb64(s, x.key_wrap), key, share.id, share.epoch, x.id);
      it.meta = wellFormed(decryptSharedMeta(s, unb64(s, x.meta_enc), it.itemKey, share.id, x.id) as unknown as ItemMeta, x.created_at);
      if (it.meta.size !== it.size || it.segment_count !== segmentCount(it.meta.size)) throw new Error("size mismatch");
      it.kind = kindOfMeta(it.meta);
      known.set(x.id, { wrap: x.key_wrap, meta: x.meta_enc, item: it });
    } catch {
      it.broken = true;
    }
    return it;
  });
}

/** The share's photos as shown (owner and joined members), newest capture first: a motion photo's linked video is
 *  left out and kept for its photo (docs/MOTION.md). */
export async function loadShareItems(share: Share): Promise<Item[]> {
  return linkParts(await loadShareRows(share)).shown;
}

/** Every row of the share, linked videos too; only what changed is fetched after the first load. */
export async function loadShareRows(share: Share): Promise<Item[]> {
  if (share.state === "invited" || share.problem) return [];
  const s = await getSodium();
  shareKeyOf(share);
  let e = items.get(share.id);
  if (!e || e.epoch !== share.epoch) {
    e?.sync.forget();
    const known = new Map<string, { wrap: string; meta: string; item: Item }>();
    const epoch = share.epoch;
    // the key is looked up at each page, not kept: every load of the list opens K_S again and wipes the copy before
    const keyNow = () => {
      const k = keys.get(share.id);
      if (!k || k.epoch !== epoch) throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
      return k.key;
    };
    const sync = new ListSync<Item>({ path: `/api/shares/${share.id}/items`, get: (p) => api<Page>("GET", p), decrypt: (raw) => decryptRows(s, share, keyNow(), known, raw as RawRow[]), order: byCapture });
    e = { epoch: share.epoch, sync, known };
    items.set(share.id, e);
  }
  return [...(await e.sync.load()).items];
}

/** The photos as last loaded (no request). */
export const shareItemsNow = (id: string): Item[] | null => items.get(id)?.sync.current ?? null;
