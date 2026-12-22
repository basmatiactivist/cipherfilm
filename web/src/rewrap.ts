import { api, ApiError, Dropped } from "./api";
import { b64, type Sodium } from "./crypto/sodium";
import { SEALED, unwrapItemKey, wrapItemKey } from "./crypto/item";
import { mem } from "./state";

// Item keys the phone's background backup sealed to the account's X25519 key (version 2) are moved off X25519 when
// this browser meets them (docs/CRYPTO.md section 3): wrapped again under the master key as version 1, checked to
// open to the same key, and sent with POST /api/items/{id}/rewrap, which only ever replaces a version 2 key. Quietly,
// in the background, a few at a time; the list on screen never waits for it.

/** At most this many rewraps on their way at once. */
export const IN_FLIGHT = 2;
/** After this many failures in a row (other than "already done" or "gone") this session stops trying. */
export const MAX_FAILURES = 3;

interface Job { s: Sodium; id: string; key: Uint8Array; master: Uint8Array; done?: (wrapped: string) => void }

let queue: Job[] = [];
/** ids queued, running or finished this session: each is tried once */
let seen = new Set<string>();
let running = 0;
let failures = 0;
let stopped = false;

/** Whether an item key as the server lists it is a version 2 one, the kind to move. */
export const isSealedV2 = (wrapped: Uint8Array) => wrapped[0] === SEALED;

/** Queues a version 2 item key, opened as itemKey under this master key, to be wrapped again as version 1; done gets
 *  the new wrapped key once the server took it. The key is copied: the caller may wipe its own. */
export function queueRewrap(s: Sodium, id: string, itemKey: Uint8Array, master: Uint8Array, done?: (wrapped: string) => void) {
  if (stopped || seen.has(id)) return;
  seen.add(id);
  queue.push({ s, id, key: itemKey.slice(), master, done });
  pump();
}

function pump() {
  while (!stopped && running < IN_FLIGHT && queue.length) {
    const job = queue.shift()!;
    running++;
    // in a later task, after the current work (a list being decrypted and drawn), never inside it
    void new Promise((r) => setTimeout(r, 0))
      .then(() => run(job))
      .finally(() => {
        job.key.fill(0);
        running--;
        pump();
      });
  }
}

async function run(job: Job): Promise<void> {
  const sodium = job.s;
  if (stopped || mem.masterKey !== job.master) return; // locked or signed out meanwhile
  let wrapped: Uint8Array;
  try {
    wrapped = wrapItemKey(sodium, job.key, job.master, job.id);
    const back = unwrapItemKey(sodium, wrapped, job.master, job.id);
    const same = sodium.memcmp(back, job.key);
    back.fill(0);
    if (!same) return;
  } catch {
    return;
  }
  const text = b64(sodium, wrapped);
  try {
    await api("POST", `/api/items/${job.id}/rewrap`, { wrapped_item_key: text });
    failures = 0;
    if (mem.masterKey === job.master) job.done?.(text);
  } catch (e) {
    if (e instanceof Dropped) return; // the session went: forgetRewrap has cleared the rest
    // already moved (another device, or the key is not version 2 any more) or the item is gone: nothing to do
    if (e instanceof ApiError && (e.status === 409 || e.status === 404)) return;
    if (++failures >= MAX_FAILURES) stopRewrap();
  }
}

function stopRewrap() {
  stopped = true;
  for (const j of queue) j.key.fill(0);
  queue = [];
}

/** At lock and sign-out: queued keys are wiped, and the next session starts afresh. */
export function forgetRewrap() {
  for (const j of queue) j.key.fill(0);
  queue = [];
  seen = new Set();
  failures = 0;
  stopped = false;
}

/** For tests: how far the queue is. */
export const rewrapState = () => ({ queued: queue.length, running, failures, stopped, seen: seen.size });
