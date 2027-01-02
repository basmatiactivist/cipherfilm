// Encrypts a shared file on the phone and uploads it, part by part, exactly like the web client: the same segment
// format, keys and metadata, so the web app and cipherfilm-decrypt read it. Only ciphertext leaves the phone.
import { getSodium, b64 } from "@crypto/sodium";
import { cipherLen, encryptSegment, segmentCount, segmentPlainLen, SEG_PLAIN } from "@crypto/file";
import { encryptMeta, encryptPreview, encryptThumb, newItemKey, wrapItemKey } from "@crypto/item";
type Sodium = Awaited<ReturnType<typeof getSodium>>;
import N from "../modules/cf-native/src/CfNativeModule";
import { api, putBytes, type Remote } from "./api";
import { session } from "./session";
import { noteOwnUpload } from "./ownUploads";
import { keepRunning, letGo, onlyHolder } from "./keepAlive";
import type { ItemMeta } from "./library";
import { localNum, t, tn } from "./i18n";
import { fmtBytes } from "@shared/format";
import { bounded } from "./bounded";
import { kindOf } from "@shared/kind";
import { progressText } from "./notifyText";
import { videoLocationOf } from "./videoGps";
import { uploadDate } from "./captureDate";
import { ANDROID_READS, exifMayPointElsewhere, HEAD_BYTES, imageFormat, onlyImageAnd, XmpScan } from "@places/fileLocation";
import { videoLocation } from "@places/videoLocation";
import { plausible, videoDate } from "@places/captureDate";
import { findMotion, motionName } from "@motion/motion";

export const THUMB_PX = 640;
export const PREVIEW_PX = 2048;
const SEGMENTS_IN_FLIGHT = 2;
const MAX_FILE = 8 * 1024 ** 3;
const ITEM_ID = /^[0-9a-f]{32}$/;

export interface Shared {
  uri: string; name: string; size: number; mime: string; deletable: boolean;
  /** only these bytes of the file at `uri` (`size` of them from `offset`): an Android motion photo's video, uploaded as
   *  its own item (docs/MOTION.md); `ts` the photo's capture time, for a video without a date of its own */
  range?: { offset: number; ts?: number };
}

/** What links an upload to another (docs/MOTION.md). */
export interface UploadLink {
  /** the video of a motion photo or Live Photo: the photo's id, written into its metadata (`motion_of`) */
  motionOf?: string;
  /** a Live Photo's MOV, uploaded with this photo (before the photo is finalized) */
  pair?: Shared;
  /** don't look for a motion photo's video (an attempt before already uploaded it) */
  noMotion?: boolean;
  /** set by the upload: the video uploaded with the photo (the extracted one or the MOV), finalized */
  motionId?: string;
  /** set by the upload: the paired MOV went up with the photo (else it is left for an upload of its own) */
  pairDone?: boolean;
  /** for `pair`: its metadata changed before it is sealed (a copy saved from a share, keepShared.ts), and what the
   *  photo's `motion` says it is ("pair" unless given: a motion photo's cut-out video is "file") */
  pairMeta?: (m: ItemMeta) => ItemMeta;
  pairFrom?: "file" | "pair";
}

/** Photos that may be an Android motion photo (a JPEG or HEIC with a video at its end). */
const mayMove = (f: Shared) => /^image\/(jpeg|heic|heif)$/i.test(f.mime) || /\.(jpe?g|heic|heif)$/i.test(f.name);

/** Name, size and type of a shared file, from the share itself or from Android's content provider. */
export async function describe(uri: string, hint?: { name?: string | null; size?: number | null; mime?: string | null }): Promise<Shared> {
  const st = await N.stat(uri);
  return { uri, name: st.name || hint?.name || "photo", size: st.size >= 0 ? st.size : hint?.size ?? -1, mime: st.mime || hint?.mime || "application/octet-stream", deletable: st.deletable };
}

export const fmtSize = (n: number) => fmtBytes(n, localNum);

/** What a share from another app would upload, and into which account: shown before anything is sent. */
export function shareSummary(files: Pick<Shared, "size">[], email: string): string {
  const total = files.reduce((a, f) => a + Math.max(0, f.size), 0);
  return tn(files.length, "{n} file ({size}) to encrypt and upload to {email}.", "{n} files ({size}) to encrypt and upload to {email}.", { size: fmtSize(total), email });
}

export { kindOf } from "@shared/kind";

/** Uploads in progress: the app doesn't lock itself while one runs (but once they are over, autolock.ts). */
let running = 0;
export const uploadsRunning = () => running;
const idle = new Set<() => void>();
/** Called each time the last running upload ends (the next file of a share may start right after). */
export const onUploadsIdle = (f: () => void) => { idle.add(f); return () => { idle.delete(f); }; };

// ---- the one notification for uploads from the app (a share, or Upload in Photos) ----

let shownAt = 0;
/** Updates the uploads' notification in place (the foreground service's, keepAlive.ts): n of m and how far overall,
 *  never which file (notifyText.ts). Never a notification per file. While the backup runs too, its progress shows
 *  instead. */
export function showUploads(n: number, total: number, progress: number, force = false) {
  const now = Date.now();
  if (!onlyHolder("upload") || (!force && now - shownAt < 1000)) return; // Android drops updates that come faster
  shownAt = now;
  N.backupNotify(total === 1 ? t("Uploading to Cipherfilm") : t("Uploading {n} of {total}", { n: Math.min(n, total), total }), progressText(progress), progress, true);
}

/** The one notification after the uploads: how many went, how many didn't. */
export function uploadsSummary(ok: number, failed: number, locked = false): { title: string; text: string } | null {
  if (!ok && !failed) return null;
  const went = tn(ok, "{n} file uploaded.", "{n} files uploaded.");
  if (!failed) return { title: t("Upload done"), text: went };
  if (locked) return { title: t("Upload stopped"), text: `${ok ? `${went} ` : ""}${LOCKED()}` };
  const lost = tn(failed, "{n} file didn't upload.", "{n} files didn't upload.");
  return { title: t("Upload incomplete"), text: `${ok ? `${went} ` : ""}${lost} ${t("Open Cipherfilm to try again.")}` };
}

/** Stopped by a sign-out or a lock; `locked`: the app locked (also when a lock waited for the upload as long as it
 *  may, autolock.ts), and the upload can be started again after unlocking. */
export class SignedOut extends Error {
  constructor(readonly locked = false) { super(locked ? LOCKED() : t("Stopped: you signed out or locked the app.")); }
}
const LOCKED = () => t("Upload stopped because the app locked. Unlock to start it again.");

/** For a file made on the phone (@edit/create): its metadata changed before it is encrypted (the date and place of its
 *  sources, the locked folder). With what links it to another upload (motion photos, UploadLink). */
export interface UploadOpts extends UploadLink { meta?: (m: ItemMeta) => ItemMeta }

/** Uploads one file. onProgress gets plaintext bytes done. Resolves with the new item's id once the server has it. A
 *  photo's moving part (an Android motion photo's video, or the Live Photo MOV in `link.pair`) goes up as its own item
 *  first and is noted as this phone's own too (docs/MOTION.md). */
export async function uploadShared(f: Shared, onProgress: (done: number, total: number) => void, signal: { cancelled: boolean }, link: UploadOpts = {}): Promise<string> {
  if (f.size < 0) throw new Error(t("Can't upload: Android didn't report the file size."));
  if (f.size > MAX_FILE) throw new Error(t("Files over 8 GB can't be uploaded."));
  if (f.size === 0) throw new Error(t("The file is empty (0 bytes)."));
  const s = await getSodium();
  const { me, masterKey } = session();
  if (!me || !masterKey) throw new SignedOut();
  const owner = me.user.id;
  // bound to the session that started it: after a sign-out or lock it stops before sending anything more
  const mine = () => {
    const now = session();
    if (signal.cancelled || now.me?.user.id !== owner || now.masterKey !== masterKey) throw new SignedOut(!signal.cancelled && now.me?.user.id === owner && !now.masterKey);
  };

  mine();
  running++;
  // goes on when the person leaves the app (TransferService)
  keepRunning("upload", t("Uploading to Cipherfilm"), ""); // no file name in a notification (notifyText.ts)
  try {
    const sent = new Map<string, string>(); // by item id: the photo's, and its video's
    const id = await uploadFile(f, s, (itemKey, id) => { const w = wrapItemKey(s, itemKey, masterKey, id); sent.set(id, b64(s, w)); return w; }, mine, onProgress, undefined, link);
    // this phone's own uploads (ownUploads.ts): the video first, as it was finalized first
    if (link.motionId && sent.has(link.motionId)) await noteOwnUpload(owner, link.motionId, sent.get(link.motionId)!);
    await noteOwnUpload(owner, id, sent.get(id)!);
    return id;
  } finally {
    running--;
    letGo("upload");
    if (!running) idle.forEach((f) => f());
  }
}

/** Looks for an Android motion photo's video in the photo's file and uploads it as its own item, linked to the photo
 *  `id`; a Live Photo's MOV (`link.pair`) goes up the same way. Wrapped like the photo (`wrap`), to the same server.
 *  Returns the photo's `motion` field, or undefined, and `placeInFile`: the photo's own file may hold a place in bytes
 *  that aren't the image's (its original keeps them byte for byte): anything besides the image and a video cut out of
 *  it (@places/fileLocation onlyImageAnd), or that video isn't known to hold no place (it has one, it wasn't read to
 *  the end, or it isn't uploaded now). The photo then isn't noted as read for a place either (gps_read). */
async function uploadMotion(f: Shared, s: Sodium, wrap: (itemKey: Uint8Array, id: string) => Uint8Array, mine: () => void, id: string, meta: ItemMeta, link: UploadLink, to?: Remote): Promise<{ motion?: ItemMeta["motion"]; placeInFile: boolean }> {
  const read = (o: number, n: number) => bounded(N.readRange(f.uri, o, Math.min(n, f.size - o)), READ_MS);
  if (link.pair) {
    const vid = await uploadFile(link.pair, s, wrap, mine, () => {}, to, { motionOf: id, ...(link.pairMeta ? { meta: link.pairMeta } : {}) });
    link.pairDone = true;
    link.motionId = vid;
    return { motion: { id: vid, from: link.pairFrom ?? "pair" }, placeInFile: !(await bounded(onlyImageAnd(f.size, read, null), 30_000).catch(() => false)) };
  }
  if (f.range) return { placeInFile: true };
  const found = await findMotion(f.size, read);
  const clean = await bounded(onlyImageAnd(f.size, read, found), 30_000).catch(() => false); // too slow: not clean
  if (!found) return { placeInFile: !clean };
  if (link.noMotion || !mayMove(f)) return { placeInFile: true };
  mine();
  const video: Shared = { uri: f.uri, name: motionName(f.name), size: found.length, mime: "video/mp4", deletable: false, range: { offset: found.offset, ts: meta.capture_ts } };
  let noPlace = false;
  const vid = await uploadFile(video, s, wrap, mine, () => {}, to, { motionOf: id, meta: (m) => { noPlace = m.gps_read === true && !m.gps; return m; } });
  link.motionId = vid;
  return { motion: { id: vid, from: "file" }, placeInFile: !(noPlace && clean) };
}

/** SHA-256 part by part through the native module (the state crosses back and forth); null once anything fails. */
function sha256Start(): Uint8Array | null {
  try { return N.sha256_init(); } catch { return null; }
}
function sha256Add(state: Uint8Array | null, part: Uint8Array): Uint8Array | null {
  if (!state || !part.length) return state;
  try { return N.sha256_update(state, part); } catch { return null; }
}
function sha256End(s: Sodium, state: Uint8Array | null): { sha256?: string } {
  if (!state) return {};
  try { return { sha256: s.to_hex(N.sha256_final(state)) }; } catch { return {}; }
}

/** The upload itself. wrap() locks the new item key: under the master key, or sealed to the account's public key by
 *  the background backup. mine() throws to stop between steps. The backup passes its own server in to. */
const DECODE_MS = 90_000; // a thumbnail or a video frame; seconds even for very large files
const READ_MS = 120_000; // one part of the file (4 MB) from local storage

export async function uploadFile(f: Shared, s: Sodium, wrap: (itemKey: Uint8Array, id: string) => Uint8Array, mine: () => void, onProgress: (done: number, total: number) => void, to?: Remote, link?: UploadOpts): Promise<string> {
  if (f.size < 0) throw new Error(t("Can't upload: Android didn't report the file size."));
  if (f.size > MAX_FILE) throw new Error(t("Files over 8 GB can't be uploaded."));
  if (f.size === 0) throw new Error(t("The file is empty (0 bytes)."));
  const kind = kindOf(f);
  const count = segmentCount(f.size);
  // a part of the file (a motion photo's video): read from its offset; Android's readers (thumbnails, media info) see
  // only whole files, so it goes without (it isn't shown on its own in this version: docs/MOTION.md)
  const at = f.range?.offset ?? 0;
  const readAt = (offset: number, length: number) => N.readRange(f.uri, at + offset, Math.min(length, f.size - offset));
  const id = (await api<{ id: string }>("POST", "/api/items", { kind, size: f.size, segment_count: count }, to)).id;
  // the id is bound into the wrapped key and every part, and goes into the paths below: only one of the server's own form
  if (typeof id !== "string" || !ITEM_ID.test(id)) throw new Error(t("The server sent an invalid item id."));
  const itemKey = newItemKey(s);
  const wrapped = b64(s, wrap(itemKey, id));
  // set once the upload is over (done, failed, stopped) and right before the item key is zeroed: the thumbnails,
  // decoded alongside and not waited for when a part fails, are then never encrypted (with a zeroed key) nor sent
  let over = false;
  try {
    // thumbnails while the parts upload; a file Android can't decode still uploads, without a thumbnail
    let dims: { width?: number; height?: number } = {};
    const thumbWork = (async () => {
      if (kind === "other" || f.range) return;
      try {
        const [th, p] = await Promise.all([bounded(N.jpeg(f.uri, kind === "video", THUMB_PX, 82), DECODE_MS), bounded(N.jpeg(f.uri, kind === "video", PREVIEW_PX, 85), DECODE_MS)]);
        if (!th || !p || over) return;
        dims = { width: p.width, height: p.height };
        mine();
        // (encrypted in this same step, so the key is still the live one)
        await Promise.all([putBytes(`/api/items/${id}/thumb`, encryptThumb(s, th.bytes, itemKey, id), to), putBytes(`/api/items/${id}/preview`, encryptPreview(s, p.bytes, itemKey, id), to)]);
      } catch (e) {
        if (e instanceof SignedOut) throw e;
      }
    })();
    const infoWork = f.range ? Promise.resolve({}) : bounded(N.mediaInfo(f.uri, kind === "video"), DECODE_MS).catch(() => ({}));

    // the original's SHA-256 for the metadata (finding the same file again, docs/CRYPTO.md): from the parts as they
    // are read, in native code; after an error the field is simply left out
    let hash = sha256Start();
    // a photo's bytes are looked through for an XMP packet on the way (Android's EXIF reader doesn't read a place there)
    const xmp = new XmpScan();

    let done = 0;
    onProgress(0, f.size || 1);
    const inflight = new Set<Promise<void>>();
    let failure: unknown;
    for (let i = 0; i < count && failure === undefined; i++) {
      mine();
      const len = f.size === 0 ? 0 : segmentPlainLen(f.size, i);
      const plain = len ? await bounded(N.readRange(f.uri, at + i * SEG_PLAIN, len), READ_MS) : new Uint8Array(0);
      hash = sha256Add(hash, plain);
      if (kind === "image") xmp.push(plain);
      const ct = encryptSegment(s, itemKey, id, i, count, f.size, plain);
      plain.fill(0);
      if (ct.length !== cipherLen(len)) throw new Error("internal size error");
      const put: Promise<void> = putBytes(`/api/items/${id}/segments/${i}`, ct, to)
        .then(() => { done += len; onProgress(Math.min(done, f.size), f.size || 1); }, (e) => { failure ??= e; })
        .finally(() => { inflight.delete(put); });
      inflight.add(put);
      if (inflight.size >= SEGMENTS_IN_FLIGHT) await Promise.race(inflight);
    }
    await Promise.all(inflight);
    await thumbWork;
    if (failure !== undefined) throw failure;

    const info: Awaited<ReturnType<typeof N.mediaInfo>> = await infoWork;
    // Android reads a video's location only from udta/©xyz; the iPhone's form (a meta box) is read here
    // gpsRead: the file's location is known (Android's reader found one, or the reader here read the file to its end)
    let gpsRead = kind === "video" && info.lat != null;
    if (kind === "video" && info.lat == null) {
      const g = f.range ? await bounded(videoLocation(f.size, readAt), 30_000).catch(() => undefined) : await videoLocationOf(f.uri, f.size);
      if (g) Object.assign(info, g);
      gpsRead = g !== undefined;
    }
    // a photo: Android's EXIF reader opened it (exif is there), its bytes are a format whose place that reader finds
    // (@places/fileLocation) and hold no XMP packet (a place there it doesn't read) and at most one EXIF block (it
    // reads only the main image's); without that a share without places gives members only its preview
    if (kind === "image" && info.exif && !xmp.found && xmp.exifBlocks <= 1) {
      const head = await bounded(N.readRange(f.uri, 0, Math.min(HEAD_BYTES, f.size)), READ_MS).catch(() => null);
      const format = head ? imageFormat(head) : "other";
      // and no GPS block pointed to from where the reader doesn't look (a later IFD, the Exif IFD, sub-IFDs), nor,
      // when the reader found no place, one IFD0 points to (it then couldn't read it), as far as the bytes tell
      // (@places/fileLocation exifMayPointElsewhere; a look that fails counts as such a pointer)
      gpsRead = ANDROID_READS.has(format) && !(await bounded(exifMayPointElsewhere(format, f.size, readAt, xmp, info.lat == null), 30_000).catch(() => true));
    }
    const now = Date.now();
    // the file's own date, else what the phone's media library knows, else now (captureDate.ts); lastModified stays
    // the upload time, so a date that fell back to it can be told later (redate.ts)
    // a motion photo's video: its own creation time if it has a real one (Android cameras often write none), else
    // the photo's
    const { ts } = f.range
      ? { ts: await bounded(videoDate(f.size, readAt), 30_000).then((d) => (plausible(d) ? d : undefined), () => undefined) ?? f.range.ts ?? now }
      : await uploadDate(info, kind === "video", f.uri, f.size, now);
    let meta: ItemMeta = {
      name: f.name, mime: f.mime, size: f.size, lastModified: now, capture_ts: ts,
      width: info.width ?? dims.width, height: info.height ?? dims.height, duration: info.duration,
      ...(info.make ? { make: info.make } : {}), ...(info.model ? { model: info.model } : {}),
      ...(info.lat != null && info.lon != null ? { gps: { lat: info.lat, lon: info.lon } } : {}),
      ...(gpsRead ? { gps_read: true as const } : {}),
      ...sha256End(s, hash),
    };
    if (link?.meta) meta = link.meta(meta);
    if (link?.motionOf && kind === "video") meta.motion_of = link.motionOf;
    if (kind === "image") {
      // the moving part first, so the photo is finalized already naming it; if it fails, the photo goes up without
      // (a stop meanwhile: the check right below ends the photo too). A video in the photo's own file that may hold a
      // place, or anything else besides the image: the photo isn't noted as read for one (its original carries it);
      // so too when the look failed
      let placeInFile = true;
      try {
        const r = await uploadMotion(f, s, wrap, mine, id, meta, link ?? { noMotion: true }, to); // no link: no moving part asked for
        if (r.motion) meta.motion = r.motion;
        placeInFile = r.placeInFile;
      } catch (e) {
        console.log("upload: the motion part didn't upload", e instanceof Error ? e.name : typeof e); // no names
      }
      if (placeInFile) delete meta.gps_read;
    }
    mine();
    await api("POST", `/api/items/${id}/finalize`, { wrapped_item_key: wrapped, meta_enc: b64(s, encryptMeta(s, meta, itemKey, id)) }, to);
    return id;
  } catch (e) {
    // an unfinished upload is discarded right away instead of waiting two days for the server's cleanup
    api("DELETE", `/api/items/${id}`, undefined, to).catch(() => {});
    throw e;
  } finally {
    over = true;
    s.memzero(itemKey);
  }
}
