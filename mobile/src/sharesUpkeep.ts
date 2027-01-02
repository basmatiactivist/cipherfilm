// What the owner's (and a member's) device does for the shares without being asked (docs/SHARING.md sections 3.6 and
// 3.8): a new epoch for a share someone lost access to, right after the removal or at the next unlock, as this phone
// decides it (Share.keyDue; the server's needs_rotation is only a hint); and the shared copies of this account's
// photos' metadata kept in step with the photos' own (an edit here, or on a 2.15.0 app).
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import {
  decryptSharedMeta, editedInFile, encryptSharedMeta, encryptShareName, hash32, newShareKey, sealGrant, sharedMetaOf, sharedNarrowed, sharedRewrite, unwrapShareItemKey,
  wrapOwnShareKey, wrapShareItemKey, type RosterLink, type RosterMember,
} from "@crypto/share";
import { expired } from "@crypto/rotationDue";
import { linkKeyFrom, wrapLinkKey } from "@crypto/link";
import { openOwnerCopy } from "./linkOwnerCopy";
import { metaDigest, metaVersion } from "@crypto/metaVersion";
import { commentKey, wrapPrevCommentKey } from "@crypto/comment";
import { api, ApiError } from "./api";
import { currentUnlock, type Unlock } from "./unlock";
import { baseOf, checkedId, freshShare, nextSeq, noteSigned, signRoster, ShareNeedsCheck, type Share } from "./shares";
import type { RawShareItem } from "./shareItems";
import type { ItemMeta } from "./library";
import { kindOf } from "@shared/kind";
import { refreshShares, sharesNow } from "./sharesStore";
import { t } from "./i18n";
import { libraryParts } from "./motionParts";

const ROTATE_BATCH = 2000;

/** Every row of an owned share with its wrap, for a new epoch: the owner's rotation list, which has the photos in the
 *  trash too (the album's list leaves them out, but they need the new key for a restore). */
export async function rotationRows(id: string): Promise<{ id: string; key_wrap: string }[]> {
  const out: { id: string; key_wrap: string }[] = [];
  let after = "";
  for (let i = 0; i < 10_000; i++) {
    const r = await api<{ items: { id: string; key_wrap: string }[]; next: string }>("GET", `/api/shares/${id}/rotate/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    out.push(...(r.items ?? []));
    if (!r.next || r.next <= after) break;
    after = r.next;
  }
  return out;
}

/** Every row of a share as its list shows it (finished photos, not in the trash). */
export async function allRows(id: string): Promise<RawShareItem[]> {
  const out: RawShareItem[] = [];
  let after = "";
  for (let i = 0; i < 1000; i++) {
    const r = await api<{ items: RawShareItem[]; next: string }>("GET", `/api/shares/${id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    out.push(...(r.items ?? []));
    if (!r.next || r.next === after) break;
    after = r.next;
  }
  return out;
}

/** The links a new epoch can't keep: password links whose owner copy holds f alone (made before the owner copy held
 *  the link key, or by an app that doesn't write it). Their key needs the password, which no device keeps: revoked. */
export function unkeptLinksOf(s: Sodium, master: Uint8Array, sh: Share): string[] {
  const signed = baseOf(sh).links;
  return (sh.raw.links ?? []).filter((l) => {
    // whether a link has a password is what the owner signed, never the server's flag (a link it calls passwordless
    // would otherwise get the new key under f alone)
    const entry = signed.find((x) => x.linkId === l.id);
    if (!entry || !entry.hasPassword) return false;
    try {
      const c = openOwnerCopy(s, unb64(s, l.owner_copy), master, l.id);
      s.memzero(c.f);
      if (c.linkKey) { s.memzero(c.linkKey); return false; }
      return true;
    } catch { return true; }
  }).map((l) => l.id);
}

/** The links the server still lists whose signed expiry has passed: their holders lost access, so they are revoked
 *  before a new epoch and never get its key. */
export function expiredLinksOf(sh: Share, now = Math.floor(Date.now() / 1000)): string[] {
  const signed = baseOf(sh).links;
  return (sh.raw.links ?? []).filter((l) => { const e = signed.find((x) => x.linkId === l.id); return !!e && expired(e.expiresAt, now); }).map((l) => l.id);
}

/** The roster's next entries at the new epoch: every member's new grant (to the key pinned for them), every link's new
 *  wrapped key. A member whose key isn't the one the owner signed stops the rotation (compare first, or remove). */
export function nextEpochParts(s: Sodium, u: Unlock, sh: Share, newKey: Uint8Array, epoch: number) {
  const b = baseOf(sh);
  const grants: Record<string, string> = {};
  const members: RosterMember[] = [];
  for (const raw of sh.raw.members) {
    const entry = b.members.find((m) => m.userId === raw.user_id);
    const view = sh.members.find((m) => m.userId === raw.user_id);
    const id = view?.person?.identity;
    if (!entry || !id || view.status !== "ok" || !s.memcmp(id.fp, entry.fp)) throw new ShareNeedsCheck(view?.person ?? { identity: null, pin: "bad", compared: false }, view?.email || raw.email);
    const g = sealGrant(s, newKey, id.kemPubkey, sh.id, id.userId, epoch);
    grants[id.userId] = b64(s, g);
    members.push({ ...entry, grantHash: hash32(s, g) });
  }
  const links: Record<string, string> = {};
  const rlinks: RosterLink[] = [];
  for (const raw of sh.raw.links ?? []) {
    const entry = b.links.find((l) => l.linkId === raw.id);
    // the link as the owner signed it (password, expiry): the server's word for either changes nothing (web: rotateOnce)
    if (!entry || entry.hasPassword !== !!raw.has_password || entry.expiresAt !== raw.expires_at) throw new Error(t("The album's links changed meanwhile. Try again."));
    // an expired link never gets the new key (revoked before; one that expired just now: next time)
    if (expired(entry.expiresAt, Math.floor(Date.now() / 1000))) throw new Error(t("The album's links changed meanwhile. Try again."));
    const c = openOwnerCopy(s, unb64(s, raw.owner_copy), u.masterKey, raw.id);
    const f = c.f;
    // a password link: the key kept in the owner's copy; without a password: made again from f
    if (entry.hasPassword && !c.linkKey) { s.memzero(f); throw new Error(t("The album's links changed meanwhile. Try again.")); }
    const kl = c.linkKey ?? linkKeyFrom(s, f);
    try {
      const w = wrapLinkKey(s, newKey, kl, raw.id, epoch);
      links[raw.id] = b64(s, w);
      rlinks.push({ ...entry, keyHash: hash32(s, w) });
    } finally { s.memzero(f); s.memzero(kl); }
  }
  return { grants, members, links, rlinks };
}

/** What the last rotations took out: rows whose key didn't open under the old key (a member's bad wrap). */
export const rotationDropped = { rows: 0 };

/** 409 rotation_replaced: another of the owner's devices started the new key after this one; it carries on. */
const replacedBy = (e: unknown) => e instanceof ApiError && (e.body as { code?: string } | null)?.code === "rotation_replaced";

/**
 * A new epoch for an owned share (section 3.8): password links revoked first, then a new key, every row's item key
 * wrapped under it, every member's grant and link key made again, one commit. Rows added meanwhile (409 missing) are
 * wrapped and committed again; a change of members or links meanwhile starts over. A row whose key doesn't open
 * under the old key (the server checks only a wrap's length, so a member with "add" can send a bad one) is taken out
 * of the share and counted (rotationDropped), so one bad row can't hold up the new key. Another device starting the
 * new key meanwhile (409 rotation_replaced): the list is loaded again and this one stops, false, without an error.
 */
export async function rotate(shareId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let sh = await freshShare(shareId);
    if (sh.state !== "owner" || !sh.keyDue) return false;
    if (!sh.key || !sh.roster || sh.problem) throw new Error(t("This shared album couldn't be verified."));
    // a password link whose owner copy lacks its key (it would need the password): it stops working at a new epoch;
    // a link whose signed expiry passed, still listed: its holders lost access
    for (const lid of new Set([...unkeptLinksOf(await getSodium(), currentUnlock().masterKey, sh), ...expiredLinksOf(sh)])) {
      const { revokeLinkOnly } = await import("./shareLinks");
      await revokeLinkOnly(sh, lid);
      sh = await freshShare(shareId);
    }
    const u = currentUnlock();
    const s = await getSodium();
    const epoch = sh.epoch + 1;
    const old = sh.key!;
    const started = await api<{ rotation?: string }>("POST", `/api/shares/${sh.id}/rotate`, { epoch });
    const rotation = started?.rotation;
    if (!rotation || !/^[0-9a-f]{32}$/.test(rotation)) throw new Error(t("The album's key couldn't be renewed. It is tried again at the next unlock."));
    const key = newShareKey(s);
    try {
      const wrapRows = async (rows: { id: string; key_wrap: string }[]) => {
        for (let i = 0; i < rows.length; i += ROTATE_BATCH) {
          const items: { id: string; key_wrap: string }[] = [];
          for (const r of rows.slice(i, i + ROTATE_BATCH)) {
            let ik: Uint8Array;
            try { ik = unwrapShareItemKey(s, unb64(s, r.key_wrap), old, sh.id, sh.epoch, r.id); } catch {
              await api("DELETE", `/api/shares/${sh.id}/items/${checkedId(r.id)}`).catch((e) => { if (!(e instanceof ApiError && e.status === 404)) throw e; });
              rotationDropped.rows++;
              console.warn(`Cipherfilm: a photo whose key couldn't be opened was taken out of shared album ${sh.id} at its new key`);
              continue;
            }
            try { items.push({ id: r.id, key_wrap: b64(s, wrapShareItemKey(s, ik, key, sh.id, epoch, r.id)) }); } finally { s.memzero(ik); }
          }
          u.check(key);
          if (items.length) await api("PUT", `/api/shares/${sh.id}/rotate/items`, { epoch, rotation, items });
        }
      };
      try {
        await wrapRows(await rotationRows(sh.id));
      } catch (e) {
        if (replacedBy(e)) { await refreshShares().catch(() => {}); return false; }
        throw e;
      }
      const parts = nextEpochParts(s, u, sh, key, epoch);
      const nameEnc = encryptShareName(s, sh.name, key, sh.id, epoch);
      const seq = nextSeq(sh);
      // the old epoch's comment key under the new one's (section 18): comments written before stay readable
      const prevWrap = (() => {
        const a = commentKey(s, old, sh.epoch), b = commentKey(s, key, epoch);
        try { return b64(s, wrapPrevCommentKey(s, a, b, sh.id, sh.epoch)); } finally { s.memzero(a); s.memzero(b); }
      })();
      const body = () => ({
        epoch, rotation, name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, key, u.masterKey, sh.id, epoch)), grants: parts.grants, links: parts.links,
        prev_wrap: prevWrap, ...signRoster(s, u, sh, { seq, epoch, nameEnc, members: parts.members, links: parts.rlinks }),
      });
      for (let i = 0; i < 5; i++) {
        try {
          await api("POST", `/api/shares/${sh.id}/rotate/commit`, body());
          noteSigned(sh.id, seq);
          return true;
        } catch (e) {
          if (replacedBy(e)) { await refreshShares().catch(() => {}); return false; }
          const code = e instanceof ApiError ? (e.body as { code?: string; missing?: string[] } | null) : null;
          if (code?.code === "missing" && code.missing?.length) {
            const want = new Set(code.missing);
            const late = (await rotationRows(sh.id)).filter((r) => want.has(r.id));
            if (!late.length) throw e;
            try { await wrapRows(late); } catch (e2) {
              if (replacedBy(e2)) { await refreshShares().catch(() => {}); return false; }
              throw e2;
            }
            continue;
          }
          if (code?.code === "members_changed" || code?.code === "roster_seq") break; // start over with the newest share
          throw e;
        }
      }
    } finally {
      s.memzero(key);
    }
  }
  throw new Error(t("The album's key couldn't be renewed. It is tried again at the next unlock."));
}

/** The owned shares that need a new epoch as this phone decides it (keyDue), done now (at unlock, and after a
 *  removal or a revoked link); one that can't be made now stays due for the next unlock. */
export async function rotatePending(): Promise<void> {
  const list = sharesNow() ?? (await refreshShares());
  for (const sh of list) {
    if (sh.state !== "owner" || !sh.keyDue) continue;
    try { await rotate(sh.id); } catch { /* the next unlock */ }
  }
}

// ---- shared metadata in step (section 3.6) ----

/** The shared copy an item's metadata makes now, or null when the existing one is current (by its version). Places
 *  stay included only where the existing copy holds exactly the place the photo had before (`prev`; at a catch-up
 *  its current one), so a copy someone else made up can't turn places on; a place or date changed after sharing
 *  takes the original away from members (lowerOrig: the request sets orig 0). The shared rule: @crypto/share
 *  sharedRewrite. */
export function nextSharedMeta(own: ItemMeta, shared: { mv?: number; gps?: unknown }, prev: { gps?: unknown } | undefined = own, rowOrig = false): { meta: ReturnType<typeof sharedMetaOf>; lowerOrig: boolean } | null {
  if (metaVersion(shared) >= metaVersion(own)) return null;
  return sharedRewrite(own as unknown as Record<string, unknown>, prev, shared, rowOrig, kindOf({ mime: own.mime ?? "", name: own.name ?? "" }));
}

/** Only rows whose metadata opens under the photo's own item key are written again: the server's added_by proves
 *  nothing, and a row it made up for a photo can't be opened with that photo's key. A share that didn't pass its
 *  checks here (`sh.problem`: a changed key, a roster that didn't verify) gets only what takes something away (@crypto/
 *  share sharedNarrowed: a place removed or moved leaves, a changed place or date takes the original away), nothing
 *  new, until it checks out again. */
async function syncRows(s: Sodium, u: Unlock, sh: Share, rows: RawShareItem[], metaOf: (id: string) => { meta: ItemMeta; key: Uint8Array; prev?: ItemMeta } | null) {
  for (const r of rows) {
    if (r.added_by !== u.me.user.id) continue;
    const own = metaOf(r.id);
    if (!own) continue;
    try {
      const cur = decryptSharedMeta(s, unb64(s, r.meta_enc), own.key, sh.id, r.id);
      const next = sh.problem
        ? sharedNarrowed(own.meta as unknown as Record<string, unknown>, own.prev ?? own.meta, cur as unknown as Record<string, unknown>, !!r.orig, kindOf({ mime: own.meta.mime ?? "", name: own.meta.name ?? "" }))
        : nextSharedMeta(own.meta, cur, own.prev ?? own.meta, !!r.orig);
      if (!next) continue;
      u.check(own.key);
      await api("PUT", `/api/shares/${sh.id}/items/${r.id}/meta`, {
        meta_enc: b64(s, encryptSharedMeta(s, next.meta, own.key, sh.id, r.id)), base: metaDigest(r.meta_enc), ...(next.lowerOrig ? { orig: 0 } : {}),
      });
    } catch { /* changed meanwhile, or not readable: the next unlock */ }
  }
}

/** One own item's metadata changed here (library.ts writeMeta): its copies in the shares are written again. `prev`:
 *  the metadata before the change. */
export async function ownMetaChanged(id: string, meta: ItemMeta, key: Uint8Array, prev?: ItemMeta): Promise<void> {
  const u = currentUnlock();
  const s = await getSodium();
  const list = await refreshShares();
  // a changed date or place: the photo's motion video (its file still holds the old values) leaves the shares holding
  // it (docs/MOTION.md); the video is the one this photo's metadata names (the library links the two)
  const ref = editedInFile(meta) ? meta.motion?.id : undefined;
  const part = ref ? libraryParts().find((v) => v.id === ref && v.meta?.motion_of === id) : undefined;
  for (const sh of list) {
    if ((!sh.key && !sh.problem) || sh.state === "invited") continue;
    const all = await allRows(sh.id);
    const rows = all.filter((r) => r.id === id);
    if (rows.length) await syncRows(s, u, sh, rows, () => ({ meta, key, prev }));
    if (part && all.some((r) => r.id === part.id && r.added_by === u.me.user.id)) {
      await api("DELETE", `/api/shares/${sh.id}/items/${part.id}`).catch(() => { /* the next change tries again */ });
    }
  }
}

/** At unlock: the shared copies behind their item's metadata version are written again. */
export async function repairSharedMeta(): Promise<void> {
  const { libraryItems } = await import("./libraryStore");
  // with the motion photos' linked videos (left out of the list the screens show: motionParts.ts)
  const mine = new Map([...libraryItems(), ...libraryParts()].filter((i) => i.meta && i.itemKey && !i.stale).map((i) => [i.id, i]));
  if (!mine.size) return;
  const u = currentUnlock();
  const s = await getSodium();
  for (const sh of sharesNow() ?? []) {
    if ((!sh.key && !sh.problem) || sh.state === "invited") continue;
    const rows = await allRows(sh.id).catch(() => [] as RawShareItem[]);
    await syncRows(s, u, sh, rows, (id) => { const it = mine.get(id); return it ? { meta: it.meta!, key: it.itemKey! } : null; });
  }
}

/** Once per unlock (postQuantum.ts), after the signing key is published. */
export async function afterUnlockShares(): Promise<void> {
  await refreshShares();
  await rotatePending();
  await repairSharedMeta().catch(() => {});
  // the partner share follows the library (partnerCatchUp.ts waits for the library's list if it isn't there yet)
  if (sharesNow()?.some((x) => x.state === "owner" && x.kind === "partner")) void import("./partnerCatchUp").then((m) => m.runPartnerCatchUp()).catch(() => {});
}
