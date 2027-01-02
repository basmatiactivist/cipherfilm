import { api, putBytes } from "./api";
import { getSodium, b64, unb64, Sodium } from "./crypto/sodium";
import { cipherLen, decryptSegment, encryptSegment, segmentCount, segmentPlainLen, SEG_PLAIN } from "./crypto/file";
import { accountKeyPair, decryptMeta, encryptMeta, encryptPreview, encryptThumb, kemKeyPair, newItemKey, unwrapAnyItemKey, unwrapItemKey, wrapItemKey, type KemPair, type KeyPair } from "./crypto/item";
import { normEmail } from "./crypto/account";
import { normCreatedIn } from "./edit/create";
import { decodeImage, decodeVideoFrame, ItemMeta, kindOf, kindOfMeta, PREVIEW_PX, readMeta, THUMB_PX, thumbsInWorker, toJpeg } from "./media";
import { mem } from "./state";
import { ListSync, type Page } from "./shared/sync";
import { normEdit, normOrig } from "./edit/edit";
import { Sha256, SHA256_HEX } from "./crypto/sha256";
import { HighWater, KEEP_VERSIONS, metaDigest, metaVersion, versionStoreId } from "./crypto/metaVersion";
import { normFolders, withFolder, type Folder } from "./edit/folders";
import { forgetReseal, kickReseal, noteSealedV2 } from "./rewrap";
import { fetchFile, srcOf, type ItemSource } from "./source";
import { linkMotion, withParts } from "./motion/link";
import { findMotion, motionName } from "./motion/motion";

/** The first byte of an item key sealed to the X25519 key alone (crypto/item.ts). */
const SEALED_V2 = 2;
/** The first byte of an item key wrapped with the master key (crypto/wrap.ts): only the owner's own devices make one. */
const WRAPPED_V1 = 1;

export interface Item {
  id: string;
  kind: "image" | "video" | "other";
  size: number;
  segment_count: number;
  created_at: number;
  has_thumb: boolean;
  has_preview: boolean;
  meta?: ItemMeta;
  itemKey?: Uint8Array;
  /** Decryption or verification failed: never shown, the UI says so. */
  broken?: boolean;
  /** The server gave an older version of the metadata than this browser saw before, or another copy at the version
   *  seen (crypto/metaVersion.ts), and the newer one isn't known here any more: handled as a locked item
   *  (edit/folders.ts asLocked), never changed here, and never downloaded as the original by default. */
  stale?: boolean;
  /** The item key is only sealed to a public key (version 2 or 3), not wrapped with the master key: anyone holding the
   *  public key (the server, or a stolen session) could have added the item, under a key of their own. What the person
   *  chooses for it (a date, a place, a crop, the archive or the locked folder) is never written into it here, as on
   *  the phone (mobile/src/library.ts ownedHere): it would reach whoever made the key. */
  sealed?: boolean;
  /** Which sealed copy of the metadata `meta` is (crypto/metaVersion.ts metaDigest): a change names it as its base. */
  base?: string;
  trashed_at?: number;
  purge_at?: number;
  favorite?: boolean;
  /** Not the account's own library: a shared album's photo (shares.ts), whose key, metadata (the shared copy) and
   *  files come from the share (source.ts). Never edited, favorited or moved from there. */
  src?: ItemSource;
  /** In the account's own timeline but someone else's: a photo of a partner share (partner.ts) shown there by choice,
   *  with the owner's e-mail. Opened in a viewer of its own, never selected or changed with the library's actions. */
  theirs?: string;
  /** A shared photo whose original this account may not fetch (an image with a place, shared without places): its
   *  preview stands in for viewing and downloading (docs/SHARING.md §3.6). */
  noOriginal?: boolean;
  /** A shared photo's row gives members its original (orig 1), as the server lists it. */
  sharedOrig?: boolean;
  /** Who added a shared photo (their user id), and when (unix seconds). */
  addedBy?: string;
  addedAt?: number;
}

const need = () => {
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  return mem.masterKey;
};

// what was decrypted already, by id: a reload of the list (every few seconds during an upload) decrypts only items
// that are new or whose key or metadata changed; dropped at every lock and sign-out (it holds item keys)
let known = new Map<string, { wrapped: string; meta: string; master: Uint8Array; item: Item }>();

// the highest metadata version seen of each item (crypto/metaVersion.ts), per account, kept in this browser's storage
// (item ids, numbers and digests only) over locks and sessions the server ended, until the person signs out or deletes
// the account here (forgetVersions). Named by the account's public key as computed from the private key the master key
// opens (versionStoreId), not by the user id the server reports: a server can't point this browser at an empty record.
const MV = "cf-mv:";
let versions: { owner: string; master: Uint8Array; hw: HighWater } | null = null;
const readStored = (name: string): unknown => {
  try { return JSON.parse(localStorage.getItem(name) ?? "null"); } catch { return null; } // storage off: this session only
};
function highWater(s: Sodium, master: Uint8Array): HighWater {
  if (versions?.master === master) return versions.hw;
  const me = mem.me!;
  const pair = accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
  s.memzero(pair.sk);
  const owner = versionStoreId(pair.pk);
  if (versions?.owner === owner) {
    versions = { ...versions, master };
    return versions.hw;
  }
  const name = MV + owner;
  const hw = new HighWater((e) => { try { localStorage.setItem(name, JSON.stringify(e)); } catch { /* storage off */ } }, readStored(name), KEEP_VERSIONS, () => readStored(name));
  // the record from before it was named this way, under the user id: taken in (it can only add versions); it stays
  // until sign-out removes every record (forgetVersions)
  const old = MV + me.user.id;
  if (old !== name && hw.merge(readStored(old))) hw.flush();
  versions = { owner, master, hw };
  return hw;
}
export function forgetDecrypted() {
  forgetReseal();
  for (const k of known.values()) k.item.itemKey?.fill(0);
  known = new Map();
  // the lists hold the same items (and keys): the next load is a whole one
  library.forget(); trash.forget();
}

/** Decrypted metadata comes from whichever client uploaded the item: fields the app relies on get the expected type
 *  (an unexpected one is replaced, not trusted), and anything that isn't an object at all marks the item unreadable. */
export function wellFormed(m: ItemMeta, createdAt: number): ItemMeta {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("bad metadata");
  if (typeof m.name !== "string") m.name = "item";
  if (typeof m.mime !== "string") m.mime = "";
  // a date must also be one a Date can hold (±8.64e15 ms), or formatting it throws and takes the timeline with it
  const isTime = (t: unknown): t is number => Number.isFinite(t) && Math.abs(t as number) <= 8.64e15;
  if (!isTime(m.capture_ts)) m.capture_ts = isTime(m.lastModified) ? m.lastModified : createdAt * 1000;
  // what an edit says is checked like the rest (edit/edit.ts); what doesn't make sense is dropped, not trusted
  const edit = normEdit(m.edit), orig = normOrig(m.orig);
  if (edit) m.edit = edit; else delete m.edit;
  if (orig) m.orig = orig; else delete m.orig;
  if (m.sha256 !== undefined && !(typeof m.sha256 === "string" && SHA256_HEX.test(m.sha256))) delete m.sha256;
  if (m.mv !== undefined && metaVersion(m) !== m.mv) delete m.mv;
  normFolders(m); // archived / locked: only `true` counts (edit/folders.ts)
  normCreatedIn(m); // a collage's or animation's sources (edit/create.ts)
  return m;
}

function decryptRecords(s: Sodium, raw: any[]): Item[] {
  const master = need();
  // items from the phone's background backup carry keys sealed to an account key pair (X25519 for version 2, X-Wing
  // for version 3), each opened only if there are any
  let pair: KeyPair | undefined;
  let kem: KemPair | undefined;
  const keyPair = () => (pair ??= accountKeyPair(s, unb64(s, mem.me!.wrapped_privkey), master, normEmail(mem.me!.user.email)));
  const kemPair = () => (kem ??= kemKeyPair(s, master));
  const hw = highWater(s, master);
  const items = raw.map((x): Item => {
    const it: Item = { id: x.id, kind: x.kind, size: x.size, segment_count: x.segment_count, created_at: x.created_at, has_thumb: x.has_thumb, has_preview: x.has_preview, trashed_at: x.trashed_at, purge_at: x.purge_at, favorite: !!x.favorite };
    const k = known.get(x.id);
    // the same copy as decrypted before, and still not older than the newest seen here (this device's own write since
    // raised it: the copy from before is then checked below and handled as any older copy)
    if (k && k.master === master && k.wrapped === x.wrapped_item_key && k.meta === x.meta_enc && k.item.size === it.size && k.item.segment_count === it.segment_count && hw.accepts(x.id, metaVersion(k.item.meta), k.item.base)) {
      // the same record: keep what was decrypted, take the fields that change (favorite, thumbnail, trash) anew
      const same = k.item;
      if (same.favorite === it.favorite && same.has_thumb === it.has_thumb && same.has_preview === it.has_preview && same.trashed_at === it.trashed_at && same.purge_at === it.purge_at) return same;
      const next = { ...it, kind: same.kind, itemKey: same.itemKey, meta: same.meta, broken: same.broken, base: same.base, sealed: same.sealed };
      known.set(x.id, { ...k, item: next });
      return next;
    }
    let sealedV2 = false;
    try {
      if (!isItemId(x.id)) throw new Error("bad item id");
      it.base = metaDigest(x.meta_enc);
      const wrapped = unb64(s, x.wrapped_item_key);
      it.itemKey = unwrapAnyItemKey(s, wrapped, master, keyPair, x.id, kemPair);
      sealedV2 = wrapped[0] === SEALED_V2;
      if (wrapped[0] !== WRAPPED_V1) it.sealed = true;
      it.meta = wellFormed(decryptMeta<ItemMeta>(s, unb64(s, x.meta_enc), it.itemKey, x.id), x.created_at);
      // the size and the number of segments are the server's plain record: both must match what the metadata says
      if (it.meta.size !== it.size || it.segment_count !== segmentCount(it.meta.size)) throw new Error("size mismatch");
      it.kind = kindOfMeta(it.meta);
    } catch {
      it.broken = true;
    }
    // an item whose key is only sealed to the public key may have been added by anyone holding it: its entry is one
    // of those that make room in the version store (crypto/metaVersion.ts), so such items can't crowd out the rest
    if (!it.broken && !hw.check(x.id, metaVersion(it.meta), it.base, !!it.sealed)) {
      // an older version of the metadata than seen before, or another copy at the version seen: the server handed out
      // a copy it kept (a removed place back, an edit undone, out of the locked folder) or one made from an older copy.
      // The one decrypted in this session stays; without it the item is stale (handled as locked, never changed).
      const keep = !!k && k.master === master && !k.item.broken && hw.accepts(x.id, metaVersion(k.item.meta), k.item.base);
      console.warn(`Cipherfilm: the server sent metadata for item ${x.id} that isn't the newest seen here (version ${metaVersion(it.meta)}, seen ${hw.highest(x.id)}); ${keep ? "keeping the newer one" : "marked stale"}.`);
      if (keep) return { ...it, kind: k!.item.kind, itemKey: k!.item.itemKey, meta: k!.item.meta, base: k!.item.base };
      it.stale = true;
      return it;
    }
    if (!it.broken) known.set(x.id, { wrapped: x.wrapped_item_key, meta: x.meta_enc, master, item: it });
    // sealed to X25519 alone, and the key opened the metadata: sealed again to version 3 in the background (rewrap.ts)
    if (!it.broken && sealedV2 && it.itemKey) noteSealedV2(x.id, x.created_at, it.itemKey);
    return it;
  });
  hw.flush();
  kickReseal();
  if (pair) s.memzero(pair.sk);
  if (kem) s.memzero(kem.sk);
  return items.sort(byCapture);
}

export const byCapture = (a: Item, b: Item) => (b.meta?.capture_ts ?? b.created_at * 1000) - (a.meta?.capture_ts ?? a.created_at * 1000);

// the library and the trash, each kept current with ?since (sync.ts); the sodium instance is loaded before the first
let sodium: Sodium | undefined;
const listSync = (path: string) => new ListSync<Item>({ path, get: (p) => api<Page>("GET", p), decrypt: (raw) => decryptRecords(sodium!, raw), order: byCapture });
const library = listSync("/api/items"), trash = listSync("/api/trash");

// ---- motion photos (docs/MOTION.md) ----
// A photo's linked video (motion/link.ts) is left out of the lists the app shows; it is kept here, by the photo's
// object, for the viewer, and by the photo's id per list, so trash, restore, delete and moves take it along.
const motionOfItem = new WeakMap<Item, Item>();
let libParts = new Map<string, Item>(), trashParts = new Map<string, Item>();

/** Leaves the linked videos out of a list and notes them for their photos. Also for a shared album's list (shares.ts). */
export function linkParts(items: Item[]): { shown: Item[]; parts: Map<string, Item> } {
  const r = linkMotion(items);
  for (const it of r.shown) {
    const v = it.kind === "image" ? r.parts.get(it.id) : undefined;
    if (v) motionOfItem.set(it, v); else motionOfItem.delete(it);
  }
  return r;
}
/** The photo's moving part, when it has one in the same list (a copy of the photo made on screen, such as a favorite
 *  marked, is found by its id in the library or trash). */
export const motionPart = (it: Item): Item | undefined =>
  motionOfItem.get(it) ?? (it.src || it.kind !== "image" ? undefined : libParts.get(it.id) ?? trashParts.get(it.id));
/** The library's or trash's ids with the linked videos of the photos among them. */
export const withMotion = (ids: string[], where: "library" | "trash" | "both") =>
  where === "library" ? withParts(ids, libParts) : where === "trash" ? withParts(ids, trashParts) : withParts(withParts(ids, libParts), trashParts);

/** The library, newest capture first: after the first load only what changed is fetched and decrypted. */
export async function loadItems(): Promise<{ items: Item[]; quotaLeft: number; unlimited: boolean }> {
  sodium = await getSodium();
  const r = await library.load();
  const { shown, parts } = linkParts(r.items);
  libParts = parts;
  return { items: shown, quotaLeft: r.extra.quota_left as number, unlimited: r.extra.unlimited as boolean };
}

export async function loadTrash(): Promise<{ items: Item[]; retentionDays: number }> {
  sodium = await getSodium();
  const r = await trash.load();
  const { shown, parts } = linkParts(r.items);
  trashParts = parts;
  return { items: shown, retentionDays: (r.extra.retention_days as number) ?? 30 };
}

/** The server takes at most 500 ids per request: a bigger selection (Select all on a large library) goes in batches. */
export const BATCH = 500;
export async function inBatches(ids: string[], send: (part: string[]) => Promise<unknown>) {
  for (let i = 0; i < ids.length; i += BATCH) await send(ids.slice(i, i + BATCH));
}
// a motion photo's video goes and comes back with it (docs/MOTION.md)
export const trashItems = (ids: string[]) => inBatches(withMotion(ids, "library"), (part) => api("POST", "/api/items/trash", { item_ids: part }));
export const restoreItems = (ids: string[]) => inBatches(withMotion(ids, "trash"), (part) => api("POST", "/api/items/restore", { item_ids: part }));
export const setFavorite = (ids: string[], favorite: boolean) => inBatches(ids, (part) => api("POST", "/api/items/favorite", { item_ids: part, favorite }));
/** The item's metadata changed on another device after the copy here was decrypted: the change was not written. */
export class MetaChanged extends Error {
  constructor() { super("This item was changed on another device meanwhile. It was loaded again: try once more."); }
}

/** Whether an item's metadata may be changed here: readable, and its newest metadata known (not stale). */
export const writable = (it: Item) => !it.broken && !it.stale && !!it.meta && !!it.itemKey;

/** Whether this browser writes the person's changes into the item: only one whose key is wrapped with the master key,
 *  which only the owner's own devices can make. One whose key is only sealed to the public key (`sealed`) is refused,
 *  as the phone refuses it (mobile/src/library.ts ownedHere); the phone that uploaded it moves its key to version 1. */
export const ownedHere = (it: Item) => !it.sealed;
export const NOT_OWNED = "This browser can't confirm that you added this item, so it doesn't change it here. Change it on the device that uploaded it.";

/**
 * Writes `meta` as the next version of an item's metadata (crypto/metaVersion.ts), sealed with the item key, made from
 * the copy decrypted here: the request names that copy (`base`), and the server refuses it (MetaChanged) when another
 * device changed the item meanwhile, instead of writing over that change. Never for a stale or unreadable item:
 * writing on top of an older copy would undo a change on every device.
 */
export async function writeMeta(it: Item, meta: ItemMeta): Promise<void> {
  if (!writable(it)) throw new Error("This item's newest details aren't known on this device. Reload the page and try again.");
  if (!ownedHere(it)) throw new Error(NOT_OWNED);
  const s = await getSodium();
  const hw = highWater(s, need());
  // a higher version than any seen here: no device goes back to an older copy the server kept
  const next = { ...meta, mv: Math.max(metaVersion(meta), metaVersion(it.meta), hw.highest(it.id)) + 1 };
  const enc = b64(s, encryptMeta(s, next, it.itemKey!, it.id));
  try {
    await api("PUT", `/api/items/${it.id}/meta`, { meta_enc: enc, base: it.base });
  } catch (e) {
    if ((e as { status?: unknown } | null)?.status === 409) throw new MetaChanged();
    throw e;
  }
  hw.wrote(it.id, next.mv, metaDigest(enc));
  hw.flush();
  for (const f of metaWritten) { try { f(it, next); } catch { /* a listener's problem stays its own */ } }
}

/** Told after an item's metadata was written here (an edit, a new date or place, a move): the shared albums holding
 *  the item write their copy of it again (shares.ts, docs/SHARING.md §3.6). */
export const metaWritten = new Set<(it: Item, meta: ItemMeta) => void>();

/**
 * Moves items to the library, the archive or the locked folder (edit/folders.ts). The folder is written inside the
 * encrypted metadata, as the next version of it, through the same request as any other change: the server sees that
 * the metadata of these items changed, not what. An unreadable or stale item (its newest metadata isn't known here) is
 * left alone: writing on top of an older copy would undo a change. One another device changed meanwhile is loaded
 * again and moved from its current metadata. Resolves with the ids that moved.
 */
export async function moveToFolder(picked: Item[], to: Folder, onProgress?: (done: number, total: number) => void): Promise<{ moved: string[]; failed: number; notOwned: number }> {
  // a motion photo's video moves with it (docs/MOTION.md), so it never stays behind in the timeline of a locked photo;
  // the counts are of what was picked
  const pickedIds = new Set(picked.map((it) => it.id));
  const items = [...picked, ...picked.map((it) => libParts.get(it.id)).filter((v): v is Item => !!v && !pickedIds.has(v.id))];
  const notOwned = items.filter((it) => writable(it) && !ownedHere(it)).length;
  const todo = items.filter((it) => writable(it) && ownedHere(it));
  const moved: string[] = [], changed: Item[] = [];
  let failed = items.length - todo.length - notOwned, done = 0, next = 0, last: unknown;
  const move = async (it: Item, again: boolean) => {
    try {
      await writeMeta(it, withFolder(it.meta!, to));
      moved.push(it.id);
    } catch (e) {
      if (e instanceof MetaChanged && !again) changed.push(it);
      else { failed++; last = e; }
    }
  };
  const worker = async () => {
    while (next < todo.length) {
      await move(todo[next++], false);
      onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
  if (changed.length) {
    // changed on another device meanwhile: once more, from the metadata as it is now
    let fresh = new Map<string, Item>();
    try { fresh = new Map((await loadItems()).items.map((it) => [it.id, it])); } catch (e) { last = e; }
    for (const old of changed) {
      const it = fresh.get(old.id);
      if (it && writable(it) && ownedHere(it)) await move(it, true);
      else { failed++; last ??= new MetaChanged(); }
    }
  }
  if (!moved.length && last) throw last;
  return { moved: moved.filter((id) => pickedIds.has(id)), failed, notOwned };
}
/** Deletes exactly these trashed items permanently, in batches the server accepts. Emptying the trash passes the ids
 *  that are on screen, so an item trashed on another device in the meantime is not deleted unseen. */
export async function purgeTrash(ids: string[]): Promise<number> {
  let removed = 0;
  await inBatches(withMotion(ids, "both"), async (part) => { removed += (await api<{ removed: number }>("POST", "/api/trash/purge", { item_ids: part })).removed; });
  return removed;
}

/** Decrypt every segment into memory. Fine for photos; the streaming path for large files comes with video/ZIP. */
export async function fetchOriginal(it: Item, onProgress?: (done: number, total: number) => void): Promise<Blob> {
  if (it.noOriginal) throw new Error("This photo was shared without its original file.");
  const s = await getSodium();
  const src = srcOf(it);
  // a count that doesn't fit the size would end the loop early, and a short file would pass for the whole one
  if (!Number.isSafeInteger(it.size) || it.size < 0 || it.segment_count !== segmentCount(it.size)) throw new Error("This file failed verification.");
  const parts: BlobPart[] = [];
  let total = 0;
  for (let i = 0; i < it.segment_count; i++) {
    const ct = await fetchFile(src, `${src.files}/${it.id}/segments/${i}`);
    const plain = decryptSegment(s, it.itemKey!, it.id, i, it.segment_count, it.size, ct);
    total += plain.length;
    parts.push(plain as BlobPart);
    onProgress?.(i + 1, it.segment_count);
  }
  if (total !== it.size) throw new Error("This file failed verification.");
  // only ever saved or zipped, never shown: the stored type is not needed and not trusted
  return new Blob(parts, { type: "application/octet-stream" });
}

// ---- upload ----

/** Parts of one file that are in flight at the same time. */
export const SEGMENTS_IN_FLIGHT = 3;

interface Pending { id: string; wrapped: string }

/** An upload the person cancelled. */
export class Cancelled extends Error {
  constructor() { super("Cancelled."); }
}

/** Throws away what a cancelled upload already sent, and its note for resuming. Only while the account that started
 *  it is signed in: its notes went at sign-out, and the server would not let another account delete its parts. */
export async function discardUpload(f: File, owner: string): Promise<void> {
  if (mem.me?.user.id !== owner) return;
  const p = readPending(owner, f);
  savePending(owner, f, null);
  if (p) await api("DELETE", `/api/items/${p.id}`).catch(() => {});
}

/** An upload stopped because the account that started it signed out. */
export class SignedOut extends Error {
  constructor() { super("Stopped: you signed out."); }
}
/** Item ids are 32 lowercase hex characters; anything else from the server is refused before a key is bound to it. */
export const isItemId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{32}$/.test(id);

// the note is filed under the account that started the upload, never under whoever is signed in when it is written
const pendingKey = (owner: string, f: File) => `cf-upload:${owner}:${f.name}:${f.size}:${f.lastModified}`;
const readPending = (owner: string, f: File): Pending | null => {
  try {
    const p = JSON.parse(localStorage.getItem(pendingKey(owner, f)) ?? "null");
    return p && isItemId(p.id) && typeof p.wrapped === "string" ? p : null;
  } catch { return null; }
};
const savePending = (owner: string, f: File, p: Pending | null) => {
  try { p ? localStorage.setItem(pendingKey(owner, f), JSON.stringify(p)) : localStorage.removeItem(pendingKey(owner, f)); } catch { /* storage unavailable: resume across reloads is simply off */ }
};

/** What links an upload to another (docs/MOTION.md). */
export interface UploadLink {
  /** the video of a motion photo: the photo's id, written into its metadata (`motion_of`) */
  motionOf?: string;
  /** a Live Photo's MOV, uploaded with this photo (before it is finalized) */
  pair?: File;
  /** set by the upload: the paired MOV went up with the photo (else it is left for an upload of its own) */
  pairDone?: boolean;
  /** for `pair`: its metadata changed before it is sealed (a copy saved from a share, share/keep.ts), and what the
   *  photo's `motion` says it is ("pair" unless given: a motion photo's cut-out video is "file") */
  pairMeta?: (m: ItemMeta) => ItemMeta;
  pairFrom?: "file" | "pair";
  /** don't look for a motion photo's video in the file (a copy whose share left the video out) */
  noMotion?: boolean;
}

/** Looks for an Android motion photo's video in the file and uploads it as its own item, linked to the photo `id`;
 *  a Live Photo's MOV (`pair`) goes up the same way. Returns the photo's `motion` field, or undefined. */
async function uploadMotion(f: File, id: string, link: UploadLink | undefined, stop?: { cancelled: boolean }): Promise<ItemMeta["motion"]> {
  if (link?.pair) {
    const vid = await uploadFile(link.pair, () => {}, stop, { motionOf: id, ...(link.pairMeta ? { meta: link.pairMeta } : {}) });
    link.pairDone = true;
    return { id: vid, from: link.pairFrom ?? "pair" };
  }
  if (link?.noMotion) return undefined;
  const found = await findMotion(f.size, async (o, n) => new Uint8Array(await f.slice(o, o + n).arrayBuffer()));
  if (!found) return undefined;
  const video = new File([f.slice(found.offset, found.offset + found.length)], motionName(f.name), { type: "video/mp4", lastModified: f.lastModified });
  return { id: await uploadFile(video, () => {}, stop, { motionOf: id }), from: "file" };
}

/** For a file made here (edit/create.ts): its metadata changed before it is encrypted (the date and place of its
 *  sources, the locked folder), and no note to resume it after a reload (it is made again instead). With what links it
 *  to another upload (motion photos, UploadLink). */
export interface UploadOpts extends UploadLink { meta?: (m: ItemMeta) => ItemMeta; resume?: false }

/**
 * Encrypts a file in the browser and uploads it segment by segment. Safe to call again for the same
 * file after a failure or a reload: segments the server already has are skipped. A photo's moving part (an Android
 * motion photo's video, or the Live Photo MOV in `link.pair`) goes up as its own item first (docs/MOTION.md).
 */
export async function uploadFile(f: File, onProgress: (done: number, total: number) => void, stop?: { cancelled: boolean }, opts?: UploadOpts): Promise<string> {
  const s = await getSodium();
  const master = need();
  // bound to the session that started it: after a sign-out (and maybe someone else's sign-in in this tab) it stops.
  // A cancelled upload stops at the next part as well.
  const owner = mem.me!.user.id;
  const signedIn = () => {
    if (mem.me?.user.id !== owner || mem.masterKey !== master) throw new SignedOut();
  };
  const mine = () => {
    if (stop?.cancelled) throw new Cancelled();
    signedIn();
  };
  const kind = kindOf(f);
  const count = segmentCount(f.size);

  let id: string;
  let itemKey: Uint8Array;
  let wrapped: string;
  let received = new Set<number>();
  let hasThumb = false;

  const resumable = opts?.resume !== false;
  const prev = resumable ? readPending(owner, f) : null;
  let resumed = false;
  if (prev) {
    try {
      const st = await api<{ state: string; size: number; segment_count: number; received: number[]; has_thumb: boolean }>("GET", `/api/items/${prev.id}/upload`);
      if (st.state === "uploading" && st.size === f.size) {
        id = prev.id;
        wrapped = prev.wrapped;
        itemKey = unwrapItemKey(s, unb64(s, wrapped), master, id);
        received = new Set(st.received);
        hasThumb = st.has_thumb;
        resumed = true;
      }
    } catch { /* server forgot it: start over */ }
  }
  mine();
  if (!resumed) {
    id = (await api<{ id: string }>("POST", "/api/items", { kind, size: f.size, segment_count: count })).id;
    signedIn(); // the account may have changed while the server answered: then no note is written at all
    if (!isItemId(id)) throw new Error("The server sent an unexpected item id. The upload was stopped.");
    itemKey = newItemKey(s);
    wrapped = b64(s, wrapItemKey(s, itemKey, master, id));
    if (resumable) savePending(owner, f, { id, wrapped });
  }
  id = id!; itemKey = itemKey!; wrapped = wrapped!;
  try {

    // Thumbnails are made while the segments upload: the two do not depend on each other. A file the browser
    // cannot decode still uploads, just without a thumbnail.
    let dims: { width: number; height: number; duration?: number } | undefined;
    const thumbWork = (async () => {
      if ((kind !== "image" && kind !== "video") || hasThumb) return;
      try {
        const made = await thumbsInWorker(f);
        if (made) {
          dims = { width: made.width, height: made.height };
          mine();
          await Promise.all([putBytes(`/api/items/${id}/thumb`, encryptThumb(s, made.thumb, itemKey, id)), putBytes(`/api/items/${id}/preview`, encryptPreview(s, made.preview, itemKey, id))]);
          return;
        }
        const d = kind === "video" ? await decodeVideoFrame(f) : await decodeImage(f);
        dims = { width: d.width, height: d.height, duration: d.duration };
        const thumb = encryptThumb(s, await toJpeg(d, THUMB_PX, 0.82), itemKey, id);
        const preview = encryptPreview(s, await toJpeg(d, PREVIEW_PX, 0.85), itemKey, id);
        d.close();
        mine();
        await Promise.all([putBytes(`/api/items/${id}/thumb`, thumb), putBytes(`/api/items/${id}/preview`, preview)]);
      } catch (e) { console.warn("thumbnail failed:", e); }
    })();

    const total = f.size || 1;
    let done = received.size ? Math.min(f.size, received.size * SEG_PLAIN) : 0;
    onProgress(done, total);
    // a few segments in flight at once: one round trip per 4 MiB part is what limits a single stream
    const inflight = new Set<Promise<void>>();
    let failure: unknown;
    // the original's SHA-256 for the metadata (finding the same file again, docs/CRYPTO.md): from the parts as they are
    // read; the parts the server already has (a resumed upload) are read for it alone
    const hash = new Sha256();
    for (let i = 0; i < count && failure === undefined; i++) {
      const len = f.size === 0 ? 0 : segmentPlainLen(f.size, i);
      const plain = new Uint8Array(await f.slice(i * SEG_PLAIN, i * SEG_PLAIN + len).arrayBuffer());
      if (plain.length !== len) throw new Error("The file changed while it was being read.");
      hash.update(plain);
      if (received.has(i)) continue;
      mine();
      const ct = encryptSegment(s, itemKey, id, i, count, f.size, plain);
      if (ct.length !== cipherLen(len)) throw new Error("internal size error");
      const put: Promise<void> = putBytes(`/api/items/${id}/segments/${i}`, ct)
        .then(() => { done += len; onProgress(Math.min(done, total), total); }, (e) => { failure ??= e; })
        .finally(() => { inflight.delete(put); });
      inflight.add(put);
      if (inflight.size >= SEGMENTS_IN_FLIGHT) await Promise.race(inflight);
    }
    await Promise.all(inflight);
    await thumbWork;
    if (failure !== undefined) throw failure;
    let meta = await readMeta(f, dims);
    meta.sha256 = hash.hex();
    if (opts?.meta) meta = opts.meta(meta);
    if (opts?.motionOf && kind === "video") meta.motion_of = opts.motionOf;
    if (kind === "image") {
      // the moving part first, so the photo is finalized already naming it; if it fails, the photo goes up without
      try {
        const motion = await uploadMotion(f, id, opts, stop);
        if (motion) meta.motion = motion;
      } catch (e) {
        if (e instanceof Cancelled || e instanceof SignedOut) throw e;
        console.warn("motion part failed:", e);
      }
    }
    mine();
    await api("POST", `/api/items/${id}/finalize`, { wrapped_item_key: wrapped, meta_enc: b64(s, encryptMeta(s, meta, itemKey, id)) });
    savePending(owner, f, null);
    return id;
  } catch (e) {
    // a file made here isn't resumed: what went up is thrown away at once
    if (!resumable) api("DELETE", `/api/items/${id}`).catch(() => {});
    throw e;
  }
}

/**
 * Uploads that started but never finished (the tab was closed, reloaded or killed by the phone). Their parts stay
 * on the server for two days; choosing the same file again continues where it stopped.
 */
export function unfinishedUploads(): string[] {
  const prefix = `cf-upload:${mem.me!.user.id}:`;
  const out: string[] = [];
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length).split(":");
      if (rest.length >= 3) out.push(rest.slice(0, -2).join(":")); // the name may itself contain colons
    }
  } catch { /* storage unavailable */ }
  return out;
}

/** The person does not want to continue them: forget the local note (the server drops the parts after two days). */
export function forgetUnfinished() {
  const prefix = `cf-upload:${mem.me!.user.id}:`;
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(prefix)) localStorage.removeItem(k);
  } catch { /* storage unavailable */ }
}

/** Upload-resume entries hold file names in their keys, and which videos got a location (map/relocate.ts) item ids:
 *  forget them when the session ends. The metadata versions stay (forgetVersions); only this tab's copy of them goes. */
export function clearUploadMemory() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("cf-upload:") || k.startsWith("cf-relocated:")) localStorage.removeItem(k);
  } catch { /* storage unavailable */ }
  versions = null;
}

/** The metadata versions seen (item ids, numbers and digests) go only when the person signs out or deletes the
 *  account here: a lock or a session the server ended keeps them, or a server could make this browser forget which
 *  versions it saw just by ending the session, and then hand out older metadata as current. */
export function forgetVersions() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(MV)) localStorage.removeItem(k);
  } catch { /* storage unavailable */ }
  versions = null;
}
