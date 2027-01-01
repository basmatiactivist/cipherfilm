import type { Sodium } from "./sodium";
import { CTX, subkey } from "./kdf";
import { open, seal } from "./wrap";
import { openV3, sealV3, SEALED_V3, SEALED_V3_OVERHEAD, type Fixed } from "./sealed";
import { FP_LEN, fingerprint, id16, SIGN_LABEL, verify } from "./sign";

// Shared albums (docs/SHARING.md section 2.4 to 2.7): the share key K_S, its epochs, every wrap under it, the grant
// sealed to a member's X-Wing key, and the roster the owner signs. Integers are big-endian; "epoch" inside an
// associated data string is decimal. Shared by the web app and Android (@crypto/share).
//   owner copy    = wrap(K_S, master, "wrap/share/own", share_id ":" epoch)
//   item key wrap = wrap(itemKey, K_S, "wrap/share/item", share_id ":" epoch ":" item_id)
//   share name    = wrap(pad(name, 64), KDF(K_S, "SHARENAM", epoch), "share/name", share_id ":" epoch)
//   shared meta   = wrap(pad(JSON, 256), KDF(itemKey, "SHAREMET", 0), "share/meta", share_id ":" item_id)
//   grant         = 0x03 || ct(1120) || nonce(24) || AEAD(K_S || u32(epoch) || id16(share_id),
//                   ad = "sealed/share" 0x00 share_id 0x00 recipient_id 0x00 epoch)

export const SHARE_KEY_LEN = 32;
export const SHARE_LABEL = {
  own: "wrap/share/own",
  item: "wrap/share/item",
  name: "share/name",
  meta: "share/meta",
  grant: "sealed/share",
} as const;
const GRANT_PT_LEN = SHARE_KEY_LEN + 4 + 16; // 52
export const GRANT_LEN = SEALED_V3_OVERHEAD + GRANT_PT_LEN; // 1213
const NAME_PAD = 64;
const META_PAD = 256;
/** u32 in the formats, but the name key's subkey id is an epoch, and libsodium.js takes plain-number ids only up to
 *  2**31 - 1 (kdf.ts): epochs stay below that (one per removal; never reached). */
export const MAX_EPOCH = 0x7fffffff;
/** The roster's size limit, as the server's (maxRosterBytes). */
export const MAX_ROSTER_BYTES = 64 * 1024;

export const ROLE = { view: 1, add: 2 } as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];
/** 3: a partner share, the owner's whole library (or the part chosen), view only and without links (section 19). */
export const KIND = { album: 1, selection: 2, partner: 3 } as const;
export type ShareKind = keyof typeof KIND;

const utf8 = new TextEncoder();

function checkEpoch(epoch: number): void {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_EPOCH) throw new Error("bad epoch");
}

function checkId(id: string): void {
  id16(id); // throws for anything but 32 lowercase hex characters
}

function checkKey(k: Uint8Array): void {
  if (k.length !== SHARE_KEY_LEN) throw new Error("bad share key");
}

export function newShareKey(s: Sodium): Uint8Array {
  return s.randombytes_buf(SHARE_KEY_LEN);
}

const ownAd = (shareId: string, epoch: number) => { checkId(shareId); checkEpoch(epoch); return `${shareId}:${epoch}`; };

/** The owner's own copy of K_S, under the master key. */
export function wrapOwnShareKey(s: Sodium, shareKey: Uint8Array, masterKey: Uint8Array, shareId: string, epoch: number, nonce?: Uint8Array): Uint8Array {
  checkKey(shareKey);
  return seal(s, shareKey, masterKey, SHARE_LABEL.own, ownAd(shareId, epoch), nonce);
}

export function openOwnShareKey(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, shareId: string, epoch: number): Uint8Array {
  const k = open(s, blob, masterKey, SHARE_LABEL.own, ownAd(shareId, epoch));
  if (k.length !== SHARE_KEY_LEN) throw new Error("bad share key");
  return k;
}

// ---- grants (section 2.5) ----

function grantAd(shareId: string, recipientId: string, epoch: number): string {
  checkId(shareId);
  checkId(recipientId);
  checkEpoch(epoch);
  return `${SHARE_LABEL.grant}\0${shareId}\0${recipientId}\0${epoch}`;
}

function u32(n: number): Uint8Array {
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

/** K_S sealed to a member's X-Wing key. kemPk must come from a verified identity statement of a pinned contact. */
export function sealGrant(s: Sodium, shareKey: Uint8Array, kemPk: Uint8Array, shareId: string, recipientId: string, epoch: number, fixed?: Fixed): Uint8Array {
  checkKey(shareKey);
  const ad = grantAd(shareId, recipientId, epoch);
  const pt = new Uint8Array(GRANT_PT_LEN);
  pt.set(shareKey);
  pt.set(u32(epoch), SHARE_KEY_LEN);
  pt.set(id16(shareId), SHARE_KEY_LEN + 4);
  try {
    // sealV3's "label" is the whole associated data; the version 3 format takes it as is
    return sealV3(s, pt, kemPk, ad, fixed);
  } finally {
    s.memzero(pt);
  }
}

/** Opens a grant made for this person, share and epoch; anything else fails. */
export function openGrant(s: Sodium, grant: Uint8Array, kemSk: Uint8Array, shareId: string, recipientId: string, epoch: number): Uint8Array {
  const ad = grantAd(shareId, recipientId, epoch);
  if (grant.length !== GRANT_LEN || grant[0] !== SEALED_V3) throw new Error("bad grant");
  const pt = openV3(s, grant, kemSk, ad);
  try {
    if (pt.length !== GRANT_PT_LEN || !s.memcmp(pt.subarray(SHARE_KEY_LEN, SHARE_KEY_LEN + 4), u32(epoch)) ||
      !s.memcmp(pt.subarray(SHARE_KEY_LEN + 4), id16(shareId))) throw new Error("grant for another share or epoch");
    return pt.slice(0, SHARE_KEY_LEN);
  } finally {
    s.memzero(pt);
  }
}

// ---- item keys, name, shared metadata (section 2.4) ----

const itemAd = (shareId: string, epoch: number, itemId: string) => { checkId(itemId); return `${ownAd(shareId, epoch)}:${itemId}`; };

export function wrapShareItemKey(s: Sodium, itemKey: Uint8Array, shareKey: Uint8Array, shareId: string, epoch: number, itemId: string, nonce?: Uint8Array): Uint8Array {
  if (itemKey.length !== 32) throw new Error("bad item key");
  checkKey(shareKey);
  return seal(s, itemKey, shareKey, SHARE_LABEL.item, itemAd(shareId, epoch, itemId), nonce);
}

export function unwrapShareItemKey(s: Sodium, blob: Uint8Array, shareKey: Uint8Array, shareId: string, epoch: number, itemId: string): Uint8Array {
  checkKey(shareKey);
  const k = open(s, blob, shareKey, SHARE_LABEL.item, itemAd(shareId, epoch, itemId));
  if (k.length !== 32) throw new Error("bad item key");
  return k;
}

function nameKey(s: Sodium, shareKey: Uint8Array, epoch: number): Uint8Array {
  checkKey(shareKey);
  checkEpoch(epoch);
  return subkey(s, shareKey, CTX.shareName, epoch);
}

export function encryptShareName(s: Sodium, name: string, shareKey: Uint8Array, shareId: string, epoch: number, nonce?: Uint8Array): Uint8Array {
  const k = nameKey(s, shareKey, epoch);
  try {
    return seal(s, s.pad(s.from_string(name), NAME_PAD), k, SHARE_LABEL.name, ownAd(shareId, epoch), nonce);
  } finally {
    s.memzero(k);
  }
}

export function decryptShareName(s: Sodium, blob: Uint8Array, shareKey: Uint8Array, shareId: string, epoch: number): string {
  const k = nameKey(s, shareKey, epoch);
  try {
    return s.to_string(s.unpad(open(s, blob, k, SHARE_LABEL.name, ownAd(shareId, epoch)), NAME_PAD));
  } finally {
    s.memzero(k);
  }
}

/** What members may see of an item's metadata (section 3.6), an allow-list: a field this version doesn't know never
 *  leaks by default. `gps` only when the person adding chose "Include places". */
export const SHARED_META_FIELDS = ["name", "mime", "size", "lastModified", "capture_ts", "width", "height", "duration", "edit", "mv"] as const;

export interface SharedMeta {
  name: string;
  mime: string;
  size: number;
  lastModified: number;
  capture_ts: number;
  width?: number;
  height?: number;
  duration?: number;
  edit?: unknown;
  mv?: number;
  gps?: { lat: number; lon: number };
  /** a motion photo's video, and the photo a video moves (docs/MOTION.md): checked forms only */
  motion?: { id: string; from: "file" | "pair" };
  motion_of?: string;
}

const MOTION_ID = /^[0-9a-f]{32}$/;

/** The shared copy of an item's (decrypted) metadata. */
export function sharedMetaOf(meta: Record<string, unknown>, includePlaces: boolean): SharedMeta {
  const out: Record<string, unknown> = {};
  for (const f of SHARED_META_FIELDS) if (meta[f] !== undefined) out[f] = meta[f];
  const gps = meta.gps as { lat?: unknown; lon?: unknown } | undefined;
  if (includePlaces && gps && typeof gps.lat === "number" && typeof gps.lon === "number") out.gps = { lat: gps.lat, lon: gps.lon };
  // the link between a motion photo and its video (docs/MOTION.md): only ids, in the form checked here; members link
  // the two only when both are in the share
  const mo = meta.motion as { id?: unknown; from?: unknown } | undefined;
  if (mo && typeof mo === "object" && typeof mo.id === "string" && MOTION_ID.test(mo.id)) out.motion = { id: mo.id, from: mo.from === "pair" ? "pair" : "file" };
  if (typeof meta.motion_of === "string" && MOTION_ID.test(meta.motion_of)) out.motion_of = meta.motion_of;
  return out as unknown as SharedMeta;
}

/** Two places the same (both none counts too). */
export function samePlace(a: unknown, b: unknown): boolean {
  const p = a as { lat?: unknown; lon?: unknown } | null | undefined, q = b as { lat?: unknown; lon?: unknown } | null | undefined;
  if (p == null || q == null) return p == null && q == null;
  return typeof p.lat === "number" && p.lat === q.lat && typeof p.lon === "number" && p.lon === q.lon;
}

/**
 * The shared copy written again after the owner's photo's metadata changed (section 3.6), for a row this device
 * checked is the photo's own (its key opens to the photo's own item key). Places stay included only where the copy
 * holds exactly the place the photo had before (`prev`; at a catch-up, the photo's current one): a copy someone else
 * made with a place (a malicious server with a member who has the item key) can't turn places on. `lowerOrig`: the
 * row gives members its original now but mustn't any more (a place or date changed after sharing: the file still
 * holds the old one), so the request sets orig 0.
 */
export function sharedRewrite(meta: Record<string, unknown>, prev: { gps?: unknown } | null | undefined, shared: { gps?: unknown } | null | undefined, rowOrig: boolean, kind: "image" | "video" | "other"): { meta: SharedMeta; lowerOrig: boolean } {
  const places = shared?.gps != null && samePlace(shared.gps, prev?.gps);
  return { meta: sharedMetaOf(meta, places), lowerOrig: rowOrig && origFor(meta, places, kind) === 0 };
}

/**
 * The shared copy after the owner's photo's metadata changed, for a share this device couldn't verify (a changed key,
 * a roster that didn't check out): only what takes something away from members reaches it, nothing new (no new date,
 * name or edit, never a place). A place removed or moved leaves the copy (`shared`, as it is now); a place or date
 * changed after sharing takes the original away (lowerOrig). null: nothing to take away. Once the share checks out
 * again, the full rewrite follows (its version is still behind).
 */
export function sharedNarrowed(meta: Record<string, unknown>, prev: { gps?: unknown } | null | undefined, shared: Record<string, unknown>, rowOrig: boolean, kind: "image" | "video" | "other"): { meta: SharedMeta; lowerOrig: boolean } | null {
  const r = sharedRewrite(meta, prev, shared, rowOrig, kind);
  const dropPlace = shared.gps != null && !samePlace(shared.gps, r.meta.gps);
  if (!dropPlace && !r.lowerOrig) return null;
  return { meta: sharedMetaOf(shared, shared.gps != null && !dropPlace), lowerOrig: r.lowerOrig };
}

/**
 * Whether the item's original file can carry a place: its metadata has one, or had one before the person removed or
 * changed it (the values before an edit, `orig`, keep it: the file itself still holds it). The web and Android ask this.
 */
export function fileHasPlace(meta: { gps?: unknown; orig?: unknown } | null | undefined): boolean {
  if (!meta) return false;
  if (meta.gps != null) return true;
  return !!(meta.orig && typeof meta.orig === "object" && (meta.orig as { gps?: unknown }).gps != null);
}

/**
 * May members fetch the original file (section 3.6)? The original can carry the place (EXIF, a video's location
 * atom) and the capture date, thumbnails and previews don't. "Remove place" and a changed date or place change only
 * the metadata, so the file still holds the values from before: a photo or video whose place or date the person
 * changed or removed (`orig.gps` with a place, `orig.capture_ts`) never goes with its original, "Include places" or
 * not. Without places, an image or video without a place in its metadata goes with its original only when its file
 * was read for one at upload and none was found (`gps_read`: videos since 2.6.1; images since 2.17, only in a format
 * whose place the reader finds, read without errors and without an XMP packet, places/fileLocation.ts). Any other may
 * hold a place nobody read (a format the reader doesn't cover, such as WebP or PNG, a read that failed, a file with XMP,
 * an older upload): it counts as one that may have a place.
 * 1: yes; 0: no, members get the preview (an image that has or may have a place, places not included; anything edited
 * as above); "ask": a video that has or may have a place, places not included (its preview is a still): the person
 * decides.
 * Whether the file is a photo or a video for this is decided by placeKind from the metadata itself, not only by the
 * kind the app shows (which follows the mime type): a photo uploaded without a file type can still hold a place.
 */
export function origFor(meta: PlaceMeta, includePlaces: boolean, kind: "image" | "video" | "other"): 0 | 1 | "ask" {
  if (editedInFile(meta)) return 0;
  const k = placeKind(meta, kind);
  const mayHavePlace = fileHasPlace(meta) || ((k === "image" || k === "video") && meta.gps_read !== true);
  if (mayHavePlace && !includePlaces) return k === "video" ? "ask" : 0;
  return 1;
}

type PlaceMeta = { gps?: unknown; orig?: unknown; gps_read?: unknown; mime?: unknown; name?: unknown };

// file formats that can carry a place (EXIF, XMP, a video's location atom), by name
const PLACE_IMAGE = /\.(jpe?g|jfif|png|webp|heic|heif|avif|gif|dng|tiff?|cr2|cr3|nef|arw|orf|rw2|raf)$/i;
const PLACE_VIDEO = /\.(mp4|mov|m4v|3gp|3g2|webm|mkv|avi)$/i;

/**
 * Photo, video or other, as far as a place in the file is concerned. The shown kind (media.ts kindOf) follows the mime
 * type; here a file counts as a photo or video also by its name, and one without a type and without any extension
 * counts as a photo: when unsure, the original is held back (fails closed). Only a file with another type, or without
 * a type but with another extension (a PDF, a ZIP), is "other".
 */
export function placeKind(meta: { mime?: unknown; name?: unknown }, kind: "image" | "video" | "other"): "image" | "video" | "other" {
  if (kind !== "other") return kind;
  const mime = typeof meta.mime === "string" ? meta.mime.trim().toLowerCase() : "";
  const name = typeof meta.name === "string" ? meta.name.trim() : "";
  if (mime.startsWith("video/") || PLACE_VIDEO.test(name)) return "video";
  if (mime.startsWith("image/") || PLACE_IMAGE.test(name)) return "image";
  const untyped = mime === "" || mime === "application/octet-stream";
  if (untyped && !/\.[0-9a-z]{1,10}$/i.test(name)) return "image";
  return "other";
}

/** The person changed or removed a place the file holds, or changed the date: the file still has the old value. */
export function editedInFile(meta: { orig?: unknown } | null | undefined): boolean {
  const o = meta?.orig;
  if (!o || typeof o !== "object") return false;
  const x = o as { gps?: unknown; capture_ts?: unknown };
  return x.gps != null || typeof x.capture_ts === "number";
}

const metaAd = (shareId: string, itemId: string) => { checkId(shareId); checkId(itemId); return `${shareId}:${itemId}`; };

/** Encrypts the shared copy (made with sharedMetaOf). Under the item key, so it needs no change at a new epoch. */
export function encryptSharedMeta(s: Sodium, meta: SharedMeta, itemKey: Uint8Array, shareId: string, itemId: string, nonce?: Uint8Array): Uint8Array {
  const k = subkey(s, itemKey, CTX.shareMeta, 0);
  try {
    return seal(s, s.pad(s.from_string(JSON.stringify(meta)), META_PAD), k, SHARE_LABEL.meta, metaAd(shareId, itemId), nonce);
  } finally {
    s.memzero(k);
  }
}

/** Decrypts a shared copy. The allow-list is applied again (gps kept as written), so a field the person adding's
 *  newer app put in never reaches code that doesn't expect it. */
export function decryptSharedMeta(s: Sodium, blob: Uint8Array, itemKey: Uint8Array, shareId: string, itemId: string): SharedMeta {
  const k = subkey(s, itemKey, CTX.shareMeta, 0);
  let json: unknown;
  try {
    json = JSON.parse(s.to_string(s.unpad(open(s, blob, k, SHARE_LABEL.meta, metaAd(shareId, itemId)), META_PAD)));
  } finally {
    s.memzero(k);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("bad shared metadata");
  return sharedMetaOf(json as Record<string, unknown>, true);
}

// ---- the roster (section 2.7, with the member's role of section 16) ----
//   P = id16(share_id) || id16(owner_id) || u8(kind: 1 album, 2 selection, 3 partner) || u64(seq) || u32(epoch) || H(name blob)
//       || u16(n) || n x [ id16(user_id) || fp(32) || H(grant)(32) || u8(role: 1 view, 2 view and add) ]  by user id
//       || u16(m) || m x [ id16(link_id) || H(wrapped key)(32) || u64(expires_at, 0 never) || u8(has_password) ]  by link id

export interface RosterMember { userId: string; fp: Uint8Array; grantHash: Uint8Array; role: Role }
export interface RosterLink { linkId: string; keyHash: Uint8Array; expiresAt: number; hasPassword: boolean }
export interface Roster {
  shareId: string;
  ownerId: string;
  kind: ShareKind;
  seq: number;
  epoch: number;
  nameHash: Uint8Array;
  members: RosterMember[];
  links: RosterLink[];
}

/** H(x) of the spec: BLAKE2b-256, no key. */
export const hash32 = (s: Sodium, x: Uint8Array): Uint8Array => s.crypto_generichash(32, x, null);

const toHex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");

function u64(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("bad number");
  const hi = Math.floor(n / 2 ** 32);
  return new Uint8Array([...u32(hi), ...u32(n >>> 0)]);
}

/** The roster's bytes. Members and links are sorted here; a duplicate id, a bad role or a size over the limit throws. */
export function encodeRoster(r: Roster): Uint8Array {
  checkId(r.shareId);
  checkId(r.ownerId);
  checkEpoch(r.epoch);
  if (!(r.kind in KIND) || r.seq < 1 || r.nameHash.length !== 32) throw new Error("bad roster");
  const ms = [...r.members].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  const ls = [...r.links].sort((a, b) => (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0));
  if (ms.length > 0xffff || ls.length > 0xffff) throw new Error("bad roster");
  const parts: Uint8Array[] = [id16(r.shareId), id16(r.ownerId), Uint8Array.of(KIND[r.kind]), u64(r.seq), u32(r.epoch), r.nameHash, Uint8Array.of(ms.length >> 8, ms.length & 0xff)];
  ms.forEach((m, i) => {
    if ((i > 0 && m.userId === ms[i - 1].userId) || m.userId === r.ownerId) throw new Error("bad roster member");
    if (m.fp.length !== FP_LEN || m.grantHash.length !== 32 || (m.role !== ROLE.view && m.role !== ROLE.add)) throw new Error("bad roster member");
    parts.push(id16(m.userId), m.fp, m.grantHash, Uint8Array.of(m.role));
  });
  parts.push(Uint8Array.of(ls.length >> 8, ls.length & 0xff));
  ls.forEach((l, i) => {
    if ((i > 0 && l.linkId === ls[i - 1].linkId) || l.keyHash.length !== 32) throw new Error("bad roster link");
    parts.push(id16(l.linkId), l.keyHash, u64(l.expiresAt), Uint8Array.of(l.hasPassword ? 1 : 0));
  });
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  if (out.length > MAX_ROSTER_BYTES) throw new Error("roster too large");
  return out;
}

/** Reads a roster strictly, as the server does: exact length, known kind and roles, ids sorted and unique. */
export function decodeRoster(p: Uint8Array): Roster {
  if (p.length > MAX_ROSTER_BYTES) throw new Error("bad roster");
  let o = 0;
  const take = (n: number) => {
    if (o + n > p.length) throw new Error("bad roster");
    const out = p.subarray(o, o + n);
    o += n;
    return out;
  };
  const num = (n: number) => take(n).reduce((acc, b) => acc * 256 + b, 0);
  const shareId = toHex(take(16));
  const ownerId = toHex(take(16));
  const kindByte = num(1);
  const kind = (Object.keys(KIND) as ShareKind[]).find((k) => KIND[k] === kindByte);
  const hi = num(4);
  const lo = num(4);
  if (hi >= 2 ** 21) throw new Error("bad roster"); // beyond a safe integer
  const seq = hi * 2 ** 32 + lo;
  const epoch = num(4);
  const nameHash = take(32).slice();
  const members: RosterMember[] = [];
  for (let i = 0, n = num(2); i < n; i++) {
    const userId = toHex(take(16));
    const fp = take(32).slice();
    const grantHash = take(32).slice();
    const role = num(1);
    if ((role !== ROLE.view && role !== ROLE.add) || (i > 0 && userId <= members[i - 1].userId) || userId === ownerId) throw new Error("bad roster");
    members.push({ userId, fp, grantHash, role });
  }
  const links: RosterLink[] = [];
  for (let i = 0, n = num(2); i < n; i++) {
    const linkId = toHex(take(16));
    const keyHash = take(32).slice();
    const eh = num(4);
    const el = num(4);
    const hp = num(1);
    if (eh >= 2 ** 21 || hp > 1 || (i > 0 && linkId <= links[i - 1].linkId)) throw new Error("bad roster");
    links.push({ linkId, keyHash, expiresAt: eh * 2 ** 32 + el, hasPassword: hp === 1 });
  }
  if (o !== p.length || !kind || seq < 1 || epoch < 1) throw new Error("bad roster");
  return { shareId, ownerId, kind, seq, epoch, nameHash, members, links };
}

/** A roster from what the owner's device holds: the members' signing keys, grants and roles, the links' wrapped keys. */
export function buildRoster(s: Sodium, r: {
  shareId: string; ownerId: string; kind: ShareKind; seq: number; epoch: number; nameEnc: Uint8Array;
  members: { userId: string; sigPubkey: Uint8Array; grant: Uint8Array; role: Role }[];
  links: { linkId: string; wrappedKey: Uint8Array; expiresAt: number; hasPassword: boolean }[];
}): Roster {
  return {
    shareId: r.shareId, ownerId: r.ownerId, kind: r.kind, seq: r.seq, epoch: r.epoch, nameHash: hash32(s, r.nameEnc),
    members: r.members.map((m) => ({ userId: m.userId, fp: fingerprint(s, m.sigPubkey), grantHash: hash32(s, m.grant), role: m.role })),
    links: r.links.map((l) => ({ linkId: l.linkId, keyHash: hash32(s, l.wrappedKey), expiresAt: l.expiresAt, hasPassword: l.hasPassword })),
  };
}

export interface RosterCheckInput {
  roster: Uint8Array;
  sig: Uint8Array;
  /** what the server says of the share */
  shareId: string;
  ownerId: string;
  kind: ShareKind;
  epoch: number;
  nameEnc: Uint8Array;
  /** the owner's sig_pubkey as pinned on this device (or computed, on the owner's own device) */
  ownerSigPubkey: Uint8Array;
  /** the highest seq this device saw for the share; 0 if none */
  seenSeq: number;
  /** this device's account. A member: its own fingerprint and the grant the server handed over. The owner: no grant. */
  self: { userId: string; fp: Uint8Array; grant?: Uint8Array };
  /** fingerprints of the members' current, verified identity statements, by user id; missing: the server no longer
   *  lists the person (left, or their account was deleted) */
  memberFps: Map<string, Uint8Array>;
}

export type MemberStatus = "ok" | "left" | "unverified";

export interface RosterView {
  roster: Roster;
  /** this device's role: "owner", or the member's role */
  role: "owner" | Role;
  /** every member of the signed roster: "left" when the server no longer lists them (section 2.7, 5), "unverified"
   *  when their current key isn't the one the owner signed */
  members: (RosterMember & { status: MemberStatus })[];
  links: RosterLink[];
  /** people the server lists as members whom the roster doesn't name: never shown as members, never sent a key */
  unsigned: string[];
}

/** Why a roster check failed, so the caller can tell a rollback from a forgery. */
export class RosterError extends Error {
  constructor(public readonly reason: "signature" | "rollback" | "mismatch" | "not_member" | "grant" | "name" | "format") {
    super(`roster refused: ${reason}`);
  }
}

/**
 * Every check a device makes when it loads a share (section 2.7): the owner's signature with the pinned key, no
 * rollback below the seq this device saw, the share's ids, kind and epoch, its own entry (fingerprint and the grant's
 * hash), the name blob's hash. Returns what to show: the members and links exactly as signed.
 */
export function checkRoster(s: Sodium, c: RosterCheckInput): RosterView {
  if (!verify(s, c.ownerSigPubkey, SIGN_LABEL.roster, c.roster, c.sig)) throw new RosterError("signature");
  let r: Roster;
  try {
    r = decodeRoster(c.roster);
  } catch {
    throw new RosterError("format");
  }
  if (r.shareId !== c.shareId || r.ownerId !== c.ownerId || r.kind !== c.kind || r.epoch !== c.epoch) throw new RosterError("mismatch");
  if (r.seq < c.seenSeq) throw new RosterError("rollback");
  if (!s.memcmp(r.nameHash, hash32(s, c.nameEnc))) throw new RosterError("name");
  // a partner share is view only and has no links (section 19): a roster that says otherwise isn't one
  if (r.kind === "partner" && (r.links.length > 0 || r.members.some((m) => m.role !== ROLE.view))) throw new RosterError("format");
  let role: RosterView["role"];
  if (c.self.userId === r.ownerId) {
    role = "owner";
  } else {
    const me = r.members.find((m) => m.userId === c.self.userId);
    if (!me || c.self.fp.length !== FP_LEN || !s.memcmp(me.fp, c.self.fp)) throw new RosterError("not_member");
    if (!c.self.grant || !s.memcmp(me.grantHash, hash32(s, c.self.grant))) throw new RosterError("grant");
    role = me.role;
  }
  const members = r.members.map((m) => {
    if (m.userId === c.self.userId) return { ...m, status: "ok" as MemberStatus };
    const fp = c.memberFps.get(m.userId);
    const status: MemberStatus = !fp ? "left" : fp.length === FP_LEN && s.memcmp(fp, m.fp) ? "ok" : "unverified";
    return { ...m, status };
  });
  const named = new Set(r.members.map((m) => m.userId));
  const unsigned = [...c.memberFps.keys()].filter((id) => !named.has(id) && id !== r.ownerId);
  return { roster: r, role, members, links: r.links, unsigned };
}
