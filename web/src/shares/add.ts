// Shared albums (shares.ts): adding photos and taking them out (docs/SHARING.md §3.4, §3.6).
import { api, ApiError } from "../api";
import { b64, getSodium } from "../crypto/sodium";
import { encryptSharedMeta, origFor, sharedMetaOf, wrapShareItemKey } from "../crypto/share";
import { motionPart, writable, type Item } from "../items";
import { linkMotion, motionGoesAlong } from "../motion/link";
import { shareItemsNow } from "./photos";
import { ADD_BATCH, rotate } from "./rotate";
import { loadShares, type Share, shareById, ShareError, shareKeyOf } from "./store";

// ---- adding photos (§3.4, §3.6) ----

/** What happens to the photos picked for a shared album: each own, readable photo goes in with or without its
 *  original; a video whose file holds a place, without places, is the person's choice ("share" anyway or "leave" it
 *  out; "preview" shares only its still, for the repair that can't ask). Locked, stale, unreadable and other people's
 *  photos are skipped. */
export interface AddPlan { add: { it: Item; orig: 0 | 1 }[]; withoutOriginal: number; videosWithPlace: number; leftOut: Item[]; skipped: number;
  /** the linked videos of motion photos among `add` that go along (docs/MOTION.md, motion/link.ts motionGoesAlong):
   *  always with their original; one that would need asking or holds a place not included stays out, unasked */
  parts: { it: Item; orig: 1 }[] }

export function planAdd(list: Item[], places: boolean, videos: "share" | "leave" | "preview" = "leave"): AddPlan {
  const plan: AddPlan = { add: [], withoutOriginal: 0, videosWithPlace: 0, leftOut: [], skipped: 0, parts: [] };
  for (const it of list) {
    if (it.src || !writable(it) || it.trashed_at || it.meta!.locked === true) { plan.skipped++; continue; }
    const part = it.kind === "image" ? motionPart(it) : undefined;
    // never a video in the locked folder (linkMotion doesn't link one to an open photo; checked here once more)
    if (part && writable(part) && !part.src && !part.trashed_at && part.meta!.locked !== true && motionGoesAlong(it.meta, part.meta, places)) plan.parts.push({ it: part, orig: 1 });
    const o = origFor(it.meta!, places, it.kind);
    if (o === "ask") {
      plan.videosWithPlace++;
      if (videos === "leave") { plan.leftOut.push(it); continue; }
      plan.add.push({ it, orig: videos === "share" ? 1 : 0 });
      continue;
    }
    plan.add.push({ it, orig: o });
    if (o === 0) plan.withoutOriginal++;
  }
  return plan;
}

/** "Include places", remembered in this browser (off by default, §3.6). */
const PLACES = "cf-share-places";
export const placesDefault = (): boolean => { try { return localStorage.getItem(PLACES) === "1"; } catch { return false; } };
export const rememberPlaces = (on: boolean) => { try { on ? localStorage.setItem(PLACES, "1") : localStorage.removeItem(PLACES); } catch { /* storage off */ } };

/** Adds the account's own photos to a share as planned: each key wrapped under K_S, the shared copy of its metadata,
 *  whether members get the original. A new epoch meanwhile (409 epoch_changed): the share loads again, once more.
 *  A new key due (409 needs_rotation: someone lost access and still holds this one): the owner makes it first and
 *  goes on; a member is asked to try again once the owner's device has made it. */
export async function addPlanned(share: Share, plan: AddPlan, places: boolean): Promise<number> {
  if (!plan.add.length) return 0;
  if (!share.canAdd) throw new ShareError(share.frozen ? "Sharing is turned off on this server, so nothing can be added." : "You can view this album but not add to it.");
  const s = await getSodium();
  let sh = share;
  // the owner's album waits for its new key (someone lost access, decided here): it is made first, so nothing new
  // goes in under the key they still hold
  if (sh.state === "owner" && sh.keyDue) {
    await rotate(sh);
    const again = shareById(sh.id);
    if (!again || again.problem) throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
    if (again.keyDue) throw new KeyRenewing();
    sh = again;
  }
  for (let tries = 0; ; tries++) {
    const key = shareKeyOf(sh);
    const rows = [...plan.add, ...(plan.parts ?? [])].map(({ it, orig }) => ({
      id: it.id, orig,
      key_wrap: b64(s, wrapShareItemKey(s, it.itemKey!, key, sh.id, sh.epoch, it.id)),
      meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(it.meta as unknown as Record<string, unknown>, places), it.itemKey!, sh.id, it.id)),
    }));
    try {
      for (let i = 0; i < rows.length; i += ADD_BATCH) await api("PUT", `/api/shares/${sh.id}/items`, { epoch: sh.epoch, items: rows.slice(i, i + ADD_BATCH) });
      break;
    } catch (e) {
      const due = e instanceof ApiError && e.status === 409 && e.code === "needs_rotation";
      if (due && (sh.state !== "owner" || tries >= 1)) throw new KeyRenewing();
      if (!due && !(e instanceof ApiError && e.status === 409 && e.code === "epoch_changed")) throw e;
      if (tries >= 1) throw e;
      let again = (await loadShares()).find((x) => x.id === sh.id);
      if (!again || again.problem) throw e;
      if (due && again.state === "owner" && again.keyDue) {
        await rotate(again);
        again = shareById(sh.id);
        if (!again || again.problem) throw e;
      }
      sh = again;
    }
  }
  return plan.add.length;
}

/** Photos can't go in while the album waits for its new key (someone lost access): not an error, a wait. */
export class KeyRenewing extends ShareError {
  constructor() { super("The album's key is being renewed after someone left. Try adding these photos again in a moment."); }
}

/** Takes a photo out of the share (never deletes it): the owner any, a member only their own. A motion photo's
 *  linked video in the share goes with it (docs/MOTION.md). */
export async function removeFromShare(share: Share, itemId: string): Promise<void> {
  const rows = shareItemsNow(share.id);
  const part = rows ? linkMotion(rows).parts.get(itemId) : undefined;
  await api("DELETE", `/api/shares/${share.id}/items/${itemId}`);
  if (part) await api("DELETE", `/api/shares/${share.id}/items/${part.id}`).catch(() => {});
}
