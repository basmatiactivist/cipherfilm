// What an item's record must be before either app shows it (web/src/items.ts, shares/photos.ts; mobile/src/library.ts,
// shareItems.ts: @shared/record). The metadata is decrypted and authenticated, but it comes from whichever client
// wrote it (or, for a key sealed to the account's public key, whoever): the fields the apps rely on get the expected
// type, an unexpected one is replaced or dropped, not trusted, and what isn't an object at all marks the item
// unreadable. The server's plain record (size, number of segments) must agree with the metadata, and the kind comes
// from the metadata only (kind.ts).
import { segmentCount } from "../crypto/file";
import { metaDigest, metaVersion } from "../crypto/metaVersion";
import { SHA256_HEX } from "../crypto/sha256";
import { decryptSharedMeta, unwrapShareItemKey, type SharedMeta } from "../crypto/share";
import { unb64, type Sodium } from "../crypto/sodium";
import { normEdit, normOrig } from "../edit/edit";
import { normFolders } from "../edit/folders";
import { normCreatedIn } from "../edit/create";
import { motionOf, motionRef } from "../motion/link";
import { kindOf } from "./kind";
import { isHexId } from "./ids";

/** The metadata fields these checks read; each app's ItemMeta has them. */
export interface RecordMeta {
  name: string; mime: string; size: number; lastModified: number; capture_ts: number;
  width?: number; height?: number; duration?: number; gps?: { lat: number; lon: number };
  edit?: unknown; orig?: unknown; sha256?: string; mv?: number; motion?: { id: string; from: "file" | "pair" }; motion_of?: string;
}

/** How an app keeps times: the phone keeps whole milliseconds (it rounds what it reads; WHOLE_MS). */
export interface RecordOptions { wholeMs?: boolean }
export const WHOLE_MS: RecordOptions = { wholeMs: true };

/** An item id as the server makes them (32 lowercase hex): checked before the id goes anywhere (a path, a key's AD). */
export const isItemId = isHexId;

/** A time a Date can hold (±8.64e15 ms): formatting any other throws and takes the timeline with it. */
export const isTime = (t: unknown): t is number => Number.isFinite(t) && Math.abs(t as number) <= 8.64e15;

/** The size the server lists must be the metadata's, and its number of segments the one that size makes
 *  (crypto/file.ts). A mismatch marks the item broken. */
export const sizeMatches = (meta: { size: number }, size: unknown, segments: unknown): boolean =>
  meta.size === size && segments === segmentCount(meta.size);

const captureOf = (m: { capture_ts?: unknown; lastModified?: unknown }, createdAt: number, o: RecordOptions): number => {
  const t = isTime(m.capture_ts) ? m.capture_ts : isTime(m.lastModified) ? m.lastModified : createdAt * 1000;
  return o.wholeMs ? Math.round(t) : t;
};

/** The library's metadata of an item, checked in place (see the top). */
export function wellFormed<M extends RecordMeta>(m: M, createdAt = 0, o: RecordOptions = {}): M {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("bad metadata");
  if (typeof m.name !== "string") m.name = "item";
  if (typeof m.mime !== "string") m.mime = "";
  m.capture_ts = captureOf(m, createdAt, o);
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

/** A shared album's copy of an item's metadata (crypto/share.ts sharedMetaOf, an allow-list) as an item's: only the
 *  allowed fields, each of the expected type, then checked as the library's is. */
export function sharedItemMeta<M extends RecordMeta>(m: SharedMeta, createdAt = 0, o: RecordOptions = {}): M {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("bad metadata");
  const out: RecordMeta = {
    name: typeof m.name === "string" ? m.name.slice(0, 255) : "item", mime: typeof m.mime === "string" ? m.mime : "",
    size: Number.isFinite(m.size) ? m.size : 0, lastModified: isTime(m.lastModified) ? m.lastModified : 0,
    capture_ts: captureOf(m, createdAt, o),
  };
  for (const f of ["width", "height", "duration"] as const) if (Number.isFinite(m[f])) out[f] = m[f];
  if (m.gps && Number.isFinite(m.gps.lat) && Number.isFinite(m.gps.lon)) out.gps = { lat: m.gps.lat, lon: m.gps.lon };
  if (m.edit !== undefined) out.edit = m.edit;
  if (m.mv !== undefined) out.mv = m.mv;
  // the link between a motion photo and its video (docs/MOTION.md), in the checked forms only
  const motion = motionRef(m), of = motionOf(m);
  if (motion) out.motion = motion;
  if (of) out.motion_of = of;
  return wellFormed(out as M, createdAt, o);
}

/** The server's plain record against the metadata: throws when the size or the number of segments doesn't match;
 *  else the item's kind, from the metadata. */
export function checkRecord(r: { size: unknown; segment_count: unknown }, meta: { size: number; mime: string; name: string }): "image" | "video" | "other" {
  if (!sizeMatches(meta, r.size, r.segment_count)) throw new Error("size mismatch");
  return kindOf(meta);
}

/** One listed row of a shared album (docs/SHARING.md section 3.4), as the server lists it. */
export interface ShareRow { id: string; size: number; segment_count: number; created_at: number; key_wrap: string; meta_enc: string }

/** Opens a shared album's row: the id checked, the item key opened with the share's key (bound to the share, the epoch
 *  and the item), the shared copy of the metadata checked, and the server's record against it. Throws for anything
 *  that fails; the item key is wiped then and nothing of it is kept. */
export function openShareRow<M extends RecordMeta>(s: Sodium, key: Uint8Array, shareId: string, epoch: number, r: ShareRow, o: RecordOptions = {}): { itemKey: Uint8Array; meta: M; kind: "image" | "video" | "other"; base: string } {
  if (!isItemId(r.id)) throw new Error("bad item id");
  const itemKey = unwrapShareItemKey(s, unb64(s, r.key_wrap), key, shareId, epoch, r.id);
  try {
    const shared = decryptSharedMeta(s, unb64(s, r.meta_enc), itemKey, shareId, r.id);
    // the size as written, before it is tidied (a size that isn't a number never matches a record, even an empty one)
    if (!Number.isFinite(shared?.size)) throw new Error("size mismatch");
    const meta = sharedItemMeta<M>(shared, r.created_at, o);
    return { itemKey, meta, kind: checkRecord(r, meta), base: metaDigest(r.meta_enc) };
  } catch (e) {
    s.memzero(itemKey);
    throw e;
  }
}
