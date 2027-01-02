// Share links, the owner's side (docs/SHARING.md sections 4.1 to 4.3): make a link for an album or for a few photos
// picked in the library, with an optional expiry and password; copy it again later; list and revoke. Only the owner
// makes links (section 16, decision 2). Every change goes with a new roster the owner's device signs; the server checks
// it says exactly what the change does. Revoking an album link makes a new key due (section 3.8), made at once by the
// one rotation driver, shares.ts's rotate (which takes each link's K_L from ownerLinkKey here).
//
// It reads GET /api/shares itself and checks each roster as this owner's own (ownRoster); the shares store
// (shares.ts) makes an album's share (createShare, addPlanned) and is loaded again after a change, so the album shows
// as shared and photos added to it later go into the share. The signing key comes from sigkey.ts.
import { randomHex } from "../shared/ids";
import { api } from "../api";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { fingerprint, sign, SIGN_LABEL, type SigningKeys } from "../crypto/sign";
import { signingReady } from "../sigkey";
import { addPlanned, createShare as createShareFor, loadShares as reloadShareStore, markKeyDue, noteSeq, planAdd, rotateShareById, seenSeq, seqAbove, sharesNow, type Share } from "../shares";
import {
  checkRoster, decryptShareName, encodeRoster, encryptShareName, encryptSharedMeta, hash32, newShareKey, openOwnShareKey, origFor,
  sharedMetaOf, wrapOwnShareKey, wrapShareItemKey, type Roster, type RosterLink, type ShareKind,
} from "../crypto/share";
import {
  linkAccess, linkKey, linkLookup, linkUrl, newLinkKdf, newLinkSecret, openLinkOwnerCopy, openLinkOwnerKeys, wrapLinkKey, wrapLinkOwnerCopy,
} from "../crypto/link";
import { mem, type Me } from "../state";
import type { Item } from "../items";
import { ensureContacts } from "../contacts";
import type { RawShare } from "../shared/shareTypes";

/** Choices when making a link. */
export interface LinkOptions {
  /** days until the link stops working; 0: never */
  days: 0 | 1 | 7 | 30;
  password?: string;
  /** places of photos go along (only for photos this link adds to the share) */
  includePlaces?: boolean;
}
export const EXPIRY_CHOICES: { days: LinkOptions["days"]; label: string }[] = [
  { days: 1, label: "1 day" }, { days: 7, label: "7 days" }, { days: 30, label: "30 days" }, { days: 0, label: "Until you revoke it" },
];
export const MIN_LINK_PASSWORD = 6;

/** A link as the owner's devices show it. */
export interface MyLink {
  shareId: string;
  shareKind: ShareKind;
  /** the share's own name (an album's or a selection's), decrypted here */
  name: string;
  id: string;
  expiresAt: number;
  hasPassword: boolean;
  createdAt: number;
  lastUsedAt: number;
  opens: number;
  wrongRecent: number;
  count: number;
}

export const newId = (): string => randomHex(16);

function need(): { master: Uint8Array; me: Me } {
  if (!mem.masterKey || !mem.me) throw new Error("Unlock your library first.");
  return { master: mem.masterKey, me: mem.me };
}

const SHARE_ADD_BATCH = 500; // the server's limit per PUT /api/shares/{id}/items

// ---- the signing key ----

/** The account's signing keys for a roster, as sigkey.ts holds them for this unlock (published there when the server
 *  has none; a different one on the server stops it). The one publisher of the key: sigkey.ts. */
const signingKeysReady = (s: Sodium): Promise<SigningKeys> => signingReady(s);

// ---- rosters ----

/** The share's roster, checked as this owner's own: signed with this device's key, for this share, owner, kind and
 *  epoch, with the name the server holds, and no older than the newest this browser saw (shares.ts keeps the seq per
 *  share): a server can't get the owner to sign anything it made up, nor to build on a roster it rolled back. */
function ownRoster(s: Sodium, keys: SigningKeys, sh: RawShare, ownerId: string): Roster {
  const view = checkRoster(s, {
    roster: unb64(s, sh.roster), sig: unb64(s, sh.roster_sig), shareId: sh.id, ownerId, kind: sh.kind, epoch: sh.epoch,
    nameEnc: unb64(s, sh.name_enc), ownerSigPubkey: keys.pk, seenSeq: seenSeq(s, sh.id), self: { userId: ownerId, fp: fingerprint(s, keys.pk) }, memberFps: new Map(),
  });
  if (view.roster.seq !== sh.seq) throw new Error("The shared album changed meanwhile. Try again.");
  noteSeq(s, sh.id, view.roster.seq);
  return view.roster;
}

export function signRoster(s: Sodium, keys: SigningKeys, r: Roster): { roster: string; roster_sig: string } {
  const p = encodeRoster(r);
  return { roster: b64(s, p), roster_sig: b64(s, sign(s, keys, SIGN_LABEL.roster, p)) };
}

/** The roster after a change: seq one above the roster's and every mark kept for the share (shares.ts seqAbove), the
 *  rest as given. */
export const nextRoster = (r: Roster, change: Partial<Roster>): Roster => ({ ...r, ...change, seq: seqAbove(r.shareId, r.seq) });

// ---- reading ----

export const loadShares = async (): Promise<RawShare[]> => (await api<{ shares: RawShare[] }>("GET", "/api/shares")).shares ?? [];

/** Every link of the account's own shares, with the share's name (decrypted with its key). */
export async function loadMyLinks(): Promise<MyLink[]> {
  const { master } = need();
  const s = await getSodium();
  const out: MyLink[] = [];
  for (const sh of await loadShares()) {
    if (sh.state !== "owner" || !sh.links?.length) continue;
    let name = sh.kind === "album" ? "Shared album" : "Shared photos";
    try {
      const k = openOwnShareKey(s, unb64(s, sh.key), master, sh.id, sh.epoch);
      name = decryptShareName(s, unb64(s, sh.name_enc), k, sh.id, sh.epoch);
      s.memzero(k);
    } catch { /* shown under the plain name */ }
    for (const l of sh.links) {
      out.push({
        shareId: sh.id, shareKind: sh.kind, name, id: l.id, expiresAt: l.expires_at, hasPassword: l.has_password, createdAt: l.created_at,
        lastUsedAt: l.last_used_at, opens: l.opens, wrongRecent: l.wrong_recent, count: sh.item_count,
      });
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
}

/** The link's address again, from the owner's copy of its secret (only the owner's master key opens it). */
export async function linkAddress(shareId: string, linkId: string): Promise<string> {
  const { master } = need();
  const s = await getSodium();
  const sh = (await loadShares()).find((x) => x.id === shareId && x.state === "owner");
  const l = sh?.links?.find((x) => x.id === linkId);
  if (!l) throw new Error("This link is gone. It may have expired or been revoked.");
  const f = openLinkOwnerCopy(s, unb64(s, l.owner_copy), master, linkId);
  try {
    return linkUrl(s, location.origin, f);
  } finally {
    s.memzero(f);
  }
}

/**
 * The key a link's holders open K_S with, from the owner's copy (a password link's: f || K_L; without a password: f
 * alone, made into K_L). shares.ts's rotation takes each link's key from here (linkKeyForEpoch). An older password
 * link whose copy holds f alone throws: the rotation revokes it first.
 */
export async function ownerLinkKey(s: Sodium, link: { id: string; has_password: boolean; owner_copy: string }): Promise<Uint8Array> {
  const { master } = need();
  let ks: { f: Uint8Array; linkKey: Uint8Array };
  try {
    ks = openLinkOwnerKeys(s, unb64(s, link.owner_copy), master, link.id, link.has_password);
  } catch {
    throw new Error(link.has_password
      ? "This album has a link with a password made by an older version, which can't get the new key. Revoke the link and make a new one."
      : "A link of this album couldn't be opened with your key. Revoke it, then try again.");
  }
  s.memzero(ks.f);
  return ks.linkKey;
}

// ---- making ----

/** What a photo adds to a share: its key under the share key, the shared copy of its metadata, whether the original
 *  goes along (section 3.6: not for an image with a place unless places are included; a video with a place then only
 *  as its still; never for a photo whose newer metadata this browser can't see). */
export function shareRowFor(s: Sodium, it: Item, shareKey: Uint8Array, shareId: string, epoch: number, includePlaces: boolean) {
  if (!it.itemKey || !it.meta || it.broken) throw new Error("bad item");
  const meta = it.meta as unknown as Record<string, unknown>;
  const o = origFor(meta, includePlaces, it.kind);
  return {
    id: it.id,
    key_wrap: b64(s, wrapShareItemKey(s, it.itemKey, shareKey, shareId, epoch, it.id)),
    meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, includePlaces), it.itemKey, shareId, it.id)),
    orig: o === 1 && !it.stale ? 1 : 0,
  };
}

/** Which photos of a list can go into a share: finished ones this browser could open, never from the locked folder. */
export const shareable = (items: Item[]): Item[] => items.filter((i) => !i.broken && i.itemKey && i.meta && !i.trashed_at && !i.meta.locked);

async function addRows(s: Sodium, items: Item[], shareKey: Uint8Array, shareId: string, epoch: number, includePlaces: boolean) {
  for (let i = 0; i < items.length; i += SHARE_ADD_BATCH) {
    const part = items.slice(i, i + SHARE_ADD_BATCH).map((it) => shareRowFor(s, it, shareKey, shareId, epoch, includePlaces));
    await api("PUT", `/api/shares/${shareId}/items`, { epoch, items: part });
  }
}

/** A new share (epoch 1, seq 1, nobody in it): the album's own when shared for a link, or a selection. */
async function createShare(s: Sodium, keys: SigningKeys, master: Uint8Array, ownerId: string, id: string, kind: ShareKind, name: string, shareKey: Uint8Array) {
  await ensureContacts(); // an owner has a contacts document from now on (contacts.ts loadContacts)
  const nameEnc = encryptShareName(s, name, shareKey, id, 1);
  const r: Roster = { shareId: id, ownerId, kind, seq: seqAbove(id, 0), epoch: 1, nameHash: hash32(s, nameEnc), members: [], links: [] };
  await api("POST", "/api/shares", {
    id, kind, name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, shareKey, master, id, 1)), ...signRoster(s, keys, r),
  });
  return r;
}

const expiryOf = (days: LinkOptions["days"], now = Date.now()): number => (days ? Math.floor(now / 1000) + days * 86400 : 0);

/** Makes one link to a share whose key and checked roster are at hand; returns its address. */
async function addLink(s: Sodium, keys: SigningKeys, master: Uint8Array, shareId: string, epoch: number, shareKey: Uint8Array, prev: Roster, o: LinkOptions): Promise<{ url: string; id: string }> {
  const f = newLinkSecret(s);
  const id = newId();
  const kdf = o.password ? newLinkKdf(s) : null;
  const kl = await linkKey(s, f, o.password || undefined, kdf);
  try {
    const wrapped = wrapLinkKey(s, shareKey, kl, id, epoch);
    const expiresAt = expiryOf(o.days);
    const link: RosterLink = { linkId: id, keyHash: hash32(s, wrapped), expiresAt, hasPassword: !!kdf };
    const next = nextRoster(prev, { links: [...prev.links, link] });
    await api("POST", `/api/shares/${shareId}/links`, {
      id, lookup: b64(s, linkLookup(s, f)), access: b64(s, linkAccess(s, kl)), kdf, wrapped_key: b64(s, wrapped),
      owner_copy: b64(s, wrapLinkOwnerCopy(s, f, master, id, undefined, kdf ? kl : undefined)), expires_at: expiresAt, ...signRoster(s, keys, next),
    });
    noteSeq(s, shareId, next.seq); // the server took it: an older roster is a rollback from now on
    return { url: linkUrl(s, location.origin, f), id };
  } finally {
    s.memzero(kl);
    s.memzero(f);
  }
}

/** A link for a few photos picked in the library: a share of kind "selection" with only those photos (own ones). */
export async function createSelectionLink(items: Item[], name: string, o: LinkOptions): Promise<{ url: string; shareId: string; linkId: string }> {
  const { master, me } = need();
  const s = await getSodium();
  const picked = shareable(items);
  if (!picked.length) throw new Error("None of these photos can be shared.");
  const keys = await signingKeysReady(s);
  const shareKey = newShareKey(s);
  const id = newId();
  let made = false;
  try {
    const r = await createShare(s, keys, master, me.user.id, id, "selection", name.trim() || "Shared photos", shareKey);
    made = true;
    await addRows(s, picked, shareKey, id, 1, !!o.includePlaces);
    const l = await addLink(s, keys, master, id, 1, shareKey, r, o);
    return { url: l.url, shareId: id, linkId: l.id };
  } catch (e) {
    // a selection without its link is of no use: it goes again (best effort)
    if (made) await api("DELETE", `/api/shares/${id}`).catch(() => {});
    throw e;
  } finally {
    s.memzero(shareKey);
    storeChanged();
  }
}

/** The shares store (shares.ts) loads again after a change here, when it is in use: the album then shows as shared. */
const storeChanged = () => { if (sharesNow()) void reloadShareStore().catch(() => {}); };

/**
 * A link for an album. The album's share is used when it is shared already (its key from the owner's copy, a new
 * album key first if one is due); otherwise the album becomes a share with nobody in it (section 4.1), made and filled
 * as "Share…" does (shares.ts createShare and addPlanned: places as chosen, a video with a place without places only as
 * its still). From then on it is a shared album: photos added to it later go into the share too. `items`: the album's
 * photos as the library holds them.
 */
export async function createAlbumLink(album: { id: string; name: string }, items: Item[], o: LinkOptions, onProgress?: (text: string) => void): Promise<{ url: string; linkId: string }> {
  const { master, me } = need();
  const s = await getSodium();
  const keys = await signingKeysReady(s);
  const owned = async () => (await loadShares()).find((x) => x.id === album.id && x.state === "owner");
  let sh = await owned();
  // a new key due, as this device decides it (shares.ts keyDue; the server's flag is only a hint): made first, so the
  // new link never gets the key someone who lost access still holds
  if (sh && (await reloadShareStore()).find((x) => x.id === album.id)?.keyDue) {
    onProgress?.("Securing the album…");
    await rotateShareById(album.id);
    sh = await owned();
  }
  if (!sh) {
    const made = await createShareFor(album);
    const places = !!o.includePlaces;
    const plan = planAdd(items, places, "preview");
    if (plan.add.length) {
      onProgress?.("Adding the photos…");
      await addPlanned(made, plan, places);
    }
    sh = await owned();
    if (!sh) throw new Error("The album was shared but couldn't be opened again. Try again.");
  }
  const shareKey = openOwnShareKey(s, unb64(s, sh.key), master, sh.id, sh.epoch);
  try {
    const l = await addLink(s, keys, master, sh.id, sh.epoch, shareKey, ownRoster(s, keys, sh, me.user.id), o);
    return { url: l.url, linkId: l.id };
  } finally {
    s.memzero(shareKey);
    storeChanged();
  }
}

// ---- revoking ----

/**
 * Revokes a link: the server deletes it and ends its sessions at once. A selection's last link takes the selection
 * with it. An album link's holders had the album key, so the album then gets a new one right away (shares.ts rotate,
 * the one rotation driver), noted as due on this device before the revoke goes (markKeyDue): before the share is
 * loaded again, from the share as it checked out here (the store's checked load, run first if it has none; never
 * the kind or epoch of the raw list), whether the server says so or not, and also when it no
 * longer lists the link the owner signed (it may still serve it). A share the server leaves out of the list is
 * reported revoked only when it checked out as a selection (whose last link takes it along); otherwise: the revoke fails, the new key stays due and is made once the album is listed again. rotated
 * false: the new key couldn't be made now (it is tried again at the next unlock); droppedLinks: older links with a
 * password whose owner copy holds f alone (no K_L), which had to go; droppedRows: photos whose key couldn't be
 * opened, taken out at the new key.
 */
export async function revokeLink(
  shareId: string, linkId: string, onProgress?: (text: string) => void,
): Promise<{ rotated: boolean; droppedLinks: number; droppedRows: number; replaced?: boolean; error?: string }> {
  const { me } = need();
  const s = await getSodium();
  // the kind and epoch only from a share that checked out here (the store's checked load, run now if it has none)
  const clean = (l: readonly Share[] | null) => l?.find((x) => x.id === shareId && x.state === "owner" && !x.problem);
  let checked = clean(sharesNow());
  if (!checked) checked = clean(await reloadShareStore().catch(() => null));
  if (checked?.kind === "album") markKeyDue(s, shareId, checked.epoch);
  const sh = (await loadShares()).find((x) => x.id === shareId && x.state === "owner");
  if (!sh) {
    // a selection's last link took it, when a checked share says it was one; anything else the server left out
    if (checked?.kind === "selection") return { rotated: true, droppedLinks: 0, droppedRows: 0 };
    throw new Error("The server didn't list this share, so the link couldn't be revoked. Try again; an album gets a new key as soon as it is listed.");
  }
  const keys = await signingKeysReady(s);
  const prev = ownRoster(s, keys, sh, me.user.id);
  const listed = !!sh.links?.some((l) => l.id === linkId);
  const signed = prev.links.some((l) => l.linkId === linkId);
  if (sh.kind === "album" && (listed || signed)) markKeyDue(s, shareId, sh.epoch);
  if (listed) {
    const next = nextRoster(prev, { links: prev.links.filter((l) => l.linkId !== linkId) });
    await api("DELETE", `/api/shares/${shareId}/links/${linkId}`, signRoster(s, keys, next));
    noteSeq(s, shareId, next.seq);
  }
  // not listed but signed: the server dropped it (or another device revoked it); the new key's roster leaves it out
  if (sh.kind !== "album") { storeChanged(); return { rotated: true, droppedLinks: 0, droppedRows: 0 }; }
  onProgress?.("Securing the album…");
  try {
    return { rotated: true, ...(await rotateShareById(shareId)) };
  } catch (e) {
    storeChanged();
    return { rotated: false, droppedLinks: 0, droppedRows: 0, error: e instanceof Error ? e.message : undefined };
  }
}
