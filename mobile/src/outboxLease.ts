// Folders of the outbox (outbox.ts) that an upload or an edit is still reading: a collage or animation going up
// (create.ts), an original decrypted for an edit (edit.ts). The clean-ups that run while the app is open (coming back to
// the foreground, a new share) skip them; a lock still empties everything (the upload stops then anyway).
//
// Held in memory, and as a small lease file in the folder whose time is renewed every minute: the native sweep
// (Outbox.kt) goes by the newest file date in a folder, so a held folder stays fresh for it, and a crashed run's folder
// goes like any other once its lease stops being renewed. A lease counts for at most MAX_MS from when it was taken,
// renewed or not, so nothing decrypted outlives a day however an upload hangs.
import { Directory, File } from "expo-file-system";

export const LEASE = ".lease";
/** How often a held folder's lease is renewed. */
export const BEAT_MS = 60_000;
/** The longest a lease keeps its folder, from when it was taken (also Outbox.kt LEASE_MAX_MS). */
export const MAX_MS = 24 * 60 * 60 * 1000;

const held = new Map<string, { started: number; timer: ReturnType<typeof setInterval> }>();
const norm = (uri: string) => uri.replace(/\/+$/, "");

function writeLease(dir: Directory, started: number, now: number) {
  try {
    const f = new File(dir, LEASE);
    if (!f.exists) f.create();
    f.write(JSON.stringify({ started, beat: now }));
  } catch { /* the in-memory hold still counts for the app's own clean-ups */ }
}

/** Holds `dir` while it is in use; call the result once it isn't (before deleting the folder). */
export function holdOutbox(dir: Directory, clock: () => number = Date.now): () => void {
  const uri = norm(dir.uri);
  const started = clock();
  writeLease(dir, started, started);
  const timer = setInterval(() => writeLease(dir, started, clock()), BEAT_MS);
  held.set(uri, { started, timer });
  return () => {
    const h = held.get(uri);
    if (h?.timer === timer) { clearInterval(timer); held.delete(uri); }
    try { const f = new File(dir, LEASE); if (f.exists) f.delete(); } catch { /* goes with its folder */ }
  };
}

/** The folders held now and not past MAX_MS. */
export function heldNow(now = Date.now()): string[] {
  return [...held].filter(([, h]) => now - h.started < MAX_MS).map(([u]) => u);
}

/** Whether anything is held (the image editor's own output folder is left alone then: edit.ts renders into it). */
export const anyHeld = (now = Date.now()) => heldNow(now).length > 0;

/** Empties `root` except the folders held (and the folders on the way to them). A folder of a crashed run (a lease
 *  file, but no hold in this app) or a hold past MAX_MS goes like everything else. */
export function pruneOutbox(root: Directory, now = Date.now()): void {
  if (!root.exists) return;
  const keep = heldNow(now);
  if (!keep.length) { root.delete(); return; }
  const walk = (dir: Directory) => {
    for (const e of dir.list()) {
      const u = norm(e.uri);
      if (keep.includes(u)) continue;
      try {
        if (e instanceof Directory && keep.some((k) => k.startsWith(u + "/"))) walk(e);
        else e.delete();
      } catch { /* the next clean-up tries again */ }
    }
  };
  walk(root);
}

/** Drops every hold (tests, and a sign-out: nothing of the session goes on). */
export function forgetHolds() {
  for (const [, h] of held) clearInterval(h.timer);
  held.clear();
}
