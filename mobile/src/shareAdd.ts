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

/** What adding `items` would do (nothing is sent). `inShare`: the ids already in the album. */
export function planAdd(items: Item[], includePlaces: boolean, myItems: (it: Item) => boolean, inShare: Set<string> = new Set()): Plan {
  const plan: Plan = { rows: [], ask: [], withheld: 0, skipped: 0 };
  for (const it of items) {
    if (it.broken || it.stale || !it.meta || !it.itemKey || it.share || !myItems(it) || it.meta.locked || inShare.has(it.id)) { plan.skipped++; continue; }
    const o = origFor(it.meta as { gps?: unknown; orig?: unknown }, includePlaces, it.kind);
    if (o === "ask") plan.ask.push(it);
    else { plan.rows.push({ item: it, orig: o }); if (o === 0) plan.withheld++; }
  }
  return plan;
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
export async function addRows(sh: Share, rows: { item: Item; orig: 0 | 1 }[], includePlaces: boolean, onProgress?: (done: number, total: number) => void): Promise<number> {
  const u: Unlock = currentUnlock();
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
    i += part.length;
    done += part.length;
    onProgress?.(done, rows.length);
  }
  return done;
}
