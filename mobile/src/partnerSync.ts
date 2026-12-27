// Keeping the owner's partner share in step with the library (docs/SHARING.md section 19, @crypto/partner): the
// owner's unlocked phone adds what the settings want and takes out what they no longer want. The background backup
// has no master key and can't do it, so it runs here: after unlock once the shares and the library are loaded, after
// a live update of the shares or the library (a little later, so a run of changes makes one pass), and right after
// the settings change.
//
// A pass recomputes the whole difference each time (planCatchUp), so it is idempotent and picks up where an
// interrupted one stopped. Nothing is added without settings that open here, aren't older than ones this phone saw,
// and name this very share (then only what may never be shared leaves: photos moved into the locked folder or the
// archive, gone to the trash, or rows that aren't the photo's own). A row counts as the photo's own only when its wrap
// opens, under the share's key, to exactly the photo's own item key and its shared copy opens under that key: the
// server's list of rows and its `added_by` prove nothing. The locked folder's photos are part of the library given to
// the plan (marked), so a photo moved there leaves the share; they are never added.
import { b64, unb64, type Sodium } from "@crypto/sodium";
import { decryptSharedMeta, encryptSharedMeta, origFor, sharedMetaOf, unwrapShareItemKey, wrapShareItemKey } from "@crypto/share";
import { CATCH_UP_ADD, CATCH_UP_REMOVE, planCatchUp, type PartnerCandidate, type PartnerRow, type PartnerSettings } from "@crypto/partner";
import { metaDigest } from "@crypto/metaVersion";
import { motionGoesAlong } from "@motion/link";
import { api, ApiError } from "./api";
import type { Item } from "./library";
import type { RawShareItem } from "./shareItems";

const BATCH = 500;

/** The share as a pass needs it (shares.ts Share). */
export interface PartnerShare {
  id: string;
  epoch: number;
  /** K_S of the epoch, opened by the owner's checks */
  key?: Uint8Array;
  keyDue: boolean;
  frozen: boolean;
}

/** One photo of the library as the pass sees it: `ready` when this phone can vouch for it (finished, readable, its key
 *  wrapped with the master key or uploaded from here: ownUploads.ts matchable); `locked` for the locked folder's. */
export interface PartnerLibItem { item: Item; ready: boolean; locked: boolean;
  /** a motion photo's linked video (docs/MOTION.md): its photo's id; it follows the photo in and out */
  motionOf?: string }

export interface PassInput {
  s: Sodium;
  share: PartnerShare;
  /** the settings, only when they opened, weren't rolled back and name this share; null: removals only */
  settings: PartnerSettings | null;
  library: PartnerLibItem[];
  /** the photos showing one of the chosen people, null when this phone can't tell (see planCatchUp) */
  personItems: ReadonlySet<string> | null;
  limits?: { add: number; remove: number };
}

export interface PassHooks {
  /** throws once the app locked (nothing more is sent then) */
  check: () => void;
  /** the share loaded again (after a new epoch, or once its new key is made) */
  reload: () => Promise<PartnerShare | null>;
  /** makes the new key the share is due for (sharesUpkeep.ts rotate) */
  rotate: (id: string) => Promise<boolean>;
}

export interface PassResult { added: number; removed: number; narrowed: number; more: boolean; rows: Set<string>; share: PartnerShare }

const code = (e: unknown) => (e instanceof ApiError ? (e.body as { code?: string } | null)?.code : undefined);

/** Every row of the share as listed for the owner (finished photos, not in the trash). */
export async function partnerRows(id: string): Promise<RawShareItem[]> {
  const out: RawShareItem[] = [];
  let after = "";
  for (let i = 0; i < 2000; i++) {
    const r = await api<{ items?: RawShareItem[]; next?: string }>("GET", `/api/shares/${id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    out.push(...(r.items ?? []));
    if (!r.next || r.next <= after) break;
    after = r.next;
  }
  return out;
}

/** A row as the plan sees it: the photo's own only when its wrap opens to the photo's own item key and its shared copy
 *  opens under that key; `place` when that copy carries one. */
export function judgeRow(s: Sodium, share: PartnerShare, r: RawShareItem, lib: PartnerLibItem | undefined): PartnerRow {
  const no: PartnerRow = { id: r.id, own: false, place: false };
  const own = lib?.item.itemKey;
  if (!lib || !own || !share.key) return no;
  let ik: Uint8Array;
  try { ik = unwrapShareItemKey(s, unb64(s, r.key_wrap), share.key, share.id, share.epoch, r.id); } catch { return no; }
  try {
    if (ik.length !== own.length || !s.memcmp(ik, own)) return no;
  } finally { s.memzero(ik); }
  try {
    const m = decryptSharedMeta(s, unb64(s, r.meta_enc), own, share.id, r.id) as { gps?: unknown };
    return { id: r.id, own: true, place: !!m.gps };
  } catch { return no; }
}

/** The plan's view of a library photo. `hasOwnRow`: the share holds a row of it that is its own (judgeRow), made by one
 *  of the owner's devices that could vouch for it: kept, even where this phone can't vouch for it itself (another
 *  phone's backup, sealed to the public key until that phone wraps it again under the master key, rewrap.ts), so two
 *  of the owner's devices don't take turns adding and taking it out. Adding still needs `ready` here. */
export function candidateOf(x: PartnerLibItem, hasOwnRow = false): PartnerCandidate {
  const m = x.item.meta;
  return {
    id: x.item.id,
    ready: (x.ready || hasOwnRow) && !x.item.broken && !x.item.stale && !!m && !!x.item.itemKey,
    trashed: !!x.item.trashed_at,
    locked: x.locked || m?.locked === true,
    archived: m?.archived === true,
    capture: m?.capture_ts && Number.isFinite(m.capture_ts) ? m.capture_ts : x.item.created_at * 1000,
  };
}

/** A new row: the item key under K_S, the shared copy (a place only with places), the original only where @crypto/share
 *  origFor allows it without asking ("ask", a video that may hold a place while places are off: its still). */
export function partnerRow(s: Sodium, share: PartnerShare, it: Item, places: boolean) {
  const meta = it.meta as unknown as Record<string, unknown>;
  const o = origFor(meta as { gps?: unknown; orig?: unknown; gps_read?: unknown }, places, it.kind);
  return {
    id: it.id,
    key_wrap: b64(s, wrapShareItemKey(s, it.itemKey!, share.key!, share.id, share.epoch, it.id)),
    meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, places), it.itemKey!, share.id, it.id)),
    orig: o === 1 ? 1 : 0,
  };
}

/** One pass: what the plan says, done. */
export async function partnerPass(inp: PassInput, hooks: PassHooks): Promise<PassResult> {
  const { s } = inp;
  let share = inp.share;
  // a new key due (someone lost access): made first, so nothing new goes in under the key they still hold
  if (share.keyDue && inp.settings && !share.frozen) {
    await hooks.rotate(share.id).catch(() => false);
    share = (await hooks.reload()) ?? share;
  }
  const byId = new Map(inp.library.map((x) => [x.item.id, x]));
  const raw = await partnerRows(share.id);
  hooks.check();
  const rawById = new Map(raw.map((r) => [r.id, r]));
  const rows = raw.map((r) => judgeRow(s, share, r, byId.get(r.id)));
  const limits = inp.limits ?? { add: CATCH_UP_ADD, remove: CATCH_UP_REMOVE };
  // without usable settings, or while the share can't grow: only what must leave (the rest of a full plan's removals
  // too: rows not the photo's own, photos gone, in the locked folder or the archive); nothing narrowed or added
  const adding = !!inp.settings && !share.frozen && !share.keyDue && !!share.key;
  const st: PartnerSettings = inp.settings ?? { v: 1, s: share.id, since: 0, people: [], places: true };
  const ownRows = new Set(rows.filter((r) => r.own).map((r) => r.id));
  const candidates = inp.library.map((x) => {
    const c = candidateOf(x, ownRows.has(x.item.id));
    if (x.motionOf === undefined) return c;
    // in only where it may go along with its photo under these places (@motion/link motionGoesAlong)
    const photo = byId.get(x.motionOf)?.item;
    return { ...c, motionOf: x.motionOf, goesAlong: !!photo?.meta && !!x.item.meta && motionGoesAlong(photo.meta, x.item.meta, st.places) };
  });
  const plan = adding
    ? planCatchUp(candidates, rows, st, inp.personItems, limits)
    : (() => { const p = planCatchUp(candidates, rows, { ...st, since: 0, people: [], places: true }, null, { add: 0, remove: limits.remove }); return { ...p, add: [], narrow: [], more: p.remove.length >= limits.remove && rows.length > p.remove.length }; })();
  const inShare = new Set(rows.map((r) => r.id));
  let removed = 0, narrowed = 0, added = 0;

  for (const id of plan.remove) {
    hooks.check();
    try {
      await api("DELETE", `/api/shares/${share.id}/items/${id}`);
      removed++;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    inShare.delete(id);
  }

  for (const id of adding ? plan.narrow : []) {
    const it = byId.get(id)?.item;
    const r = rawById.get(id);
    if (!it?.meta || !it.itemKey || !r) continue;
    hooks.check();
    const meta = it.meta as unknown as Record<string, unknown>;
    const withheld = origFor(meta as { gps?: unknown; orig?: unknown; gps_read?: unknown }, false, it.kind) !== 1;
    try {
      await api("PUT", `/api/shares/${share.id}/items/${id}/meta`, {
        meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, false), it.itemKey, share.id, id)), base: metaDigest(r.meta_enc), ...(withheld ? { orig: 0 } : {}),
      });
      narrowed++;
    } catch (e) {
      // changed meanwhile, or gone: the next pass sees it as it is then
      if (!(e instanceof ApiError && (e.status === 409 || e.status === 404))) throw e;
    }
  }

  if (adding && plan.add.length) {
    const want = plan.add.map((id) => byId.get(id)!.item).filter((it) => it?.meta && it.itemKey);
    let renewed = false, reloaded = false;
    for (let i = 0; i < want.length;) {
      if (!share.key) break;
      hooks.check();
      const part = want.slice(i, i + BATCH);
      const items = part.map((it) => partnerRow(s, share, it, st.places));
      try {
        await api("PUT", `/api/shares/${share.id}/items`, { epoch: share.epoch, items });
      } catch (e) {
        const c = code(e);
        if (c === "epoch_changed" && !reloaded) {
          reloaded = true;
          const again = await hooks.reload();
          if (!again || again.epoch === share.epoch || !again.key) throw e;
          share = again;
          continue;
        }
        if (c === "needs_rotation" && !renewed) {
          renewed = true;
          await hooks.rotate(share.id).catch(() => false);
          const again = await hooks.reload();
          if (!again || again.keyDue || !again.key) throw e;
          share = again;
          continue;
        }
        throw e;
      }
      for (const it of part) inShare.add(it.id);
      added += part.length;
      i += part.length;
    }
  }
  return { added, removed, narrowed, more: plan.more, rows: inShare, share };
}
