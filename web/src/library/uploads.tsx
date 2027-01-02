// Uploads: the queue of files going up (several at once, Live Photos as one), kept going while the page is in the
// background, and the corner window that shows them.
import { useEffect, useRef, useState } from "preact/hooks";
import { Cancelled, discardUpload, SignedOut, unfinishedUploads, uploadFile, type UploadLink } from "../items";
import { ApiError } from "../api";
import { mem } from "../state";
import { uploadQueue } from "../upqueue";
import { livePairs } from "../motion/web";
import { Icon } from "../icons";

/** after: what happens once the file is in the library (an upload into a shared album adds it there; share/ui.tsx) */
export interface Job { key: number; owner: string; name: string; file: File; done: number; total: number; state: "queued" | "working" | "done" | "error"; error?: string; retryable?: boolean; stop: { cancelled: boolean }; after?: (id: string) => Promise<void>;
  /** a Live Photo (docs/MOTION.md): the photo's job uploads the MOV of the job `pair` with it; that job waits and is
   *  marked done with it, or uploads on its own if that failed */
  pair?: Job; pairedTo?: number }

/** An error as the words shown. */
export const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

/** The files going up: jobs, added with add(); refreshItems and refreshUsage run as the uploads finish. */
export function useUploads({ refreshItems, refreshUsage, setError }: { refreshItems: () => Promise<unknown>; refreshUsage: () => Promise<unknown>; setError: (m: string) => void }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const lastRefresh = useRef(0);
  const nextKey = useRef(1);
  const patch = (key: number, p: Partial<Job>) => setJobs((js) => js.map((j) => (j.key === key ? { ...j, ...p } : j)));
  // Several files at once: a single stream is limited by round trips, not by bandwidth or CPU.
  const FILES_IN_FLIGHT = 3;
  const runJob = async (j: Job) => {
    if (mem.me?.user.id !== j.owner) { patch(j.key, { state: "error", error: new SignedOut().message, retryable: false }); return; }
    patch(j.key, { state: "working", error: undefined });
    try {
      // progress at most 4 times a second: each update renders the upload list
      let shown = 0;
      const pair = j.pair && !j.pair.stop.cancelled ? j.pair : undefined;
      const link: UploadLink = { pair: pair?.file };
      if (pair) patch(pair.key, { state: "working" });
      let id: string;
      try {
        id = await uploadFile(j.file, (done, total) => { const now = Date.now(); if (now - shown >= 250 || done >= total) { shown = now; patch(j.key, { done, total }); } }, j.stop, link);
      } catch (e) {
        // the photo didn't go up: its MOV waits for it (Try again takes both), unless the photo was cancelled
        if (pair) { patch(pair.key, { state: "queued" }); if (e instanceof Cancelled) pump([{ ...pair, pairedTo: undefined }]); }
        throw e;
      }
      // the MOV went up with its photo, or goes up on its own now, as an ordinary video
      if (pair && link.pairDone) patch(pair.key, { state: "done", done: pair.file.size, total: pair.file.size });
      else if (pair) { patch(pair.key, { state: "queued" }); pump([{ ...pair, pairedTo: undefined }]); }
      patch(j.key, { state: "done", done: j.file.size, total: j.file.size });
      if (j.after) await j.after(id).catch((e) => setError(msg(e))); // in the library either way
      // reloading the whole list after every file would grow quadratically on a big import: at most every 5 seconds
      if (Date.now() - lastRefresh.current > 5000) { lastRefresh.current = Date.now(); await refreshItems(); refreshUsage(); }
    } catch (e) {
      if (e instanceof Cancelled) { discardUpload(j.file, j.owner); return; }
      // a network failure (or the phone pausing the page) is worth retrying by itself; a full quota is not
      const retryable = !(e instanceof SignedOut) && (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 408 || e.status === 429);
      patch(j.key, { state: "error", error: msg(e), retryable });
    }
  };
  // bound to the account signed in when the library opened; closed when it leaves the screen (sign-out, lock), so a
  // file still waiting never starts under the next session in this tab
  const queue = useRef<ReturnType<typeof uploadQueue<Job>> | null>(null);
  queue.current ??= uploadQueue<Job>(mem.me!.user.id, FILES_IN_FLIGHT, runJob, async () => { lastRefresh.current = Date.now(); await refreshItems(); refreshUsage(); });
  useEffect(() => () => queue.current!.close(), []);
  const pump = (list: Job[]) => queue.current!.push(list);
  /** Stops a file (at its next part), throws away what it sent, and drops it from the list. */
  const cancel = (keys: number[]) => {
    const drop = new Set(keys);
    for (const j of jobsRef.current) if (drop.has(j.key)) {
      j.stop.cancelled = true;
      if (j.state === "error") discardUpload(j.file, j.owner);
      // a photo's waiting Live Photo MOV goes up on its own then
      if (j.state !== "working" && j.pair && !drop.has(j.pair.key)) pump([{ ...j.pair, pairedTo: undefined }]);
    }
    setJobs((js) => js.filter((j) => !drop.has(j.key)));
  };
  const add = (files: FileList | File[], after?: (id: string) => Promise<void>) => {
    const fresh: Job[] = Array.from(files).map((file) => ({ key: nextKey.current++, owner: mem.me!.user.id, name: file.name, file, done: 0, total: file.size || 1, state: "queued", stop: { cancelled: false }, after }));
    setJobs((js) => [...js, ...fresh]);
    // Live Photos chosen together go up as one (docs/MOTION.md): each MOV with its photo; reading what pairs them takes
    // a moment, only for batches with both HEIC/JPEG photos and MOVs
    livePairs(fresh.map((j) => j.file)).then((pairs) => {
      for (const [p, v] of pairs) { fresh[p].pair = fresh[v]; fresh[v].pairedTo = fresh[p].key; }
      if (pairs.length) setJobs((js) => js.map((j) => fresh.find((x) => x.key === j.key) ?? j));
      pump(fresh.filter((j) => j.pairedTo === undefined));
    }, () => pump(fresh));
  };
  const active = jobs.filter((j) => j.state !== "done");
  const uploading = active.some((j) => j.state === "working" || j.state === "queued");

  // Phones stop a page that goes to the background or a screen that turns off, and with it the upload. While
  // files upload: keep the screen on, ask before the tab is closed, and pick stopped files up again when the
  // page comes back (finished parts are skipped, so this is cheap).
  useEffect(() => {
    if (!uploading) return;
    let lock: { release: () => Promise<void> } | null = null;
    const wake = async () => {
      try { if (document.visibilityState === "visible" && "wakeLock" in navigator) lock = await (navigator as any).wakeLock.request("screen"); } catch { /* refused or unsupported */ }
    };
    const leave = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const back = () => { if (document.visibilityState === "visible") wake(); };
    wake();
    window.addEventListener("beforeunload", leave);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("beforeunload", leave);
      document.removeEventListener("visibilitychange", back);
      lock?.release().catch(() => {});
    };
  }, [uploading]);
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      const stopped = jobsRef.current.filter((j) => j.state === "error" && j.retryable);
      for (const j of stopped) patch(j.key, { state: "queued", error: undefined });
      if (stopped.length) pump(stopped);
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    // the server can be gone while the network is fine (a restart, an update): no event says it is back, so look again
    const again = setInterval(resume, 15000);
    return () => { document.removeEventListener("visibilitychange", resume); window.removeEventListener("online", resume); clearInterval(again); };
  }, []);
  const [unfinished, setUnfinished] = useState<string[]>(() => unfinishedUploads());
  useEffect(() => { if (!uploading) setUnfinished(unfinishedUploads().filter((n) => !active.some((j) => j.name === n))); }, [uploading]);
  return { jobs, setJobs, jobsRef, add, cancel, pump, patch, active, uploading, unfinished, setUnfinished };
}

const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const duration = (sec: number) => (sec < 60 ? "under a minute" : sec < 3600 ? `about ${Math.round(sec / 60)} min` : `about ${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min`);
const ROWS = 60; // a big import lists the files that matter now, not thousands of rows

/** Uploads in a corner window, as in other apps: one line with the overall state, the files below, collapsible.
 *  Built for long runs: speed and time left come from the last half minute, and any file can be cancelled. */
export function UploadPanel(p: { jobs: Job[]; lifted: boolean; retry: (j: Job) => void; cancel: (keys: number[]) => void; close: () => void }) {
  const [open, setOpen] = useState(true);
  const samples = useRef<{ t: number; b: number }[]>([]);
  const unfinished = p.jobs.filter((j) => j.state !== "done");
  const running = unfinished.filter((j) => j.state !== "error");
  const failed = unfinished.filter((j) => j.state === "error");
  const done = p.jobs.length - unfinished.length;
  const total = p.jobs.reduce((a, j) => a + j.file.size, 0);
  const sent = p.jobs.reduce((a, j) => a + (j.state === "done" ? j.file.size : Math.min(j.done, j.file.size)), 0);

  // bytes per second over the last 30 seconds
  const now = Date.now();
  const sm = samples.current;
  if (!sm.length || sm[sm.length - 1].b !== sent) sm.push({ t: now, b: sent });
  while (sm.length > 2 && now - sm[0].t > 30_000) sm.shift();
  const rate = running.length && sm.length > 1 && now - sm[0].t > 3000 ? (sent - sm[0].b) / ((now - sm[0].t) / 1000) : 0;
  const left = rate > 0 ? (total - sent) / rate : 0;

  // when everything finished cleanly, the window goes away by itself after a moment
  useEffect(() => {
    if (unfinished.length || !done) return;
    const t = setTimeout(p.close, 6000);
    return () => clearTimeout(t);
  }, [unfinished.length, done]);

  const title = running.length
    ? `Uploading ${running.length === 1 ? "1 file" : `${running.length} files`}`
    : failed.length ? `${failed.length === 1 ? "1 upload" : `${failed.length} uploads`} stopped` : `${done === 1 ? "1 file" : `${done} files`} uploaded`;
  const detail = running.length
    ? [`${bytes(sent)} of ${bytes(total)}`, rate > 0 && `${bytes(rate)}/s`, rate > 0 && `${duration(left)} left`].filter(Boolean).join(" · ")
    : done ? "Encrypted and uploaded" : "";
  const pct = total ? Math.round((sent / total) * 100) : 0;
  const rows = [...unfinished.filter((j) => j.state === "working"), ...failed, ...unfinished.filter((j) => j.state === "queued")];

  return (
    <section class={"uploadpanel" + (p.lifted ? " lifted" : "") + (open ? "" : " closed")} aria-label="Uploads">
      <header class="uphead">
        <div class="uptitle">
          <strong>{title}</strong>
          {detail && <span class="small">{detail}</span>}
        </div>
        <button class="iconbtn" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-label={open ? "Collapse uploads" : "Show uploads"}><span class={"upchev" + (open ? "" : " up")}><Icon name="chevdown" size={20} /></span></button>
        {running.length ? (
          <button class="iconbtn" onClick={() => p.cancel(unfinished.map((j) => j.key))} aria-label="Cancel all uploads" title="Cancel all"><Icon name="x" size={20} /></button>
        ) : (
          <button class="iconbtn" onClick={() => (failed.length ? p.cancel(failed.map((j) => j.key)) : p.close())} aria-label="Close" title="Close"><Icon name="x" size={20} /></button>
        )}
      </header>
      {running.length > 0 && (
        <div class="track uptrack" role="progressbar" aria-label="Upload progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><div class="fill" style={{ width: `${pct}%` }} /></div>
      )}
      {open && unfinished.length > 0 && (
        <ul class="jobs">
          {rows.slice(0, ROWS).map((j) => {
            const jp = Math.round((j.done / j.total) * 100);
            return (
              <li key={j.key}>
                <div class="jobhead">
                  <span class="jobname" dir="auto" title={j.name}>{j.name}</span>
                  <button class="iconbtn tiny" onClick={() => p.cancel([j.key])} aria-label={`Cancel ${j.name}`} title="Cancel"><Icon name="x" size={16} /></button>
                </div>
                <span class="small jobstate">
                  {j.state === "queued" ? `Waiting · ${bytes(j.file.size)}` : j.state === "error" ? "Stopped" : `Encrypting and uploading · ${bytes(Math.min(j.done, j.file.size))} of ${bytes(j.file.size)}`}
                </span>
                {j.state !== "queued" && (
                  <div class="track" role="progressbar" aria-label={`Upload progress for ${j.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={jp}>
                    <div class={"fill" + (j.state === "error" ? " err" : "")} style={{ width: `${jp}%` }} />
                  </div>
                )}
                {j.error && <p class="error" role="alert">{j.error}{j.retryable ? " It continues by itself once the server is reachable." : ""} <button class="link" onClick={() => p.retry(j)}>Try again</button></p>}
              </li>
            );
          })}
          {rows.length > ROWS && <li class="jobnote small">and {rows.length - ROWS} more waiting</li>}
          {running.length > 0 && <li class="jobnote small">Keep this page open until uploads finish. A stopped upload resumes where it left off.</li>}
        </ul>
      )}
    </section>
  );
}
