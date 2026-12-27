// Share links (docs/SHARING.md section 4), made only by the owner: of a shared album (all of it, photos added later
// too), or of a selection of own photos (a share of kind "selection" no one else sees in their albums). The link
// secret f lives only in the link's fragment and in the owner's copy under the master key; the server gets the lookup
// and access digests, the password's salt, the wrapped key. The link is handed to Android's share sheet; it is never
// logged, put in a notification, or sent anywhere else by the app.
import { Share as RNShare } from "react-native";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import {
  linkAccess, linkKey, linkLookup, linkUrl, newLinkKdf, newLinkSecret, wrapLinkKey, type LinkKdf,
} from "@crypto/link";
import { openOwnerCopy, wrapOwnerCopy } from "./linkOwnerCopy";
import { hash32, type RosterLink } from "@crypto/share";
import { api, server } from "./api";
import { currentUnlock } from "./unlock";
import { baseOf, createShare, freshShare, markKeyDue, nextSeq, noteSigned, signRoster, type LinkView, type Share } from "./shares";
import { addRows, planAdd } from "./shareAdd";
import type { Item } from "./library";
import { away } from "./autolock";
import { t } from "./i18n";

export type Expiry = "1d" | "7d" | "30d" | "never";
const DAY = 86400;
export function expiresAt(e: Expiry, now = Math.floor(Date.now() / 1000)): number {
  return e === "never" ? 0 : now + DAY * (e === "1d" ? 1 : e === "7d" ? 7 : 30);
}

const newId = (s: Sodium) => s.to_hex(s.randombytes_buf(16));

/** The origin the link opens on: this server's own address (https only, nothing after the host). */
export function linkOrigin(srv: string): string {
  const m = /^(https?:\/\/[^/?#]+)/.exec(srv.trim());
  if (!m) throw new Error(t("This server's address can't be used for links."));
  return m[1];
}

/** Makes a link for a share the owner has (album or selection) and returns its URL. */
export async function makeLink(shareId: string, expiry: Expiry, password?: string): Promise<string> {
  const sh = await freshShare(shareId);
  if (sh.state !== "owner" || !sh.key || !sh.roster || sh.problem) throw new Error(t("This shared album couldn't be verified."));
  if (sh.keyDue) throw new Error(t("The album's key is being renewed. Try again in a moment."));
  const u = currentUnlock();
  const s = await getSodium();
  const f = newLinkSecret(s);
  const lid = newId(s);
  const pw = password && password.length ? password : undefined;
  const kdf: LinkKdf | null = pw ? newLinkKdf(s) : null;
  const kl = await linkKey(s, f, pw, kdf);
  try {
    u.check(sh.key);
    const wrapped = wrapLinkKey(s, sh.key, kl, lid, sh.epoch);
    const exp = expiresAt(expiry);
    const b = baseOf(sh);
    const link: RosterLink = { linkId: lid, keyHash: hash32(s, wrapped), expiresAt: exp, hasPassword: !!pw };
    const seq = nextSeq(sh);
    const r = signRoster(s, u, sh, { seq, epoch: sh.epoch, nameEnc: unb64(s, sh.raw.name_enc), members: b.members, links: [...b.links, link] });
    await api("POST", `/api/shares/${sh.id}/links`, {
      id: lid, lookup: b64(s, linkLookup(s, f)), access: b64(s, linkAccess(s, kl)), kdf, wrapped_key: b64(s, wrapped),
      // a password link's copy holds K_L next to f (never the password): a new epoch re-wraps it without asking; without
      // a password f alone (K_L comes from f). The web makes the same (linkOwnerCopy.ts)
      owner_copy: b64(s, wrapOwnerCopy(s, f, pw ? kl : null, u.masterKey, lid)), expires_at: exp, ...r,
    });
    noteSigned(sh.id, seq);
    return linkUrl(s, linkOrigin(server()), f);
  } finally {
    s.memzero(kl);
    s.memzero(f);
  }
}

/** A selection link (section 4.1): a new share of kind selection with the picked own photos, then its link. */
export async function makeSelectionLink(items: Item[], name: string, expiry: Expiry, includePlaces: boolean, password?: string, includeVideos: Item[] = []): Promise<string> {
  const s = await getSodium();
  const id = newId(s);
  await createShare(id, "selection", name.trim().slice(0, 100) || t("Shared photos"));
  const sh = await freshShare(id);
  const plan = planAdd(items, includePlaces, () => true);
  const rows = [...plan.rows, ...includeVideos.map((item) => ({ item, orig: 1 as const }))];
  await addRows(sh, rows, includePlaces);
  return makeLink(id, expiry, password);
}

/** The link again, from the owner's copy of its secret (Copy link / Share link in the list). */
export async function linkUrlOf(l: LinkView): Promise<string> {
  const u = currentUnlock();
  const s = await getSodium();
  const { f, linkKey: kl } = openOwnerCopy(s, unb64(s, l.ownerCopy), u.masterKey, l.id);
  if (kl) s.memzero(kl);
  try { return linkUrl(s, linkOrigin(server()), f); } finally { s.memzero(f); }
}

/** Hands a link to Android's share sheet (nothing else sees it: no clipboard by the app, no log). */
export async function shareLink(url: string): Promise<void> {
  await away(() => RNShare.share({ message: url }).then(() => true, () => false));
}

/** Revokes a link (the server ends its sessions at once). A selection's last link takes the selection along. */
export async function revokeLinkOnly(sh: Share, linkId: string): Promise<void> {
  const u = currentUnlock();
  const s = await getSodium();
  const b = baseOf(sh);
  if (sh.kind === "selection" && b.links.length <= 1) { await api("DELETE", `/api/shares/${sh.id}/links/${linkId}`, {}); return; }
  const seq = nextSeq(sh);
  const r = signRoster(s, u, sh, { seq, epoch: sh.epoch, nameEnc: unb64(s, sh.raw.name_enc), members: b.members, links: b.links.filter((l) => l.linkId !== linkId) });
  await api("DELETE", `/api/shares/${sh.id}/links/${linkId}`, r);
  noteSigned(sh.id, seq);
}

/** Revokes a link, then makes the album's new key (its holders had the old one): noted as due before the revoke goes,
 *  whatever the server says, and also when it no longer lists a link the owner signed (it may still serve it); made
 *  at the next unlock if it can't be made now. */
export async function revokeLink(shareId: string, linkId: string): Promise<void> {
  const sh = await freshShare(shareId);
  if (sh.state !== "owner" || !sh.roster) throw new Error(t("This shared album couldn't be verified."));
  const listed = (sh.raw.links ?? []).some((l) => l.id === linkId);
  const signed = sh.roster.links.some((l) => l.linkId === linkId);
  if (sh.kind === "album" && (listed || signed)) markKeyDue(sh.id, sh.epoch);
  // not listed: the server dropped it (or another device revoked it); the new key's roster leaves it out
  if (listed) await revokeLinkOnly(sh, linkId);
  if (sh.kind === "album") {
    const { rotate } = await import("./sharesUpkeep");
    await rotate(shareId).catch(() => { /* at the next unlock */ });
  }
}

/** Every link this account made, by share (album links under their album, selections on their own). */
export function linksOf(shares: Share[]): { share: Share; link: LinkView }[] {
  return shares.filter((s) => s.state === "owner" && !s.problem).flatMap((share) => share.links.map((link) => ({ share, link })))
    .sort((a, b) => b.link.createdAt - a.link.createdAt);
}

/** Makes the share of an album first when it isn't shared yet (an album link before any member). */
export async function ensureAlbumShared(albumId: string, name: string, items: Item[], includePlaces: boolean, videos: Item[] = []): Promise<Share> {
  try { return await freshShare(albumId); } catch { /* not shared yet */ }
  await createShare(albumId, "album", name);
  const sh = await freshShare(albumId);
  const plan = planAdd(items, includePlaces, () => true);
  await addRows(sh, [...plan.rows, ...videos.map((item) => ({ item, orig: 1 as const }))], includePlaces);
  return freshShare(albumId);
}
