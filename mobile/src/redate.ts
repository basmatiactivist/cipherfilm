// The date of photos and videos that earlier versions uploaded from this phone without a date of their own, set
// afterwards. The upload gave them the time of the upload (files saved from social apps, screenshots and edited
// exports often carry no date), so an old photo the backup found later landed on the day it was uploaded. Such an item
// is told by its metadata: the app sets lastModified to the upload time, and capture_ts fell back to exactly that.
// Its date now comes from the original still on the phone, by the order of captureDate.ts (the file's own date, else
// the phone's media library: DATE_TAKEN, DATE_MODIFIED, DATE_ADDED); it goes into the item's encrypted details like
// at upload, and the other devices get it with the next change list. Once per item, quietly, after the library is open.
// Only into items this phone uploaded itself, with the item key it made (ownUploads.ts, as relocate.ts): a name and
// size in an item's details prove nothing. Never where the person changed the date, and never where the date came
// from the file (it differs from the upload time).
import { Directory, File, Paths } from "expo-file-system";
import { normOrig } from "@edit/edit";
import N from "../modules/cf-native/src/CfNativeModule";
import { onWipe, session } from "./session";
import { currentUnlock, type Unlock } from "./unlock";
import { provablyOwn } from "./ownUploads";
import { matchOnPhone } from "./relocate";
import { uploadDate } from "./captureDate";
import { libraryItems, refreshLibrary } from "./libraryStore";
import { writeMeta, type Item, type ItemMeta } from "./library";

const DIR = () => new Directory(Paths.document, "redate");
const STATE = () => new File(DIR(), "done.json");
/** At most this many items are looked at per run (each one reads its file's header); the rest on the next run. */
export const PER_RUN = 300;

async function loadDone(userId: string): Promise<Set<string>> {
  try {
    const f = STATE();
    if (!f.exists) return new Set();
    const d = JSON.parse(await f.text()) as { userId?: string; done?: string[] };
    return d.userId === userId && Array.isArray(d.done) ? new Set(d.done) : new Set();
  } catch { return new Set(); }
}

function saveDone(userId: string, done: Set<string>) {
  try {
    const dir = DIR();
    if (!dir.exists) dir.create({ intermediates: true });
    STATE().write(JSON.stringify({ userId, done: [...done] }));
  } catch { /* looked at again next time */ }
}

/** The date fell back to the upload time: capture_ts is exactly lastModified, which this app sets to the upload time,
 *  and the person didn't change it (editing keeps the date before in orig). A date from the file is never this
 *  (it would have to match the upload to the millisecond). */
export const datedByUpload = (m: ItemMeta | undefined): boolean => {
  if (!m || !Number.isFinite(m.capture_ts) || m.capture_ts <= 0 || m.capture_ts !== m.lastModified) return false;
  const orig = normOrig(m.orig);
  return !(orig && "capture_ts" in orig);
};

/** Items that could get a better date: this phone's own uploads (own), finished, decrypted, a photo or video, dated
 *  by their upload, not looked at before. Never a stale one (writing on top of an older copy would undo a change). */
export function undated(items: Item[], done: Set<string>, own: Set<string>): Item[] {
  return items.filter((it) => own.has(it.id) && !it.broken && !it.stale && !it.trashed_at && !!it.itemKey && (it.kind === "image" || it.kind === "video")
    && datedByUpload(it.meta) && !done.has(it.id));
}

/** The date for an item from its file on the phone: undefined when nothing knows better than the upload. */
export async function betterDate(it: Item, m: { uri: string; size: number }): Promise<number | undefined> {
  const meta = it.meta!;
  const video = it.kind === "video";
  const info = await N.mediaInfo(m.uri, video);
  const { ts, source } = await uploadDate(info, video, m.uri, m.size, meta.lastModified);
  return source !== "upload" && ts !== meta.capture_ts ? ts : undefined;
}

let running: Promise<number> | null = null;
let ranFor: Unlock["masterKey"] | null = null;

/** Sets the date of what was dated by its upload, once per unlock; resolves with how many items got one. */
export function redate(opts?: { force?: boolean }): Promise<number> {
  if (running) return running;
  const key = session().masterKey;
  if (!key || (!opts?.force && ranFor === key)) return Promise.resolve(0);
  ranFor = key;
  running = run().finally(() => { running = null; });
  return running;
}

async function run(): Promise<number> {
  const me = session().me;
  if (!me || !session().masterKey) return 0;
  const u = currentUnlock(); // one run, one unlock: Items held across a lock carry zeroed keys
  const access = N.backupState().media;
  if (access === "none") return 0; // nothing on the phone to read: nothing marked done either
  const userId = me.user.id;
  const done = await loadDone(userId);
  const items = libraryItems();
  const todo = undated(items, done, await provablyOwn(userId, items.filter((it) => !done.has(it.id) && datedByUpload(it.meta)))).slice(0, PER_RUN);
  if (!todo.length) return 0;
  const found = await matchOnPhone(todo, await N.phoneMedia());
  // with the whole library readable, what isn't on this phone (deleted since) is not looked for again
  if (access === "full") for (const it of todo) if (!found.has(it)) done.add(it.id);
  let changed = 0;
  for (const [it, m] of found) {
    if (!u.live()) break; // locked or signed out meanwhile
    try {
      const ts = await betterDate(it, m);
      if (ts !== undefined) {
        await writeMeta(it, { ...it.meta!, capture_ts: ts }, u); // changed meanwhile on another device: tried again next time
        changed++;
      }
      done.add(it.id);
    } catch {
      // the server or the file wasn't reachable: tried again next time
    }
  }
  saveDone(userId, done);
  if (changed) await refreshLibrary({ quiet: true }).catch(() => {});
  return changed;
}

// signing out removes this phone's copy of everything about the account
onWipe((how) => {
  if (how === "ended") try { const d = DIR(); if (d.exists) d.delete(); } catch { /* best effort */ }
});
