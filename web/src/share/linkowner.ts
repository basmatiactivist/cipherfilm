// Share links, the owner's side (docs/SHARING.md sections 4.1 to 4.3): make a link for an album or for a few photos
// picked in the library, with an optional expiry and password; copy it again later; list and revoke. Only the owner
// makes links (section 16, decision 2). Every change goes with a new roster the owner's device signs; the server checks
// it says exactly what the change does. Revoking an album link makes a new key due (section 3.8): rotate.ts.
//
// Self-contained on purpose: the shared-album work (WP3/WP4) brings its own share store; this module reads
// GET /api/shares itself and needs nothing of it.
import { api } from "../api";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { kemKeyPair } from "../crypto/sealed";
import { fingerprint, identityPayload, sign, signingKeys, SIGN_LABEL, wipeSigningKeys, type SigningKeys } from "../crypto/sign";
import {
  checkRoster, decryptShareName, encodeRoster, encryptShareName, encryptSharedMeta, hash32, newShareKey, openOwnShareKey, origFor,
  sharedMetaOf, wrapOwnShareKey, wrapShareItemKey, type Roster, type RosterLink, type ShareKind,
} from "../crypto/share";
import {
  linkAccess, linkKey, linkLookup, linkUrl, newLinkKdf, newLinkSecret, openLinkOwnerCopy, openLinkOwnerKeys, wrapLinkKey, wrapLinkOwnerCopy,
} from "../crypto/link";
import { mem, type Me } from "../state";
import type { Item } from "../items";

// ---- what the server says (GET /api/shares, section 6.2) ----

export interface ShareLinkOut {
  id: string; expires_at: number; has_password: boolean; created_at: number; last_used_at: number; opens: number; wrong_recent: number; owner_copy: string;
}
export interface ShareMemberOut {
  user_id: string; email: string; state: "invited" | "joined"; role: "view" | "add"; sig_pubkey: string; identity_sig: string; pubkey: string; kem_pubkey: string;
}
export interface ShareOut {
  id: string; kind: ShareKind; state: "owner" | "invited" | "joined"; epoch: number; next_epoch: number | null; needs_rotation?: boolean;
  seq: number; name_enc: string; key: string; roster: string; roster_sig: string; members: ShareMemberOut[]; links?: ShareLinkOut[];
  item_count: number; created_at: number; frozen?: boolean;
  owner: { user_id: string };
}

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

export const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

function need(): { master: Uint8Array; me: Me } {
  if (!mem.masterKey || !mem.me) throw new Error("Unlock your library first.");
  return { master: mem.masterKey, me: mem.me };
}

const SHARE_ADD_BATCH = 500; // the server's limit per PUT /api/shares/{id}/items

// ---- the signing key ----

type MeWithSig = Me & { sig_pubkey?: string; identity_sig?: string };

/**
 * The account's signing keys (from the master key), published with the identity statement when the server has none
 * (section 2.3). A different one on the server is never replaced here: that needs the password (the shared-album work
 * shows the warning and the way back); making a link then stops with the reason.
 */
export async function signingKeysReady(s: Sodium, master: Uint8Array, me: MeWithSig): Promise<SigningKeys> {
  const keys = signingKeys(s, master);
  const pk = b64(s, keys.pk);
  if (me.sig_pubkey === pk) return keys;
  if (me.sig_pubkey) {
    wipeSigningKeys(s, keys);
    throw new Error("Your sharing key on the server isn't the one your devices make. Links can't be made until it is put right.");
  }
  try {
    const kem = kemKeyPair(s, master);
    s.memzero(kem.sk);
    if (me.kem_pubkey !== b64(s, kem.pk)) await api("PUT", "/api/me/kem-pubkey", { kem_pubkey: b64(s, kem.pk) });
    const sig = sign(s, keys, SIGN_LABEL.identity, identityPayload(me.user.id, me.user.email, keys.pk, unb64(s, me.pubkey), kem.pk));
    await api("PUT", "/api/me/sig-pubkey", { sig_pubkey: pk, identity_sig: b64(s, sig) });
    if (mem.me === me) { (me as MeWithSig).sig_pubkey = pk; me.kem_pubkey = b64(s, kem.pk); }
    return keys;
  } catch (e) {
    wipeSigningKeys(s, keys);
    throw e;
  }
}

// ---- rosters ----

/** The share's roster, checked as this owner's own: signed with this device's key, for this share, owner, kind and
 *  epoch, with the name the server holds. A server can't get the owner to sign anything it made up. */
export function ownRoster(s: Sodium, keys: SigningKeys, sh: ShareOut, ownerId: string): Roster {
  const view = checkRoster(s, {
    roster: unb64(s, sh.roster), sig: unb64(s, sh.roster_sig), shareId: sh.id, ownerId, kind: sh.kind, epoch: sh.epoch,
    nameEnc: unb64(s, sh.name_enc), ownerSigPubkey: keys.pk, seenSeq: 0, self: { userId: ownerId, fp: fingerprint(s, keys.pk) }, memberFps: new Map(),
  });
  if (view.roster.seq !== sh.seq) throw new Error("The shared album changed meanwhile. Try again.");
  return view.roster;
}

export function signRoster(s: Sodium, keys: SigningKeys, r: Roster): { roster: string; roster_sig: string } {
  const p = encodeRoster(r);
  return { roster: b64(s, p), roster_sig: b64(s, sign(s, keys, SIGN_LABEL.roster, p)) };
}

/** The roster after a change: seq one higher, the rest as given. */
export const nextRoster = (r: Roster, change: Partial<Roster>): Roster => ({ ...r, ...change, seq: r.seq + 1 });

// ---- reading ----

export const loadShares = async (): Promise<ShareOut[]> => (await api<{ shares: ShareOut[] }>("GET", "/api/shares")).shares ?? [];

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
 * The key a link's holders open K_S with, from the owner's copy (f || K_L; the first form: f alone, made into K_L for a
 * link without a password). The shape of shares.ts's setLinkKeyForEpoch (WP3): setLinkKeyForEpoch(ownerLinkKey). A
 * link with a password in the first form throws: it has to be revoked and made again.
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
  const o = origFor(meta as { gps?: unknown }, includePlaces, it.kind);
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
  const nameEnc = encryptShareName(s, name, shareKey, id, 1);
  const r: Roster = { shareId: id, ownerId, kind, seq: 1, epoch: 1, nameHash: hash32(s, nameEnc), members: [], links: [] };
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
    await api("POST", `/api/shares/${shareId}/links`, {
      id, lookup: b64(s, linkLookup(s, f)), access: b64(s, linkAccess(s, kl)), kdf, wrapped_key: b64(s, wrapped),
      owner_copy: b64(s, wrapLinkOwnerCopy(s, f, master, id, undefined, kdf ? kl : undefined)), expires_at: expiresAt, ...signRoster(s, keys, nextRoster(prev, { links: [...prev.links, link] })),
    });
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
  const keys = await signingKeysReady(s, master, me);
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
    wipeSigningKeys(s, keys);
  }
}

/**
 * A link for an album. The album's share is used when it is shared already (its key from the owner's copy, a new
 * album key first if one is due); otherwise the album becomes a share with nobody in it (section 4.1) and its own
 * photos go in. `items`: the album's photos as the library holds them.
 */
export async function createAlbumLink(album: { id: string; name: string }, items: Item[], o: LinkOptions, onProgress?: (text: string) => void): Promise<{ url: string; linkId: string }> {
  const { master, me } = need();
  const s = await getSodium();
  const keys = await signingKeysReady(s, master, me);
  try {
    let sh = (await loadShares()).find((x) => x.id === album.id && x.state === "owner");
    if (sh && (sh.needs_rotation || sh.next_epoch)) {
      onProgress?.("Securing the album…");
      const { rotateShare } = await import("./rotate");
      await rotateShare(album.id);
      sh = (await loadShares()).find((x) => x.id === album.id && x.state === "owner");
    }
    if (!sh) {
      const shareKey = newShareKey(s);
      try {
        const r = await createShare(s, keys, master, me.user.id, album.id, "album", album.name, shareKey);
        onProgress?.("Adding the photos…");
        await addRows(s, shareable(items), shareKey, album.id, 1, !!o.includePlaces);
        const l = await addLink(s, keys, master, album.id, 1, shareKey, r, o);
        return { url: l.url, linkId: l.id };
      } finally {
        s.memzero(shareKey);
      }
    }
    const shareKey = openOwnShareKey(s, unb64(s, sh.key), master, sh.id, sh.epoch);
    try {
      const l = await addLink(s, keys, master, sh.id, sh.epoch, shareKey, ownRoster(s, keys, sh, me.user.id), o);
      return { url: l.url, linkId: l.id };
    } finally {
      s.memzero(shareKey);
    }
  } finally {
    wipeSigningKeys(s, keys);
  }
}

// ---- revoking ----

/**
 * Revokes a link: the server deletes it and ends its sessions at once. A selection's last link takes the selection
 * with it. An album link's holders had the album key, so the album then gets a new one (rotate.ts), right away.
 * rotated false: the new key couldn't be made now (it is tried again with the next link change); droppedLinks: links
 * with a password whose owner copy is of the first form (no K_L), which had to go with the new key.
 */
export async function revokeLink(shareId: string, linkId: string, onProgress?: (text: string) => void): Promise<{ rotated: boolean; droppedLinks: number }> {
  const { master, me } = need();
  const s = await getSodium();
  const sh = (await loadShares()).find((x) => x.id === shareId && x.state === "owner");
  if (!sh?.links?.some((l) => l.id === linkId)) return { rotated: true, droppedLinks: 0 }; // gone already
  const keys = await signingKeysReady(s, master, me);
  try {
    const prev = ownRoster(s, keys, sh, me.user.id);
    const body = signRoster(s, keys, nextRoster(prev, { links: prev.links.filter((l) => l.linkId !== linkId) }));
    await api("DELETE", `/api/shares/${shareId}/links/${linkId}`, body);
  } finally {
    wipeSigningKeys(s, keys);
  }
  if (sh.kind !== "album") return { rotated: true, droppedLinks: 0 };
  onProgress?.("Securing the album…");
  try {
    const { rotateShare } = await import("./rotate");
    return { rotated: true, ...(await rotateShare(shareId)) };
  } catch {
    return { rotated: false, droppedLinks: 0 };
  }
}
