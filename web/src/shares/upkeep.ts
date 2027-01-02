// Shared albums (shares.ts): keeping the shared copies of the metadata in step, and the upkeep at unlock (§3.6, §9).
import { api } from "../api";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { decryptSharedMeta, encryptSharedMeta, sharedNarrowed, sharedRewrite } from "../crypto/share";
import { metaDigest, metaVersion } from "../crypto/metaVersion";
import { isItemId, metaWritten, motionPart, writable, type Item } from "../items";
import { linkMotion } from "../motion/link";
import { editedInFile } from "../crypto/share";
import { kindOfMeta, type ItemMeta } from "../media";
import { mem } from "../state";
import { loadShareRows } from "./photos";
import { runRotations } from "./rotate";
import { need, type RawRow, type Share, sharesNow } from "./store";

// ---- keeping the shared copies of the metadata in step (§3.6, §9) ----

/** Writes the shared copy again from the item's (new) metadata (crypto/share.ts sharedRewrite). Only for a row that is
 *  this photo's own: the key the row's wrap opens to must be the photo's own item key. The server's `added_by` and its
 *  list of rows prove nothing: without this check a row it made up with an own photo's id would get that photo's
 *  private details sealed under a key the server chose (§3.6). Returns whether it wrote. */
async function rewriteShared(s: Sodium, share: Share, shared: Item, own: Item, prev: ItemMeta | undefined, meta: ItemMeta): Promise<boolean> {
  if (!own.itemKey || !shared.itemKey || shared.broken || own.src || !s.memcmp(shared.itemKey, own.itemKey)) return false;
  const r = sharedRewrite(meta as unknown as Record<string, unknown>, prev, shared.meta, !!shared.sharedOrig, kindOfMeta(meta));
  const enc = b64(s, encryptSharedMeta(s, r.meta, own.itemKey, share.id, shared.id));
  await api("PUT", `/api/shares/${share.id}/items/${shared.id}/meta`, { meta_enc: enc, base: shared.base, ...(r.lowerOrig ? { orig: 0 } : {}) });
  return true;
}

/** The shares whose photos this account can see. */
const open = () => (sharesNow() ?? []).filter((x) => !x.problem && (x.state === "owner" || x.state === "joined"));
/** The account's own and joined shares that didn't pass their checks: no key here, but members there may still fetch
 *  the copies of this account's photos. */
const refusedOpen = () => (sharesNow() ?? []).filter((x) => !!x.problem && (x.state === "owner" || x.state === "joined"));

/**
 * For a share that didn't pass its checks: the shared copies of own photos get only what takes something away
 * (crypto/share.ts sharedNarrowed: a place removed or moved leaves, a changed place or date takes the original away),
 * so an edit made while the share waits for a safety code comparison doesn't leave the old place or original with its
 * members. Without the share's key, a row counts as this photo's own only when its shared copy opens under the
 * photo's own item key (as on Android). `pick`: the own photo, its details before and now, for a row id.
 */
async function narrowRefused(s: Sodium, sh: Share, pick: (id: string) => { own: Item; prev: ItemMeta | undefined; meta: ItemMeta } | null): Promise<void> {
  const self = need().self;
  let after = "";
  for (let pages = 0; pages < 1000; pages++) {
    const r = await api<{ items?: RawRow[]; next?: string }>("GET", `/api/shares/${sh.id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    for (const x of r.items ?? []) {
      if (x.added_by !== self || !isItemId(x.id)) continue;
      const p = pick(x.id);
      if (!p?.own.itemKey || p.own.src) continue;
      try {
        const cur = decryptSharedMeta(s, unb64(s, x.meta_enc), p.own.itemKey, sh.id, x.id) as unknown as Record<string, unknown>;
        const n = sharedNarrowed(p.meta as unknown as Record<string, unknown>, p.prev, cur, !!x.orig, kindOfMeta(p.meta));
        if (!n) continue;
        await api("PUT", `/api/shares/${sh.id}/items/${x.id}/meta`, {
          meta_enc: b64(s, encryptSharedMeta(s, n.meta, p.own.itemKey, sh.id, x.id)), base: metaDigest(x.meta_enc), ...(n.lowerOrig ? { orig: 0 } : {}),
        });
      } catch { /* not this photo's own copy, or changed meanwhile: the next unlock */ }
    }
    if (!r.next || r.next === after) return;
    after = r.next;
  }
}

/** After an own photo's metadata was written here: every share holding it gets the new shared copy. */
export async function updateSharedCopies(it: Item, meta: ItemMeta): Promise<void> {
  if (it.src || !mem.me) return;
  const prev = it.meta; // the photo's details before this change (taken before any wait)
  const s = await getSodium();
  const self = mem.me.user.id;
  for (const sh of open()) {
    try {
      const rows = await loadShareRows(sh);
      const shared = rows.find((x) => x.id === it.id && x.addedBy === self && !x.broken);
      if (shared) await rewriteShared(s, sh, shared, it, prev, meta);
      // a changed date or place: the photo's video (its file still holds the old values) leaves the share
      const part = shared ? linkMotion(rows).parts.get(it.id) : undefined;
      if (part && part.addedBy === self && editedInFile(meta)) await api("DELETE", `/api/shares/${sh.id}/items/${part.id}`);
    } catch (e) { console.warn("Cipherfilm: a shared album's copy of a photo's details couldn't be updated:", e); }
  }
  for (const sh of refusedOpen()) {
    try { await narrowRefused(s, sh, (id) => (id === it.id ? { own: it, prev, meta } : null)); } catch (e) { console.warn("Cipherfilm: a shared album's copy of a photo's details couldn't be updated:", e); }
    // without the share's key, the photo's video is taken out by its id (a row that isn't there: nothing happens)
    const part = editedInFile(meta) ? motionPart(it) : undefined;
    if (part) await api("DELETE", `/api/shares/${sh.id}/items/${part.id}`).catch(() => {});
  }
}
let hooked = false;
export const hookEdits = () => { if (!hooked) { hooked = true; metaWritten.add((it, meta) => { void updateSharedCopies(it, meta); }); } };

/**
 * Upkeep at unlock, in the background: the new epochs waiting; and the shared copies of own photos whose metadata is
 * behind the item's (an edit from an app of 2.15.0 or before, or one whose update didn't get through), each only for
 * a row whose key is the photo's own (rewriteShared).
 * Photos of an own shared album that aren't in the share (added by an app of 2.15.0 or before, §9) are never added
 * here: the album's list of photos comes from the server unauthenticated, so a server could name any photo of the
 * library. missingFromShare finds them, and the album screen offers to add them with the usual question.
 */
export async function upkeep(library: Item[], onRotate?: (share: Share, done: number, total: number) => void): Promise<{ rotations: { share: Share; error: string }[] }> {
  const rotations = await runRotations(onRotate);
  const s = await getSodium();
  const self = need().self;
  const lib = new Map(library.map((i) => [i.id, i]));
  for (const sh of open()) {
    try {
      const shared = await loadShareRows(sh);
      for (const x of shared) {
        const own = x.addedBy === self ? lib.get(x.id) : undefined;
        if (own && writable(own) && !x.broken && metaVersion(own.meta) > metaVersion(x.meta)) await rewriteShared(s, sh, x, own, own.meta, own.meta!);
      }
    } catch (e) { console.warn("Cipherfilm: a shared album's upkeep didn't finish:", e); }
  }
  for (const sh of refusedOpen()) {
    try {
      await narrowRefused(s, sh, (id) => { const own = lib.get(id); return own && writable(own) ? { own, prev: own.meta, meta: own.meta! } : null; });
    } catch (e) { console.warn("Cipherfilm: a shared album's upkeep didn't finish:", e); }
  }
  return { rotations };
}

/** The own photos of an own shared album that aren't in the share (put in the album by an app of 2.15.0 or before):
 *  offered on the album screen, added only when the person says so (AddDialog). Archived ones are left out. */
/** A shared album's photos as this account sees them: without its own photos it moved into the locked folder (`locked`:
 *  the library's locked items, edit/folders.ts splitLocked), which show only in that folder (docs/EDITING.md). The
 *  move doesn't take them out of the share, so members still see them; this account just doesn't, outside the folder
 *  (as the Android app's withoutLocked). */
export function withoutLocked<T extends { id: string }>(shared: readonly T[], locked: readonly { id: string }[]): T[] {
  if (!locked.length) return [...shared];
  const ids = new Set(locked.map((i) => i.id));
  return shared.filter((x) => !ids.has(x.id));
}

export function missingFromShare(share: Share, album: { itemIds: string[] }, library: Item[], shared: Item[]): Item[] {
  if (share.state !== "owner" || share.problem || !share.canAdd) return [];
  const inShare = new Set(shared.map((x) => x.id));
  const lib = new Map(library.map((i) => [i.id, i]));
  return album.itemIds.filter((id) => !inShare.has(id)).map((id) => lib.get(id))
    .filter((i): i is Item => !!i && !i.src && writable(i) && !i.trashed_at && i.meta?.locked !== true && i.meta?.archived !== true);
}
