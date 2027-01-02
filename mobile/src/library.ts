// The person's library: the server's list, decrypted on the phone. Previews are decrypted into memory only (data: URIs,
// memory cache); the grid's thumbnails are fetched, decrypted and shown natively (Thumbs.kt), which gets the item keys
// while the library is unlocked. Nothing decrypted is written to storage.
//
// For a fast start the app keeps the server's own ciphertext in its cache folder: the item list (wrapped keys,
// encrypted names) and the encrypted thumbnails and previews. They open only with the master key, which exists in
// memory only, so a cached copy reveals no more than the server's copy does. Sign-out removes it.
import { Directory, File, Paths } from "expo-file-system";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { accountKeyPair, decryptMeta, decryptPreview, decryptThumb, encryptMeta, kemKeyPair, unwrapAnyItemKey, type KemPair, type KeyPair } from "@crypto/item";
import { SEALED_V2, SEALED_V3, serverHasKem } from "./crypto/sealed3";
/** The first byte of an item key wrapped with the master key (@crypto/wrap): only the owner's own devices make one. */
const WRAPPED_V1 = 1;
import { kickRewrap, noteSealedV2, noteSealedV3 } from "./rewrap";
import { normEmail } from "@crypto/account";
import N from "../modules/cf-native/src/CfNativeModule";
import { api, csrfToken, getBytes, postForBytes, server } from "./api";
import { onOwnSignOut, onWipe, session, type Me } from "./session";
import { currentUnlock, type Unlock } from "./unlock";
import { matchable } from "./ownUploads";
import { t } from "./i18n";
import { ThumbBatcher } from "@shared/thumbbatch";
import { kindOf } from "@shared/kind";
import { ListSync, type Page } from "@shared/sync";
import { normEdit, normOrig, pictureKey, type Edit, type Orig } from "@edit/edit";
import { SHA256_HEX } from "@crypto/sha256";
import { isTime, sizeMatches } from "./itemChecks";
import { HighWater, KEEP_VERSIONS, metaDigest, metaVersion, versionStoreId } from "@crypto/metaVersion";
import { asLocked, isLocked, normFolders, splitLocked } from "@edit/folders";
import { normCreatedIn, type Created } from "@edit/create";
import { linkParts, setTrashParts } from "./motionParts";

export interface ItemMeta {
  name: string; mime: string; size: number; lastModified: number; capture_ts: number;
  width?: number; height?: number; duration?: number; make?: string; model?: string; gps?: { lat: number; lon: number };
  /** videos: the file was read for its location at upload (web/src/media.ts); older ones lack it */
  gps_read?: true;
  /** turned and cropped (@edit/edit); the encrypted original stays as it was */
  edit?: Edit;
  /** the date and place before the person changed them */
  orig?: Orig;
  /** SHA-256 of the original file, 64 lowercase hex characters (newer uploads only; docs/CRYPTO.md) */
  sha256?: string;
  /** the metadata's version, raised by every change of it (@crypto/metaVersion); none: 0 */
  mv?: number;
  /** in the archive or the locked folder (@edit/folders); only `true` counts, written inside the encrypted metadata */
  archived?: true;
  locked?: true;
  /** a collage or animation made from other items on a device (@edit/create): what kind, and the source ids */
  created?: Created;
  /** a motion photo's or Live Photo's video, its own item (docs/MOTION.md); checked where used (@motion/link motionRef) */
  motion?: { id: string; from: "file" | "pair" };
  /** the video of a motion photo: the photo's item id (@motion/link motionOf) */
  motion_of?: string;
}

/** Decrypted metadata comes from whichever client (or, for a key sealed to the account's public key, whoever) wrote it:
 *  the fields the app relies on get the expected type, as in the web app (web/src/items.ts wellFormed); what isn't an
 *  object at all marks the item unreadable. What an edit says is checked like the rest: what doesn't make sense is
 *  dropped, not trusted. */
export function checkedMeta(m: ItemMeta, createdAt = 0): ItemMeta {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("bad metadata");
  if (typeof m.name !== "string") m.name = "item";
  if (typeof m.mime !== "string") m.mime = "";
  // a date must also be one a Date can hold (±8.64e15 ms), or formatting it throws and takes the timeline with it
  if (!isTime(m.capture_ts)) m.capture_ts = isTime(m.lastModified) ? m.lastModified : createdAt * 1000;
  m.capture_ts = Math.round(m.capture_ts);
  const edit = normEdit(m.edit), orig = normOrig(m.orig);
  if (edit) m.edit = edit; else delete m.edit;
  if (orig) m.orig = orig; else delete m.orig;
  if (m.sha256 !== undefined && !(typeof m.sha256 === "string" && SHA256_HEX.test(m.sha256))) delete m.sha256;
  if (m.mv !== undefined && metaVersion(m) !== m.mv) delete m.mv;
  normFolders(m);
  normCreatedIn(m);
  return m;
}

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
  /** the wrapped item key as the server handed it out (base64): whether this phone made it (ownUploads.ts) */
  wrapped?: string;
  /** Decryption or verification failed: never shown, the screen says so. */
  broken?: boolean;
  /** The server gave an older version of the metadata than this phone saw before, or another copy at the version seen
   *  (@crypto/metaVersion), and the newer one isn't known here any more: handled as a locked item (@edit/folders
   *  asLocked), never changed here, and never shared or saved as the original by default (outbox.ts). */
  stale?: boolean;
  /** Which sealed copy of the metadata `meta` is (@crypto/metaVersion metaDigest): a change names it as its base. */
  base?: string;
  /** in the trash: when it was moved there and when the server deletes it permanently (seconds) */
  trashed_at?: number;
  purge_at?: number;
  favorite?: boolean;
  /** a photo of a shared album (shareItems.ts): its key opened with the share's key, its metadata the shared copy
   *  (no place unless the person adding included places), its files under /api/shares/{id}/items/…; the original
   *  only where `orig` (else members get the preview) */
  share?: SharedFrom;
}

export interface SharedFrom { id: string; orig: boolean; addedBy: string; addedAt: number; own: boolean; metaEnc: string }

export { itemBase, isItemId } from "./itemPath";
import { itemBase, isItemId } from "./itemPath";

// what was decrypted already, by id: the server's list after the cached one (and every reload after an upload)
// decrypts only what is new or changed instead of the whole library again; dropped at every lock and sign-out
let known = new Map<string, { w: string; m: string; d: string; master: Uint8Array; key?: Uint8Array; meta?: ItemMeta }>();

// the highest metadata version seen of each item (@crypto/metaVersion), per account, in the app's private files (item
// ids, numbers and digests only); kept across locks and sessions the server ended, deleted only when the person signs
// out, deletes the account or leaves the server here (onOwnSignOut). Named by the account's public key as computed from
// the private key the master key opens (versionStoreId, as the web app does), not by the user id the server reports:
// a server can't point the phone at an empty record and have it accept older metadata again.
const VERSIONS = () => new Directory(Paths.document, "cf-mv");
/** An account id as a file name: the server sends it, so only the same safe form as the cache folder's (userDir). */
export const SAFE_ID = /^[0-9A-Za-z_-]{1,64}$/;
let versions: { owner: string; master: Uint8Array; hw: HighWater } | null = null;
const readVersions = (f: File): unknown => {
  try { return f.exists ? JSON.parse(f.textSync()) : null; } catch { return null; } // unreadable: started anew
};
function highWater(master: Uint8Array, me: Me, pair: () => KeyPair): HighWater {
  if (versions?.master === master) return versions.hw;
  const owner = versionStoreId(pair().pk);
  if (versions?.owner === owner) {
    versions = { ...versions, master };
    return versions.hw;
  }
  const f = new File(VERSIONS(), `${owner}.json`);
  const hw = new HighWater((e) => {
    try { VERSIONS().create({ intermediates: true, idempotent: true }); f.write(JSON.stringify(e)); } catch { /* this run only */ }
  }, readVersions(f), KEEP_VERSIONS);
  // the record from before it was named this way, under the user id: taken in (it can only add versions) and left as
  // it is (the person's own sign-out deletes the whole folder)
  const id = me.user.id;
  if (SAFE_ID.test(id) && id !== owner) {
    try {
      const old = new File(VERSIONS(), `${id}.json`);
      if (old.exists && hw.merge(readVersions(old))) hw.flush();
    } catch { /* tried again at the next unlock */ }
  }
  versions = { owner, master, hw };
  return hw;
}

function decrypt(s: Sodium, master: Uint8Array, pair: () => KeyPair, kem: () => KemPair, x: any, hw?: HighWater, rewrap = false): Item {
  // the kind comes from the metadata only (@shared/kind); until then, and for a broken item, none
  const it: Item = { id: x.id, kind: "other", size: x.size, segment_count: x.segment_count, created_at: x.created_at, has_thumb: x.has_thumb, has_preview: x.has_preview, trashed_at: x.trashed_at, purge_at: x.purge_at, favorite: !!x.favorite, wrapped: x.wrapped_item_key };
  const k = known.get(x.id);
  // the same copy as decrypted before, and still not older than the newest seen here (this phone's own write since
  // raised it: the copy from before is then checked below and handled as any older copy)
  if (k && k.master === master && k.w === x.wrapped_item_key && k.m === x.meta_enc && k.key && k.meta && sizeMatches(k.meta, x.size, x.segment_count) && (!hw || hw.accepts(x.id, metaVersion(k.meta), k.d))) {
    it.itemKey = k.key; it.meta = k.meta; it.kind = kindOf(k.meta); it.base = k.d;
    return it;
  }
  try {
    // the id goes into the paths of its files: only one of the server's own form
    if (!isItemId(x.id)) throw new Error("bad item id");
    it.base = metaDigest(x.meta_enc);
    const wrapped = unb64(s, x.wrapped_item_key);
    it.itemKey = unwrapAnyItemKey(s, wrapped, master, pair, x.id, kem);
    it.meta = checkedMeta(decryptMeta<ItemMeta>(s, unb64(s, x.meta_enc), it.itemKey, x.id), x.created_at);
    // the size and the number of segments are the server's plain record: both must match what the metadata says
    if (!sizeMatches(it.meta, it.size, it.segment_count)) throw new Error("size mismatch");
    // sealed to X25519 alone, and the key opened the metadata: moved off X25519 (rewrap.ts) where the server can, under
    // the master key if this phone uploaded it, else sealed again to the X-Wing key
    // sealed as version 3 by this phone's own background backup: under the master key too (rewrap.ts checks it is)
    if (rewrap && wrapped[0] === SEALED_V2) noteSealedV2(x.id, x.wrapped_item_key, it.itemKey, x.created_at);
    else if (rewrap && wrapped[0] === SEALED_V3) noteSealedV3(x.id, x.wrapped_item_key, it.itemKey, x.created_at);
    it.kind = kindOf(it.meta);
    // an item whose key is only sealed to a public key may have been added by anyone holding it: its entry is one of
    // those that make room in the version store (@crypto/metaVersion), so such items can't crowd out the rest
    if (hw && !hw.check(x.id, metaVersion(it.meta), it.base, wrapped[0] !== WRAPPED_V1)) {
      // an older version of the metadata than seen before, or another copy at the version seen: the server handed out
      // a copy it kept (a removed place back, an edit undone, out of the locked folder) or one made from an older copy.
      // The one decrypted since the last lock stays; without it the item is stale (handled as locked, never changed).
      const keep = !!k?.meta && !!k.key && k.master === master && hw.accepts(x.id, metaVersion(k.meta), k.d);
      console.warn(`Cipherfilm: the server sent metadata for item ${x.id} that isn't the newest seen here (version ${metaVersion(it.meta)}, seen ${hw.highest(x.id)}); ${keep ? "keeping the newer one" : "marked stale"}.`);
      if (keep) { it.meta = k!.meta; it.itemKey = k!.key; it.wrapped = k!.w; it.kind = kindOf(k!.meta!); it.base = k!.d; }
      else { it.stale = true; forgetPictures(x.id); } // nothing of it stays on this phone, as for a locked item
      return it;
    }
    // turned or cropped on some device since: the pictures kept here are the old ones; moved into the locked folder
    // (here or on another device): nothing of it stays on this phone (lockedFolder.ts)
    if (k?.meta && (pictureKey(x.id, k.meta) !== pictureKey(x.id, it.meta) || (isLocked(it.meta) && !isLocked(k.meta)))) forgetPictures(x.id);
    known.set(x.id, { w: x.wrapped_item_key, m: x.meta_enc, d: it.base, master, key: it.itemKey, meta: it.meta });
  } catch {
    // shown as a plain tile, never trusted: nothing of what was opened stays with it
    it.itemKey?.fill(0);
    delete it.itemKey; delete it.meta;
    it.broken = true;
  }
  return it;
}

export const when = (it: Item) => it.meta?.capture_ts ?? it.created_at * 1000;

// ---- the encrypted copy on this phone ----

const ID = /^[0-9a-f]{32}$/;
const ROOT = () => new Directory(Paths.cache, "cf-ct");
function userDir(): Directory | null {
  const id = session().me?.user.id;
  return id && /^[0-9A-Za-z_-]{1,64}$/.test(id) ? new Directory(ROOT(), id) : null;
}
async function keep(f: File, bytes: Uint8Array | string) {
  try {
    f.parentDirectory.create({ intermediates: true, idempotent: true });
    await f.write(bytes);
  } catch { /* only a cache */ }
}

let sodium: Sodium | undefined;

/** Decrypts records (only what is new or changed: known); the sodium instance is loaded before (loadLibrary). */
function decryptSome(raw: any[]): Item[] {
  const s = sodium!;
  const { masterKey: master, me } = session();
  if (!master || !me) throw new Error(t("Unlock your library first."));
  // photos from the background backup carry keys sealed to the account's key pair; it is opened only if needed
  let kp: KeyPair | undefined;
  const pair = () => (kp ??= accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email)));
  // and those of the version 3 kind to the X-Wing pair, computed from the master key, also only if needed
  let xw: KemPair | undefined;
  const kem = () => (xw ??= kemKeyPair(s, master));
  const hw = highWater(master, me, pair);
  // only a server that knows version 3 (its bundle has kem_pubkey) has POST /api/items/{id}/rewrap
  const rewrap = serverHasKem(me);
  const out = raw.map((x) => decrypt(s, master, pair, kem, x, hw, rewrap)).sort(newest);
  hw.flush();
  if (kp) s.memzero(kp.sk);
  if (xw) s.memzero(xw.sk);
  if (rewrap) kickRewrap(rewrapped);
  giveThumbKeys(out);
  return out;
}

async function decryptAll(raw: any[]): Promise<Item[]> {
  sodium = await getSodium();
  return decryptSome(raw);
}

const newest = (a: Item, b: Item) => when(b) - when(a);

/** The native thumbnails get the keys of what has one (it keeps only their thumbnail subkeys, until the next lock).
 *  Never those of locked items: without a key the native side can't fetch, decrypt, prefetch or keep their thumbnails
 *  (Thumbs.kt keeps only verified ciphertext, which it can't verify then); the locked folder decrypts its own thumbnails
 *  in JavaScript, into memory only (lockedFolder.ts). */
function giveThumbKeys(items: Item[]) {
  const dir = userDir();
  N.thumbsSetup(server(), csrfToken(), dir?.uri ?? null);
  const withThumb = items.filter((it) => it.itemKey?.length === 32 && it.has_thumb && ID.test(it.id) && !asLocked(it));
  const keys = new Uint8Array(withThumb.length * 32);
  withThumb.forEach((it, i) => keys.set(it.itemKey!, i * 32));
  N.thumbKeys(withThumb.map((it) => it.id), keys);
  keys.fill(0);
}

// ---- the lists, kept current with ?since (sync.ts): after the first whole list, a live update fetches and decrypts
// only what changed ----

// the server's records of the library as last loaded, by id: what list.json keeps, with the cursor they are current to
let records = new Map<string, any>();
let dirty = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const endless = () => t("The server's list doesn't end.");
const library = new ListSync<Item>({
  path: "/api/items", get: (p) => api<Page>("GET", p), decrypt: decryptSome, order: newest, endless,
  onPage: (raw, removed, full) => {
    if (full) records = new Map();
    for (const id of removed) records.delete(id);
    for (const x of raw) records.set(x.id, x);
    dirty ||= full || raw.length > 0 || removed.length > 0;
  },
});
const trash = new ListSync<Item>({
  path: "/api/trash", get: (p) => api<Page>("GET", p), decrypt: decryptSome,
  order: (a, b) => (b.trashed_at ?? 0) - (a.trashed_at ?? 0), endless,
});

/** Drops both lists and their cursors (every lock and sign-out, and with the list on screen): the item keys they share
 *  with it are zeroed then. */
export function forgetLists() {
  library.forget(); trash.forget();
  records = new Map(); dirty = false;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

/** list.json: the records and the cursor they belong to, written together so the next start asks only for what
 *  changed after them. After a whole list at once; after changes at most every few seconds (a backup of hundreds of
 *  photos pings every second or two, and the file holds the whole library). */
function saveList(now: boolean) {
  if (!dirty) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const write = () => {
    saveTimer = null;
    const dir = userDir();
    if (!dir || !dirty) return;
    dirty = false;
    keep(new File(dir, "list.json"), JSON.stringify({ cursor: library.at, wholeAt: library.wholeAt, items: [...records.values()] })).catch(() => {});
  };
  if (now) write(); else saveTimer = setTimeout(write, 5000);
}

/** The trash, newest first; the server deletes each item permanently at its purge_at. Never with locked items: the
 *  locked folder deletes them permanently itself (lockedFolder.ts), the trash screen doesn't show them. */
export async function loadTrash(): Promise<{ items: Item[]; retentionDays: number }> {
  sodium = await getSodium();
  const r = await trash.load();
  // a motion photo's linked video is left out and kept for its photo: restore and delete take it along (motionParts.ts)
  const { shown, parts } = linkParts(r.items);
  setTrashParts(parts);
  return { items: splitLocked(shown).open, retentionDays: (r.extra.retention_days as number) ?? 30 };
}

/** The whole library, newest capture first; after the first load only what changed. The same array comes back when
 *  nothing changed. */
export async function loadLibrary(): Promise<Item[]> {
  if (!session().masterKey) throw new Error(t("Unlock your library first."));
  sodium = await getSodium();
  const r = await library.load();
  saveList(r.full);
  return r.items;
}

/** The list as it was last loaded, shown at once while the current one loads; with its cursor, the load after it
 *  fetches only what changed since. */
export async function loadCachedLibrary(): Promise<Item[] | null> {
  const dir = userDir();
  const f = dir && new File(dir, "list.json");
  if (!f?.exists) return null;
  try {
    const kept = JSON.parse(await f.text());
    // before incremental lists the file held only the records
    const raw: any[] = Array.isArray(kept) ? kept : kept.items;
    const cursor = !Array.isArray(kept) && typeof kept.cursor === "string" ? kept.cursor : undefined;
    const wholeAt = !Array.isArray(kept) && typeof kept.wholeAt === "number" ? kept.wholeAt : 0;
    const items = await decryptAll(raw);
    if (!library.current) {
      records = new Map(raw.map((x) => [x.id, x]));
      library.seed(items, cursor, wholeAt);
    }
    return items;
  } catch { return null; }
}

/** The search index's copies in the same folder (search/engine.ts): the server's entries per model family
 *  (index-<family>.json) and the opened index (index-<family>.bin). Left alone here: the indexing phone still reads
 *  MobileCLIP's entries from before for their faces until it has made the new ones (search/engine.ts deletes them). */
const SEARCH_COPY = /^index-[a-z0-9][a-z0-9._-]{0,63}\.(json|bin)$/;

/** Drops cached images of items that are gone, and all but the newest previews. Only images: the list and the search
 *  index's copies stay (deleting those made every start fetch and open the whole index again). */
export function pruneCache(ids: Set<string>) {
  const dir = userDir();
  if (!dir?.exists) return;
  const previews: File[] = [];
  try {
    for (const f of dir.list()) {
      if (!(f instanceof File) || f.name === "list.json" || SEARCH_COPY.test(f.name)) continue;
      const m = /^(thumb|preview)-([0-9a-f]{32})$/.exec(f.name);
      if (!m || !ids.has(m[2])) f.delete();
      else if (m[1] === "preview") previews.push(f);
    }
    previews.sort((a, b) => (b.modificationTime ?? 0) - (a.modificationTime ?? 0)).slice(300).forEach((f) => f.delete());
  } catch { /* only a cache */ }
}

// ---- images ----

class Lru {
  private m = new Map<string, string>();
  constructor(private max: number) {}
  get(k: string) {
    const v = this.m.get(k);
    if (v !== undefined) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: string, v: string) {
    this.m.set(k, v);
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
  }
  clear() { this.m.clear(); }
  /** every entry of one item, whatever picture version */
  forget(id: string) { for (const k of [...this.m.keys()]) if (k === id || k.startsWith(id + ".")) this.m.delete(k); }
}

const previews = new Lru(12);

/** The thumbnail and preview of an item were made anew (an edit): the copies kept here go, on disk, in memory and in
 *  the native thumbnails, and the screens showing them load the new ones. */
export function forgetPictures(id: string) {
  previews.forget(id);
  const dir = userDir();
  if (dir && ID.test(id)) for (const kind of ["thumb", "preview"]) try { const f = new File(dir, `${kind}-${id}`); if (f.exists) f.delete(); } catch { /* only a cache */ }
  try { N.thumbsForget([id]); } catch { /* its bitmaps go at the next lock */ }
}
const inflight = new Map<string, Promise<string>>();

// Downloads run a dozen at a time, newest request first; one nobody wants any more by its turn is skipped.
let active = 0;
const waiters: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>, wanted: () => boolean): Promise<T> {
  if (active >= 12) await new Promise<void>((r) => waiters.push(r));
  if (!wanted()) { waiters.pop()?.(); throw new Error("cancelled"); }
  active++;
  try { return await fn(); } finally { active--; waiters.pop()?.(); }
}

// thumbnails for search go out many to a request; one at a time against an older server (the grid's: Thumbs.kt)
const batcher = new ThumbBatcher((ids) => postForBytes("/api/items/thumbs", { item_ids: ids }), (id, wanted) => limited(() => getBytes(`/api/items/${id}/thumb`), wanted));
// a shared album's thumbnails, the same way through the share (shareItems.ts); dropped at every lock
let shareBatchers = new Map<string, ThumbBatcher>();
function thumbsOf(it: Item): ThumbBatcher {
  if (!it.share) return batcher;
  const sid = it.share.id;
  let b = shareBatchers.get(sid);
  if (!b) {
    b = new ThumbBatcher((ids) => postForBytes(`/api/shares/${sid}/thumbs`, { item_ids: ids }), (id, wanted) => limited(() => getBytes(itemBase({ id, share: it.share }) + "/thumb"), wanted));
    shareBatchers.set(sid, b);
  }
  return b;
}

/** The decrypted JPEG of a thumbnail or preview (the caller zeroes it); the verified ciphertext is kept in the cache,
 *  except for locked items: theirs is neither read from nor written to it (nothing of the locked folder on disk). */
async function plainBytes(kind: "thumb" | "preview", it: Item, wanted: () => boolean): Promise<Uint8Array> {
  const s = await getSodium();
  const open = (ct: Uint8Array) => {
    if (!session().masterKey) throw new Error(t("Unlock your library first."));
    return (kind === "thumb" ? decryptThumb : decryptPreview)(s, ct, it.itemKey!, it.id);
  };
  const dir = userDir();
  // a shared album's photos aren't kept on this phone (the cache folder holds the library's own)
  const f = dir && ID.test(it.id) && !asLocked(it) && !it.share ? new File(dir, `${kind}-${it.id}`) : null;
  if (f?.exists) {
    try { return open(await f.bytes()); } catch { if (session().masterKey) try { f.delete(); } catch { /* damaged copy, fetched again */ } }
  }
  const ct = kind === "thumb" ? await thumbsOf(it).get(it.id, wanted) : await limited(() => getBytes(`${itemBase(it)}/preview`), wanted);
  const plain = open(ct); // only verified ciphertext is kept
  if (f) await keep(f, ct);
  return plain;
}

/** For search: the best image the server has of an item, decrypted, without filling the display caches. */
export function imageBytes(it: Item): Promise<Uint8Array> {
  if (!it.itemKey) return Promise.reject(new Error("no key"));
  return plainBytes(it.has_preview ? "preview" : "thumb", it, () => true);
}
export const thumbBytes = (it: Item) => (it.itemKey && it.has_thumb ? plainBytes("thumb", it, () => true) : Promise.reject(new Error("no thumbnail")));

/** The viewer's sharp picture, as a data: URI; the newest dozen stay in memory (not those of locked items: the viewer
 *  page that shows one holds the only copy, gone with it). */
export function previewUri(it: Item): Promise<string> {
  const key = pictureKey(it.id, it.meta) + (it.share ? `@${it.share.id}` : ""); // a new version after an edit
  const keep = !asLocked(it);
  const hit = keep ? previews.get(key) : undefined;
  if (hit) return Promise.resolve(hit);
  let p = inflight.get(key);
  if (!p) {
    p = (async () => {
      const plain = await plainBytes("preview", it, () => true);
      const uri = "data:image/jpeg;base64," + N.base64(plain);
      plain.fill(0);
      if (!session().masterKey) throw new Error(t("Unlock your library first.")); // locked while this was loading
      if (keep) previews.set(key, uri);
      return uri;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** The locked and stale items whose thumbnails were fetched ahead since the app started (ids only, never their
 *  thumbnails); the open ones' stay in the encrypted cache, which lasts over locks too. */
let ahead = new Set<string>();

/** The newest thumbnails not yet on this phone, fetched ahead after the library loads (after what is on screen).
 *  Chosen from the whole list (pass it unsplit), whatever folder each item is in, so which ones are asked for doesn't
 *  tell the server which items are locked: the open ones natively, into the encrypted cache; a locked or stale one's is
 *  fetched the same way but dropped unopened (nothing of the locked folder on this phone), once per app start. */
export function prefetchThumbs(items: Item[]) {
  const want = items.filter((it) => it.has_thumb && !it.broken && it.itemKey && ID.test(it.id)).slice(0, 400);
  N.thumbsPrefetch(want.filter((it) => !asLocked(it)).map((it) => it.id));
  for (const it of want) {
    if (!asLocked(it) || ahead.has(it.id)) continue;
    ahead.add(it.id);
    batcher.get(it.id, () => !!session().masterKey).then((ct) => ct.fill(0), () => ahead.delete(it.id));
  }
}
export function clearImages() { previews.clear(); inflight.clear(); shareBatchers = new Map(); N.thumbsClearImages(); }

/** The item's metadata changed on another device after the copy here was decrypted: the change was not written. */
export class MetaChanged extends Error {
  constructor() { super(t("This item was changed on another device meanwhile. Open it again to change the current version.")); }
}

/** Whether an item's metadata may be changed here: readable, and its newest metadata known (not stale). */
export const writable = (it: Item) => !it.broken && !it.stale && !!it.meta && !!it.itemKey;

/** Who could have made the item's key: only for this phone's own uploads (ownUploads.ts) and items whose key is wrapped
 *  with the master key is a change written. One whose key is only sealed to the public key may have been added by the
 *  server itself (or anyone with the public key), with a key it knows: what the person chose (a date, a place, a crop,
 *  the archive or the locked folder) would reach it. */
export async function ownedHere(it: Item): Promise<boolean> {
  const id = session().me?.user.id;
  return (await matchable(id, [it])).length === 1;
}
export const NOT_OWNED = () => t("This phone can't confirm that you added this item, so it doesn't change it here. Change it on the device that uploaded it.");

/**
 * Writes `meta` as the next version of an item's metadata (@crypto/metaVersion), sealed with the item key, made from
 * the copy decrypted here: the request names that copy (`base`), and the server refuses it (MetaChanged) when another
 * device changed the item meanwhile, instead of writing over that change. Never for a stale or unreadable item:
 * writing on top of an older copy would undo a change on every device. The caller reloads the library afterwards.
 */
export async function writeMeta(it: Item, meta: ItemMeta, u: Unlock = currentUnlock()): Promise<void> {
  u.check(it.itemKey); // an Item held across a lock (and an unlock after it) has its key zeroed: never sealed with that
  if (!writable(it)) throw new Error(t("This item's newest details aren't known on this phone. Reload the library and try again."));
  if (!(await ownedHere(it))) throw new Error(NOT_OWNED());
  const s = await getSodium();
  u.check(it.itemKey); // as it is after the waits (locked meanwhile: nothing written)
  const { masterKey: master, me: now } = u;
  let kp: KeyPair | undefined;
  const hw = highWater(master, now, () => (kp ??= accountKeyPair(s, unb64(s, now.wrapped_privkey), master, normEmail(now.user.email))));
  if (kp) s.memzero(kp.sk);
  // a higher version than any seen here: no device goes back to an older copy the server kept
  const next: ItemMeta = { ...meta, mv: Math.max(metaVersion(meta), metaVersion(it.meta), hw.highest(it.id)) + 1 };
  const enc = b64(s, encryptMeta(s, next, it.itemKey!, it.id));
  const put = (base?: string) => api("PUT", `/api/items/${it.id}/meta`, base ? { meta_enc: enc, base } : { meta_enc: enc });
  try {
    await put(it.base).catch((e) => {
      // a server from before bases refuses the unknown field: written as before (base names only what the server has)
      if (it.base && (e as { status?: unknown } | null)?.status === 400) return put();
      throw e;
    });
  } catch (e) {
    if ((e as { status?: unknown } | null)?.status === 409) throw new MetaChanged();
    throw e;
  }
  hw.wrote(it.id, next.mv!, metaDigest(enc));
  hw.flush();
  // the item's shared copies follow (docs/SHARING.md section 3.6); a failure is repaired at the next unlock
  if (session().me && "sig_pubkey" in session().me!) {
    const key = it.itemKey!.slice();
    const prev = it.meta;
    void import("./sharesUpkeep").then((m) => m.ownMetaChanged(it.id, next, key, prev)).catch(() => {}).finally(() => key.fill(0));
  }
}

/** An item key moved from version 2 (rewrap.ts): the records kept here (list.json) and the item in memory carry the
 *  new wrapped key, so it isn't moved again at the next start. A version 1 one (this phone's own upload) counts at once
 *  as made by the owner's devices (ownUploads.ts matchable), as it did as this phone's own upload; a version 3 one is
 *  sealed to a public key as before and counts as nothing more than it did. */
export function rewrapped(id: string, wrapped: string) {
  const r = records.get(id);
  if (r) { records.set(id, { ...r, wrapped_item_key: wrapped }); dirty = true; saveList(false); }
  const k = known.get(id);
  if (k) k.w = wrapped;
  for (const list of [library.current, trash.current]) {
    const it = list?.find((i) => i.id === id);
    if (it) it.wrapped = wrapped;
  }
}

onWipe(() => { known = new Map(); forgetLists(); });

onWipe((how) => {
  clearImages();
  N.forgetThumbs(); // thumbnail keys and bitmaps
  N.forgetVideos(); // video keys and decrypted segments
  if (how === "ended") try { const r = ROOT(); if (r.exists) r.delete(); } catch { /* best effort */ }
  // the versions' file stays: a session the server ended is not the person's sign-out (onOwnSignOut)
  if (how === "ended") { versions = null; ahead = new Set(); }
});
onOwnSignOut(() => {
  versions = null;
  try { const v = VERSIONS(); if (v.exists) v.delete(); } catch { /* best effort */ }
});
