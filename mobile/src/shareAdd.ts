// Adding this account's own photos to a shared album (docs/SHARING.md sections 3.4 and 3.6): each item key wrapped
// under the share's key, the shared copy of the metadata (no place unless "Include places", off by default and
// remembered on this phone), and whether members may fetch the original: not for an image that has or may have a place
// while places aren't included (members get the preview), and a video with one asks (@crypto/share origFor).
import { File, Paths } from "expo-file-system";
import { b64, getSodium, type Sodium } from "@crypto/sodium";
import { encryptSharedMeta, fileHasPlace as fileHasPlaceOf, origFor, sharedMetaOf, wrapShareItemKey } from "@crypto/share";
import { api, ApiError } from "./api";
import { currentUnlock, type Unlock } from "./unlock";
import { onSignOut } from "./session";
import type { Item } from "./library";
import { refreshShares } from "./sharesStore";
import type { Share } from "./shares";
import { t } from "./i18n";
import { motionGoesAlong } from "@motion/link";
import { motionPart } from "./motionParts";

const BATCH = 500;

// ---- "Include places", remembered on this phone (default off) ----

const PREF = () => new File(Paths.document, "share-places.json");
let places: boolean | null = null;
export function includePlacesPref(): boolean {
  if (places !== null) return places;
  try { const f = PREF(); places = f.exists && JSON.parse(f.textSync())?.on === true; } catch { places = false; }
  return places;
}
export function setIncludePlacesPref(on: boolean) {
  places = on;
  try { PREF().write(JSON.stringify({ on })).catch(() => {}); } catch { /* this run only */ }
}
// Sign-out: the next account on this phone starts with places off again, not with the last person's choice.
onSignOut(() => {
  places = null;
  try { const f = PREF(); if (f.exists) f.delete(); } catch { /* gone */ }
});

// ---- the plan ----

/** Whether the item's file can carry a place: its metadata has one, or had one before the person changed it (the
 *  shared rule of web/src/crypto/share.ts, which origFor asks too). */
export const fileHasPlace = (meta: Item["meta"]): boolean => fileHasPlaceOf(meta as { gps?: unknown; orig?: unknown } | undefined);

export interface Plan {
  /** added as planned: orig 1 (the original for members) or 0 (the preview) */
  rows: { item: Item; orig: 0 | 1 }[];
  /** videos with a place while places aren't included: the person decides (share anyway: orig 1, or leave out) */
  ask: Item[];
  /** images shared without their original (they have or may have a place, and places aren't included) */
  withheld: number;
  /** not added: not this account's, not readable here, in the locked folder, or already in the album */
  skipped: number;
}

/** Whether an item can go into a share: this account's own, readable here, not a shared copy, not in the trash or the
 *  locked folder, and not in the album already (`inShare`). planAdd skips the rest. */
export const addable = (it: Item, inShare?: Set<string>): boolean =>
  !it.broken && !it.stale && !!it.meta && !!it.itemKey && !it.share && !it.trashed_at && !it.meta.locked && !inShare?.has(it.id);

/** The photos of an own album that sharing it may offer (the first share, "Share {n} new photos"). The album's list of
 *  ids comes from the server unauthenticated, so this is only what is offered: the add dialog shows each photo, and
 *  only those the person keeps selected go in. Archived photos are left out, as on the web (shares/add.ts
 *  albumPhotos): the person put them out of sight, and a server could list any of them in the album. */
export function albumPhotos(itemIds: readonly string[], library: readonly Item[], inShare?: Set<string>): Item[] {
  const lib = new Map(library.map((i) => [i.id, i]));
  return [...new Set(itemIds)].map((id) => lib.get(id)).filter((i): i is Item => !!i && addable(i, inShare) && i.meta?.archived !== true);
}

/** The selection after the offered list changed while the dialog is shown (a refresh, a live update): what the person
 *  left out stays out, and a photo new to the list starts unselected, so a change from the server never selects one. */
export function keepPicked(prev: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const now = new Set(ids);
  return new Set([...prev].filter((id) => now.has(id)));
}

/** What adding `items` would do (nothing is sent). `inShare`: the ids already in the album. */
export function planAdd(items: Item[], includePlaces: boolean, myItems: (it: Item) => boolean, inShare: Set<string> = new Set()): Plan {
  const plan: Plan = { rows: [], ask: [], withheld: 0, skipped: 0 };
  for (const it of items) {
    if (!addable(it, inShare) || !myItems(it)) { plan.skipped++; continue; }
    const o = origFor(it.meta!, includePlaces, it.kind);
    if (o === "ask") plan.ask.push(it);
    else { plan.rows.push({ item: it, orig: o }); if (o === 0) plan.withheld++; }
  }
  return plan;
}

/** The linked videos of the photos among `rows` that go along (docs/MOTION.md, @motion/link motionGoesAlong), each as
 *  its own row and always with its original: never when the photo's date or place was changed, else only when places
 *  are included or the video's own file was read for a place and holds none. Never asked about: one that would need
 *  asking stays out, and so does one not readable here, in the trash or in the locked folder. */
export function motionRows(rows: { item: Item; orig: 0 | 1 }[], includePlaces: boolean): { item: Item; orig: 1 }[] {
  const have = new Set(rows.map((r) => r.item.id));
  const out: { item: Item; orig: 1 }[] = [];
  for (const r of rows) {
    if (r.item.kind !== "image" || r.item.share) continue;
    const v = motionPart(r.item);
    if (!v || have.has(v.id) || v.broken || v.stale || !v.meta || !v.itemKey || v.share || v.trashed_at || v.meta.locked) continue;
    if (!motionGoesAlong(r.item.meta, v.meta, includePlaces)) continue;
    have.add(v.id);
    out.push({ item: v, orig: 1 });
  }
  return out;
}

/** The row of one item for the share's key and epoch. */
export function shareRow(s: Sodium, key: Uint8Array, shareId: string, epoch: number, it: Item, orig: 0 | 1, includePlaces: boolean) {
  return {
    id: it.id,
    key_wrap: b64(s, wrapShareItemKey(s, it.itemKey!, key, shareId, epoch, it.id)),
    meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(it.meta as unknown as Record<string, unknown>, includePlaces), it.itemKey!, shareId, it.id)),
    orig,
  };
}

/** Photos can't go in while the album waits for its new key (someone lost access and still holds this one): a wait,
 *  not a failure. The owner's own phone makes the key and goes on; a member is asked to try again in a moment. */
export class KeyRenewing extends Error {
  constructor() { super(t("The album's key is being renewed. Try again in a moment.")); }
}

/** Sends the rows, 500 at a time. At a new epoch meanwhile (409 epoch_changed) the share is loaded again and the rest
 *  wrapped under its new key. A new key due (409 needs_rotation): the owner makes it first, once; a member gets
 *  KeyRenewing. */
export async function addRows(sh: Share, picked: { item: Item; orig: 0 | 1 }[], includePlaces: boolean, onProgress?: (done: number, total: number) => void): Promise<number> {
  const u: Unlock = currentUnlock();
  // a motion photo's video goes along as its own row, after the rows picked; only those are counted
  const rows = [...picked, ...motionRows(picked, includePlaces)];
  const counted = (from: number, n: number) => Math.max(0, Math.min(from + n, picked.length) - from);
  const s = await getSodium();
  let share = sh;
  let done = 0;
  let renewed = false;
  // the owner's album waits for its new key (someone lost access, decided on this phone): made first, so nothing new
  // goes in under the key they still hold
  if (share.state === "owner" && share.keyDue && rows.length) {
    renewed = true;
    const { rotate } = await import("./sharesUpkeep");
    await rotate(share.id).catch(() => false);
    const again = (await refreshShares()).find((x) => x.id === share.id);
    if (!again || again.keyDue) throw new KeyRenewing();
    share = again;
  }
  for (let i = 0; i < rows.length;) {
    if (!share.key) throw new Error(t("This shared album couldn't be verified."));
    const part = rows.slice(i, i + BATCH);
    u.check(share.key, ...part.map((r) => r.item.itemKey));
    const items = part.map((r) => shareRow(s, share.key!, share.id, share.epoch, r.item, r.orig, includePlaces));
    try {
      await api("PUT", `/api/shares/${share.id}/items`, { epoch: share.epoch, items });
    } catch (e) {
      const code = e instanceof ApiError ? (e.body as { code?: string } | null)?.code : undefined;
      if (code === "epoch_changed") {
        const again = (await refreshShares()).find((x) => x.id === share.id);
        if (!again || again.epoch === share.epoch) throw e;
        share = again;
        continue;
      }
      if (code === "needs_rotation") {
        if (share.state !== "owner" || renewed) throw new KeyRenewing();
        renewed = true;
        const { rotate } = await import("./sharesUpkeep");
        await rotate(share.id).catch(() => false);
        const again = (await refreshShares()).find((x) => x.id === share.id);
        if (!again || again.keyDue) throw new KeyRenewing();
        share = again;
        continue;
      }
      if (e instanceof ApiError && e.status === 403 && code === "view_only") throw new Error(t("You can only view this album."));
      if (e instanceof ApiError && e.status === 403) throw new Error(t("Sharing is turned off on this server."));
      if (e instanceof ApiError && e.status === 413) throw new Error(t("This would go over your storage limit."));
      throw e;
    }
    done += counted(i, part.length);
    i += part.length;
    onProgress?.(done, picked.length);
  }
  return done;
}

/** The owner's album and its share are one list (docs/SHARING.md section 3.5): the ids that go into the album too when
 *  `rows` go into the share, with `alsoShared` (picked, already in the share) joining it. None for another's album. */
export function albumIdsFor(share: Pick<Share, "state" | "kind">, rows: { item: { id: string } }[], alsoShared: string[] = []): string[] {
  if (share.state !== "owner" || share.kind !== "album") return [];
  return [...new Set([...rows.map((r) => r.item.id), ...alsoShared])];
}

/** addRows, and for the owner's own album the same photos into the album (a video left out stays out of both). */
export async function addRowsWithAlbum(share: Share, rows: { item: Item; orig: 0 | 1 }[], includePlaces: boolean, onProgress?: (done: number, total: number) => void, alsoShared: string[] = []): Promise<number> {
  const n = await addRows(share, rows, includePlaces, onProgress);
  const ids = albumIdsFor(share, rows, alsoShared);
  if (ids.length) {
    const { addToAlbum } = await import("./albums");
    await addToAlbum(share.id, ids);
  }
  return n;
}
