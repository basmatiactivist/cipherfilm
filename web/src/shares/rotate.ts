// Shared albums (shares.ts): a new epoch (key rotation, docs/SHARING.md §3.8).
import { api, ApiError } from "../api";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import {
  encryptShareName, hash32, MAX_EPOCH, newShareKey, sealGrant, unwrapShareItemKey, wrapOwnShareKey, wrapShareItemKey,
  type RosterLink, type RosterMember,
} from "../crypto/share";
import { commentKey, wrapPrevCommentKey } from "../crypto/comment";
import { LINK_OWNER_COPY_LEN, wrapLinkKey } from "../crypto/link";
import { expired } from "../crypto/rotationDue";
import { checkIdentityNow } from "../contacts";
import { isItemId } from "../items";
import { nextRoster, signedRoster } from "./members";
import {
  loadShares, need, noteSeq, nowSec, type RawLink, type Share, ShareError, shareKeyOf, sharesNow,
} from "./store";

// ---- a new epoch (§3.8) ----

/** The key a link's holders open K_S with, for a new epoch: from the owner's copy of the link (a password link's holds
 *  f ‖ K_L, so it comes along too; one without a password holds f, which K_L comes from). linkowner.ts's ownerLinkKey. */
const linkKeyForEpoch = (s: Sodium, link: RawLink): Promise<Uint8Array> => import("../share/linkowner").then((m) => m.ownerLinkKey(s, link));

const ROTATE_BATCH = 2000;
export const ADD_BATCH = 500;

/** Every row of the share with its wrap, for the new epoch: the owner's rotation list, which has the photos in the
 *  trash too (the album's list leaves them out, but they need the new key for a restore). */
async function rotationRows(shareId: string): Promise<{ id: string; key_wrap: string }[]> {
  const out: { id: string; key_wrap: string }[] = [];
  let after = "";
  for (let pages = 0; ; pages++) {
    if (pages > 10_000) throw new Error("The server's list doesn't end.");
    const r = await api<{ items: { id: string; key_wrap: string }[]; next: string }>("GET", `/api/shares/${shareId}/rotate/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    out.push(...r.items);
    if (!r.next || r.next <= after) return out;
    after = r.next;
  }
}

/** A link with a password whose owner copy holds f alone (73 bytes, made before the copy held K_L): it can't get the
 *  new key. */
const oldPasswordLink = (s: Sodium, l: RawLink): boolean => {
  if (!l.has_password) return false;
  try { return unb64(s, l.owner_copy).length !== LINK_OWNER_COPY_LEN; } catch { return true; }
};

/** The share changed under a rotation (a roster, the members or the epoch): it starts over from the share loaded again. */
const changedMeanwhile = (e: unknown) => e instanceof ApiError && e.status === 409 && (e.code === "roster_seq" || e.code === "members_changed" || e.code === "epoch_changed");
/** Another of the owner's devices started the new key after this one: it carries on, this one stops. */
const replaced = (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === "rotation_replaced";

/** What a rotation did besides the new key: older password links revoked, rows whose key couldn't be opened taken out. */
export interface Rotated { droppedLinks: number; droppedRows: number; replaced?: boolean }

/**
 * The new epoch, after someone lost access: a new random K_S, every photo's key wrapped under it (photos in the trash
 * too), a new grant for every remaining member (sealed to the key this account pinned for them, which must be the one
 * the owner signed), every link's key under its K_L from the owner's copy (with a password too), the name, the owner's
 * copy and a new roster, all swapped by the server in one transaction. Photos added under the old key meanwhile come
 * back as missing and are wrapped too. Members whose key isn't the one the owner signed stop it: remove them first.
 * A link with a password whose owner copy holds f alone (an older one, no K_L) is revoked first: droppedLinks counts them.
 * A row whose key doesn't open under the old K_S (a member's bad wrap) is taken out of the share, so it can't hold up
 * the new key: droppedRows counts them. Another of the owner's devices starting the new key meanwhile replaces this
 * rotation: the list is loaded again and this one stops (replaced), without an error.
 * The one rotation driver: removals (here), revoked album links (linkowner.ts) and pending ones at unlock use it.
 */
export async function rotate(share: Share, onProgress?: (done: number, total: number) => void): Promise<Rotated> {
  const done: Rotated = { droppedLinks: 0, droppedRows: 0 };
  let sh = share;
  for (let tries = 0; ; tries++) {
    try {
      await rotateOnce(sh, done, onProgress);
      break;
    } catch (e) {
      if (replaced(e)) { done.replaced = true; break; }
      if (!changedMeanwhile(e) || tries >= 2) throw e;
      const again = (await loadShares()).find((x) => x.id === share.id);
      if (!again || again.problem || again.state !== "owner") throw e;
      if (!again.keyDue) break; // another of the owner's devices made it meanwhile (the epoch went up)
      sh = again;
    }
  }
  await loadShares();
  if (done.droppedRows) console.warn(`Cipherfilm: ${done.droppedRows} photo(s) whose key couldn't be opened were taken out of a shared album at its new key.`);
  return done;
}

/** The new key for a share by its id, if one is due as this device decides (keyDue: a revoked album link, linkowner.ts). */
export async function rotateShareById(id: string, onProgress?: (done: number, total: number) => void): Promise<Rotated> {
  const sh = (await loadShares()).find((x) => x.id === id);
  if (!sh) throw new ShareError("This album isn't shared any more.");
  if (sh.problem || sh.state !== "owner") throw new ShareError("Only the album's owner can make its new key.");
  if (!sh.keyDue) return { droppedLinks: 0, droppedRows: 0 };
  return rotate(sh, onProgress);
}

async function rotateOnce(share: Share, done: Rotated, onProgress?: (done: number, total: number) => void): Promise<void> {
  const { master } = need();
  const s = await getSodium();
  if (share.state !== "owner" || !share.roster) throw new ShareError("Only the album's owner can make its new key.");
  // links with a password in the first owner-copy form go first, each with its own roster; so do links whose signed
  // expiry has passed that the server still lists (their holders lost access: they never get the new key)
  const signedExpired = (l: RawLink) => { const e = share.roster!.links.find((x) => x.linkId === l.id); return !!e && expired(e.expiresAt, nowSec()); };
  for (const l of share.links.filter((x) => oldPasswordLink(s, x) || signedExpired(x))) {
    const r = nextRoster(share);
    const olderForm = oldPasswordLink(s, l) && !signedExpired(l);
    await api("DELETE", `/api/shares/${share.id}/links/${l.id}`, signedRoster(s, { ...r, links: r.links.filter((x) => x.linkId !== l.id) }));
    noteSeq(s, share.id, r.seq);
    if (olderForm) done.droppedLinks++;
    const again = (await loadShares()).find((x) => x.id === share.id);
    if (!again || again.problem || again.state !== "owner") throw new ShareError("This album isn't shared any more.");
    share = again;
  }
  shareKeyOf(share);
  const next = share.epoch + 1;
  if (next > MAX_EPOCH) throw new ShareError("This album can't get a new key any more.");
  // every member the server lists now gets a grant, sealed to the key the owner signed for them before
  const grantees = share.raw.members.map((m) => {
    const c = checkIdentityNow(s, m);
    const rm = share.roster!.members.find((x) => x.userId === m.user_id);
    if (!rm) throw new ShareError("The server lists someone in this album you didn't add. Nothing was changed.");
    if (!c || c.state === "changed" || !s.memcmp(rm.fp, c.id.fp)) {
      throw new ShareError(`${c?.id.email ?? m.email}'s sharing key isn't the one you shared with. Remove them from the album, then invite them again.`);
    }
    return { id: c.id, rm };
  });
  // every link the server lists must be one the owner signed, as signed (expiry, password)
  const signedLinks = share.links.map((l) => {
    const entry = share.roster!.links.find((x) => x.linkId === l.id);
    if (!entry || entry.hasPassword !== l.has_password || entry.expiresAt !== l.expires_at) throw new ShareError("The links of this album aren't the ones you made. Nothing was changed.");
    // an expired link never gets the new key (revoked above; one that expired just now: next time)
    if (expired(entry.expiresAt, nowSec())) throw new ShareError("A link of this album expired just now. Try again.");
    return { l, entry };
  });
  // the links' keys first: one that can't be opened stops the rotation before anything is sent
  const linkKeys = new Map<string, Uint8Array>();
  // a copy: a list load meanwhile (live updates) wipes the stored key, and this one is needed until the commit
  const old = shareKeyOf(share).slice();
  const k2 = newShareKey(s);
  try {
    for (const { l } of signedLinks) {
      try { linkKeys.set(l.id, await linkKeyForEpoch(s, l)); } catch (e) {
        throw e instanceof Error && e.message ? e : new ShareError("A link of this album couldn't be opened with your key. Revoke it, then try again.");
      }
    }
    const started = await api<{ rotation?: string }>("POST", `/api/shares/${share.id}/rotate`, { epoch: next });
    const rotation = started?.rotation;
    if (!rotation || !isItemId(rotation)) throw new ShareError("The server didn't start the album's new key. Try again in a moment.");
    // a row whose key doesn't open under the old K_S (the server only checks a wrap's length, so a member with "add"
    // can send a bad one) would stop every new key: it is taken out of the share (the owner may take out any row)
    const rewrap = async (rows: { id: string; key_wrap: string }[]) => {
      const out: { id: string; key_wrap: string }[] = [];
      for (const x of rows) {
        let ik: Uint8Array;
        try { ik = unwrapShareItemKey(s, unb64(s, x.key_wrap), old, share.id, share.epoch, x.id); } catch {
          if (!isItemId(x.id)) throw new ShareError("The server's list of this album's photos isn't valid. Nothing was changed.");
          await api("DELETE", `/api/shares/${share.id}/items/${x.id}`).catch((e) => { if (!(e instanceof ApiError && e.status === 404)) throw e; });
          done.droppedRows++;
          continue;
        }
        try { out.push({ id: x.id, key_wrap: b64(s, wrapShareItemKey(s, ik, k2, share.id, next, x.id)) }); } finally { s.memzero(ik); }
      }
      return out;
    };
    const send = async (rows: { id: string; key_wrap: string }[], sent: number, total: number) => {
      for (let i = 0; i < rows.length; i += ROTATE_BATCH) {
        const items = await rewrap(rows.slice(i, i + ROTATE_BATCH));
        if (items.length) await api("PUT", `/api/shares/${share.id}/rotate/items`, { epoch: next, rotation, items });
        onProgress?.(Math.min(total, sent + i + ROTATE_BATCH), total);
      }
    };
    const rows = await rotationRows(share.id);
    onProgress?.(0, rows.length);
    await send(rows, 0, rows.length);
    const nameEnc = encryptShareName(s, share.name, k2, share.id, next);
    const grants: Record<string, string> = {};
    const members: RosterMember[] = grantees.map(({ id, rm }) => {
      const g = sealGrant(s, k2, id.kemPubkey, share.id, id.userId, next);
      grants[id.userId] = b64(s, g);
      return { ...rm, grantHash: hash32(s, g) };
    });
    const links: Record<string, string> = {};
    const rlinks: RosterLink[] = signedLinks.map(({ l, entry }) => {
      const w = wrapLinkKey(s, k2, linkKeys.get(l.id)!, l.id, next);
      links[l.id] = b64(s, w);
      return { ...entry, keyHash: hash32(s, w) };
    });
    const roster = nextRoster(share, { epoch: next, nameEnc, members, links: rlinks }, s);
    // the comments written so far stay readable: the old epoch's comment key goes along under the new one (§18)
    const oldCk = commentKey(s, old, share.epoch), newCk = commentKey(s, k2, next);
    let prevWrap: string;
    try { prevWrap = b64(s, wrapPrevCommentKey(s, oldCk, newCk, share.id, share.epoch)); } finally { s.memzero(oldCk); s.memzero(newCk); }
    const body = {
      epoch: next, rotation, name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, k2, master, share.id, next)), grants, links,
      prev_wrap: prevWrap, ...signedRoster(s, roster),
    };
    let total = rows.length;
    for (let tries = 0; ; tries++) {
      try {
        await api("POST", `/api/shares/${share.id}/rotate/commit`, body);
        noteSeq(s, share.id, roster.seq);
        return;
      } catch (e) {
        // photos added under the old key while this ran: wrapped too, then the commit again
        const missing = e instanceof ApiError && e.status === 409 && Array.isArray(e.body?.missing) ? (e.body.missing as string[]) : null;
        if (!missing?.length || tries >= 5) throw e;
        const want = new Set(missing);
        const late = (await rotationRows(share.id)).filter((x) => want.has(x.id));
        if (!late.length) throw new ShareError("Some photos of this album couldn't get the new key. Try again in a moment.");
        await send(late, total, total + late.length);
        total += late.length;
      }
    }
  } finally {
    s.memzero(k2);
    s.memzero(old);
    for (const k of linkKeys.values()) s.memzero(k);
  }
}

/** The new epochs this account's shares wait for (a member left or was removed while this device was away, or an
 *  earlier one was interrupted), run one after another. Returns the albums it couldn't finish, with why. */
export async function runRotations(onProgress?: (share: Share, done: number, total: number) => void): Promise<{ share: Share; error: string }[]> {
  const failed: { share: Share; error: string }[] = [];
  for (const sh of (sharesNow() ?? []).filter((x) => x.state === "owner" && !x.problem && x.keyDue)) {
    try { await rotate(sh, (d, t) => onProgress?.(sh, d, t)); } catch (e) { failed.push({ share: sh, error: e instanceof Error ? e.message : "Couldn't make the album's new key." }); }
  }
  return failed;
}
