// Uploads started in the app (Upload in Photos, a share from another app): they run here, outside any screen, so the
// person can leave the upload screen ("In the background") and use the rest of the app meanwhile. The upload screen
// (app/share.tsx), the line on Photos (UploadLine.tsx) and the dialog when they are done (UploadDone.tsx) only show
// this. Another upload started while one runs joins it: the same notification, counting all of them.
// What is held here are the phone's own content:// links and what Android says of them (name, size): never a copy of a
// file. A lock stops the uploads (upload.ts: each stops before sending more) and keeps this list, so after unlocking
// the person sees what went and can try the rest again; a sign-out or server change forgets it (pending.ts as well).
import { useSyncExternalStore } from "react";
import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";
import N from "../modules/cf-native/src/CfNativeModule";
import { away } from "./autolock";
import { showUploads, SignedOut, uploadShared, uploadsSummary, type Shared, type UploadLink } from "./upload";
import { livePairsOf } from "./livePairs";
import { anyHolder, keepRunning, letGo } from "./keepAlive";
import { onWipe, session } from "./session";
import { noteRemoved, noteSafe, updateOffer } from "./freeSpaceOffer";
import { refreshLibrary } from "./libraryStore";
import { setPendingAdd } from "./sharesStore";
import { t, tn } from "./i18n";

export interface UploadFile {
  file: Shared;
  state: "queued" | "working" | "done" | "error";
  /** plaintext bytes sent */
  done: number;
  error?: string;
  /** stopped by a lock or sign-out (not a failure of this file) */
  stopped?: boolean;
}

export interface UploadJob {
  files: UploadFile[];
  running: boolean;
  /** nothing runs any more: the person decides what happens with the originals */
  finished: boolean;
  /** the finish was shown (the upload screen was open, or the dialog was answered) */
  seen: boolean;
  /** Remove from phone was done: not offered again */
  removed: boolean;
}

const FILES_AT_ONCE = 2;

/** Where a group of files came from: a shared album to offer them in, a share from another app to forget once done. */
export interface UploadFrom { toShare?: string; share?: string[] }

interface Batch extends UploadFrom { ids: string[] }

interface Run {
  signal: { cancelled: boolean };
  queue: Row[];
  batchOf: Map<Row, Batch>;
  results: Map<string, boolean>;
  doneBytes: Map<string, number>;
  totalBytes: number;
  count: number; // files in this run
  started: number;
  workers: number;
  stoppedByLock: boolean;
  batches: Batch[];
}

// the store's own rows change in place; what the screens get are copies, made again only for a row that changed
type Row = UploadFile;
let files: Row[] = [];
const copies = new WeakMap<Row, UploadFile>();
// for Try again: which MOV goes with which photo (by link), and where each file came from
let movOf = new Map<Row, Row>();
const fromOf = new WeakMap<Row, UploadFrom>();
let run: Run | null = null;
let seen = false;
let removed = false;
let viewers = 0;
let snap: UploadJob | null = null;
const subs = new Set<() => void>();

function emit() {
  const shown = files.map((f) => { let c = copies.get(f); if (!c) { c = { ...f }; copies.set(f, c); } return c; });
  snap = files.length ? { files: shown, running: !!run, finished: !run, seen, removed } : null;
  subs.forEach((f) => f());
}

/** The uploads the app runs or has just finished; null when there are none. */
export const useUploadJobs = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => snap);
export const uploadJobs = () => snap;

// a row of a run that was stopped and forgotten changes nothing shown
function patch(f: Row, p: Partial<UploadFile>) {
  Object.assign(f, p);
  copies.delete(f);
  if (files.includes(f)) emit();
}

function forget() { files = []; movOf = new Map(); seen = false; removed = false; }

/** Starts uploading these files, or adds them to the uploads already running. Live Photos among them go up as one. */
export async function startUpload(list: Shared[], from: UploadFrom = {}): Promise<void> {
  if (!list.length) return;
  // Live Photos shared together go up as one (docs/MOTION.md): each MOV with its photo, which names it; reading what
  // pairs them takes a moment, only for shares with both HEIC/JPEG photos and MOVs
  const pairs = list.length > 1 ? await livePairsOf(list).catch(() => [] as [number, number][]) : [];
  // a finished upload that wasn't closed yet makes way for the new one (its files are on the server or stay here)
  if (!run) forget();
  const have = new Set(files.map((f) => f.file.uri));
  const rows: Row[] = list.map((file) => ({ file, state: "queued", done: 0 }));
  const fresh = rows.filter((r, i) => !have.has(r.file.uri) && rows.findIndex((x) => x.file.uri === r.file.uri) === i);
  if (!fresh.length) { emit(); return; }
  for (const [p, v] of pairs) if (fresh.includes(rows[p]) && fresh.includes(rows[v])) movOf.set(rows[p], rows[v]);
  for (const f of fresh) fromOf.set(f, from);
  files = [...files, ...fresh];
  queueIn(fresh);
}

/** Uploads the files that didn't go up again (those stopped by a lock too, once unlocked). */
export function retryFailed() {
  if (run) return;
  const failed = files.filter((f) => f.state === "error");
  if (!failed.length) return;
  for (const f of failed) patch(f, { state: "queued", done: 0, error: undefined, stopped: undefined });
  seen = false;
  queueIn(failed);
}

function queueIn(rows: Row[]) {
  const r = run ?? newRun(rows.length);
  const batches = new Map<UploadFrom, Batch>();
  for (const f of rows) {
    const from = fromOf.get(f) ?? {};
    let b = batches.get(from);
    if (!b) { b = { ...from, ids: [] }; batches.set(from, b); r.batches.push(b); }
    r.batchOf.set(f, b);
    r.totalBytes += Math.max(1, f.file.size);
  }
  r.count += rows.length;
  // a MOV goes with its photo (when both are in this list), else on its own
  const paired = new Set(rows.map((f) => movOf.get(f)).filter((m): m is Row => !!m && rows.includes(m)));
  r.queue.push(...rows.filter((f) => !paired.has(f)));
  emit();
  showUploads(r.started, r.count, overall(r), true);
  while (r.workers < FILES_AT_ONCE && r.queue.length) { r.workers++; void worker(r); }
}

function newRun(count: number): Run {
  const r: Run = {
    signal: { cancelled: false }, queue: [], batchOf: new Map(), results: new Map(), doneBytes: new Map(),
    totalBytes: 0, count: 0, started: 0, workers: 0, stoppedByLock: false, batches: [],
  };
  run = r;
  // one notification for all of them, held from the first file to the last (not started again for each file), and
  // updated with n of m and the bytes of all together (never a file name, notifyText.ts)
  keepRunning("upload", count === 1 ? t("Uploading to Cipherfilm") : tn(count, "Uploading {n} file", "Uploading {n} files"), "");
  return r;
}

const overall = (r: Run) => [...r.doneBytes.values()].reduce((a, b) => a + b, 0) / Math.max(1, r.totalBytes);

async function worker(r: Run) {
  try {
    for (let j = r.queue.shift(); j; j = r.queue.shift()) {
      const job = j;
      if (r.stoppedByLock || r.signal.cancelled) { stop(r, job); continue; }
      const mov = movOf.get(job);
      const withMov = mov && r.batchOf.has(mov) && !r.results.has(mov.file.uri) ? mov : undefined;
      const link: UploadLink = { pair: withMov?.file };
      patch(job, { state: "working" });
      if (withMov) patch(withMov, { state: "working" });
      showUploads(++r.started, r.count, overall(r), true);
      // the MOV went up with its photo (done with it), else it goes up on its own, as an ordinary video
      const movDone = () => {
        if (!withMov || !link.pairDone) return false;
        patch(withMov, { state: "done", done: withMov.file.size });
        r.doneBytes.set(withMov.file.uri, Math.max(1, withMov.file.size));
        r.results.set(withMov.file.uri, true);
        r.started++;
        return true;
      };
      try {
        const id = await uploadShared(job.file, (done) => {
          patch(job, { done });
          r.doneBytes.set(job.file.uri, done);
          showUploads(r.started, r.count, overall(r));
        }, r.signal, link);
        r.batchOf.get(job)?.ids.push(id);
        patch(job, { state: "done", done: job.file.size });
        r.doneBytes.set(job.file.uri, Math.max(1, job.file.size));
        r.results.set(job.file.uri, true);
        if (withMov && !movDone()) { patch(withMov, { state: "queued" }); r.queue.push(withMov); }
      } catch (e) {
        const msg = e instanceof Error ? e.message : t("Upload failed.");
        const stopped = e instanceof SignedOut;
        fail(r, job, msg, stopped);
        // the photo didn't go up: its MOV waits for it (Try again takes both), unless it went up already
        if (withMov && !movDone()) fail(r, withMov, msg, stopped);
        // the app locked meanwhile (also after waiting as long as a lock may for the uploads): the rest waits too
        if (e instanceof SignedOut && e.locked) r.stoppedByLock = true;
      }
    }
  } finally {
    r.workers--;
    if (!r.workers && !r.queue.length) await finish(r).catch((e) => console.log("upload: finish", e instanceof Error ? e.name : typeof e));
  }
}

function fail(r: Run, f: UploadFile, error: string, stopped: boolean) {
  patch(f, { state: "error", error, stopped: stopped || undefined });
  r.doneBytes.set(f.file.uri, Math.max(1, f.file.size));
  r.results.set(f.file.uri, false);
}
// a file the run didn't get to before the lock: it waits, as the message says, until the person starts it again
function stop(r: Run, f: UploadFile) {
  const e = new SignedOut(r.stoppedByLock);
  fail(r, f, e.message, true);
  const mov = movOf.get(f);
  if (mov && r.batchOf.has(mov) && !r.results.has(mov.file.uri)) fail(r, mov, e.message, true);
}

async function finish(r: Run) {
  letGo("upload");
  // the progress goes with the service; this also takes it away where Android didn't allow the service
  if (!anyHolder()) N.backupNotifyCancel();
  if (run === r) run = null;
  const cancelled = r.signal.cancelled;
  const values = [...r.results.values()];
  const ok = values.filter(Boolean).length;
  // the originals are still on this phone: Photos suggests Free up space later if they stay (freeSpaceOffer.ts)
  const safe = [...r.batchOf.keys()].filter((f) => r.results.get(f.file.uri) && f.file.deletable).length;
  const owner = session().me?.user.id;
  try {
    if (safe && owner && !cancelled) await updateOffer((o) => noteSafe(o, owner, safe));
  } catch { /* only a suggestion */ }
  const summary = cancelled ? null : uploadsSummary(ok, values.length - ok, r.stoppedByLock);
  if (summary) N.backupNotify(summary.title, summary.text, 0, false);
  for (const b of r.batches) {
    if (b.share) forgetShare(b.share); // handled: a lock now doesn't bring the same files up again after the unlock
    if (b.toShare && b.ids.length) setPendingAdd(b.toShare, b.ids);
  }
  refreshLibrary();
  if (cancelled) { emit(); return; }
  // the originals stay on the phone unless the person asks: the finish (the upload screen, or the dialog once the app
  // is in front and unlocked) offers Remove from phone for the files safely on the server; failed ones always stay
  seen = viewers > 0;
  emit();
}

// only the share this run took: one that arrived since (another app shared again) stays for its own screen
function forgetShare(uris: string[]) {
  try {
    const now = getSharedPayloads().map((p) => p.value ?? "");
    if (now.length && now.every((u) => uris.includes(u))) clearSharedPayloads();
  } catch { /* nothing pending */ }
}

/** Stops every upload and forgets them (Stop on the upload screen). What went up stays on the server. */
export function stopUploads() {
  const r = run;
  if (r) r.signal.cancelled = true;
  run = null; // what is added from now on starts anew; the stopped run ends on its own
  forget();
  emit();
}

/** The person closed the finish (Done): nothing more is shown until the next upload. */
export function dismissUploads() {
  if (run) return;
  forget();
  emit();
}

/** The upload screen shows the uploads: their finish needs no dialog then. Returns the function to call on leaving. */
export function viewUploads(): () => void {
  viewers++;
  if (!run && files.length && !seen) { seen = true; emit(); }
  return () => {
    viewers--;
    // left with Back (not Done) while there is still something to decide: the dialog asks on the screen underneath
    if (!viewers && !run && seen && snap && (removable(snap).length || snap.files.some((f) => f.state === "error"))) { seen = false; emit(); }
  };
}

/** The files Remove from phone would take: safely on the server, and the phone lets the app delete them. */
export const removable = (job: UploadJob | null) => (job && !job.removed ? job.files.filter((f) => f.state === "done" && f.file.deletable) : []);

/** Into the phone's own trash, as Free up space does (restorable for 30 days), after Android's own confirmation.
 *  Returns what to tell the person. */
export async function removeFromPhone(): Promise<string> {
  const uris = removable(snap).map((f) => f.file.uri);
  if (!uris.length) return t("Kept on this phone.");
  const ok = await away(() => N.trashFromLibrary(uris));
  // declined in Android's confirmation: still offered, as before
  if (ok) { removed = true; emit(); }
  const owner = session().me?.user.id;
  if (ok && owner) await updateOffer((o) => noteRemoved(o, owner, uris.length)).catch(() => {});
  return ok ? tn(uris.length, "Moved {n} item to the phone's trash.", "Moved {n} items to the phone's trash.") : t("Kept on this phone.");
}

/** How far the uploads are, 0..1, over all files shown. */
export function jobProgress(job: UploadJob | null): number {
  const all = job?.files ?? [];
  const total = all.reduce((a, j) => a + Math.max(1, j.file.size), 0);
  return total ? all.reduce((a, j) => a + (j.state === "done" || j.state === "error" ? Math.max(1, j.file.size) : Math.min(j.done, Math.max(1, j.file.size))), 0) / total : 0;
}

// a sign-out, a session end or a server change: the files belonged to that account, as the pending ones (pending.ts)
onWipe((how) => {
  if (how !== "ended") return; // a lock keeps the list: the uploads stop themselves, and can start again after unlocking
  stopUploads();
});

/** For tests: forget everything. */
export function resetUploadJobs() { run = null; forget(); viewers = 0; emit(); }
