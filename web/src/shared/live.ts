// Live updates, the parts both apps share (web/src/live.ts, mobile/src/live.ts: @shared/live): the lists a ping can
// name, and how pings are merged into runs. Each app keeps its own transport (EventSource in the browser, a streaming
// fetch on the phone).
//
// "notices": a new sign-in or an admin's change for the person to see; "reviews": the custom reviews document;
// "comments": comments or hearts in a shared album, or a block or unblock
export type Topic = "items" | "trash" | "albums" | "people" | "index" | "notices" | "reviews" | "shares" | "contacts" | "comments";
export const ALL: Topic[] = ["items", "trash", "albums", "people", "index", "notices", "reviews", "shares", "contacts", "comments"];

export interface Clock {
  setTimeout: (f: () => void, ms: number) => unknown;
  clearTimeout: (t: any) => void;
  now: () => number;
}
export const realClock: Clock = { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t), now: () => Date.now() };

/** Runs `run` for what was pinged: `delay` after the first ping (so a burst arrives as one), never two at once, and
 *  at least `gap` apart or twice as long as the last run took (a big library takes a while to load; another device's
 *  import must not keep this one loading it). Pings that come in meanwhile are merged into the next run. */
export function coalesce(run: (what: Set<Topic>) => Promise<unknown>, opts: { delay?: number; gap?: number } = {}, clock: Clock = realClock) {
  const delay = opts.delay ?? 300, gap = opts.gap ?? 1500;
  let pending = new Set<Topic>();
  let timer: unknown = null;
  let running = false;
  let lastEnd = -Infinity, lastTook = 0;
  let stopped = false;
  const schedule = () => {
    if (timer !== null || running || stopped || !pending.size) return;
    timer = clock.setTimeout(fire, Math.max(delay, lastEnd + Math.max(gap, 2 * lastTook) - clock.now()));
  };
  const fire = async () => {
    timer = null;
    if (stopped) return;
    const what = pending;
    pending = new Set();
    running = true;
    const began = clock.now();
    try { await run(what); } catch { /* the next ping tries again */ }
    running = false;
    lastEnd = clock.now();
    lastTook = lastEnd - began;
    schedule();
  };
  return {
    ping(what: Iterable<Topic>) { for (const t of what) pending.add(t); schedule(); },
    stop() { stopped = true; if (timer !== null) clock.clearTimeout(timer); timer = null; },
  };
}
