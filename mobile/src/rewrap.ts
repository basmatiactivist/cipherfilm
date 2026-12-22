// Item keys of version 2 (sealed to the account's X25519 key alone by the background backup) are moved off X25519 when
// the unlocked app meets them (docs/CRYPTO.md section 3, "Sealed blobs, version 3"): wrapped again under the master key
// as version 1, checked to open back to the same key, and sent with POST /api/items/{id}/rewrap (the server only ever
// replaces a version 2 key by a version 1 key). Only this phone's own uploads (ownUploads.ts provablyOwn): a version 2
// key may have been made by anyone holding the public key, the server included, and a version 1 key counts as made by
// the owner's devices. A few at a time, each once per unlock; 404 and 409 (gone, or moved already) are quiet, and after
// a few other failures in a row (or many 404s: a server from before version 3) it waits for the next unlock.
import { getSodium, b64 } from "@crypto/sodium";
import { unwrapItemKey, wrapItemKey } from "@crypto/item";
import { api, ApiError } from "./api";
import { onWipe, session } from "./session";
import { noteOwnUpload, provablyOwn } from "./ownUploads";

interface Job { id: string; wrapped: string; key: Uint8Array }

const queue = new Map<string, Job>();
const seen = new Set<string>(); // queued or tried in this unlock
let failures = 0;
let missing = 0; // 404s in a row
let givenUp = false;
let gen = 0;
let running: Promise<void> | null = null;

export const REWRAP_BATCH = 20;
export const REWRAP_GAP_MS = 250;
export const REWRAP_MAX_FAILURES = 3;
/** 404 after 404: a server from before version 3 (no such route), not items gone one after the other */
export const REWRAP_MAX_MISSING = 5;

/** An opened item key whose wrapped form is version 2: queued once per unlock (a copy of the key, wiped when done). */
export function noteSealedV2(id: string, wrappedB64: string, itemKey: Uint8Array) {
  if (givenUp || seen.has(id) || itemKey.length !== 32) return;
  seen.add(id);
  queue.set(id, { id, wrapped: wrappedB64, key: itemKey.slice() });
}

/** Works through the queue in the background; the same promise while it runs. `done` hears of every key moved. */
export function kickRewrap(done?: (id: string, wrappedB64: string) => void): Promise<void> {
  if (done) onDone = done;
  if (!queue.size || givenUp) return running ?? Promise.resolve();
  running ??= drain(gen).catch(() => {}).finally(() => { running = null; });
  return running;
}
let onDone: ((id: string, wrappedB64: string) => void) | undefined;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function drain(mine: number) {
  const s = await getSodium();
  while (queue.size && !givenUp && mine === gen) {
    const { masterKey: master, me } = session();
    if (!master || !me) return;
    const batch = [...queue.values()].slice(0, REWRAP_BATCH);
    const own = await provablyOwn(me.user.id, batch.map((j) => ({ id: j.id, wrapped: j.wrapped })));
    for (const j of batch) {
      if (mine !== gen || session().masterKey !== master) return; // locked meanwhile: the wipe zeroed the rest
      queue.delete(j.id);
      try {
        if (!own.has(j.id)) continue;
        const w = wrapItemKey(s, j.key, master, j.id);
        const back = unwrapItemKey(s, w, master, j.id);
        const same = s.memcmp(back, j.key);
        s.memzero(back);
        if (!same) continue;
        const wb = b64(s, w);
        try {
          await api("POST", `/api/items/${j.id}/rewrap`, { wrapped_item_key: wb });
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) { failures = 0; missing = 0; continue; } // moved already
          if (e instanceof ApiError && e.status === 404) { // gone, or a server that can't do it
            failures = 0;
            if (++missing >= REWRAP_MAX_MISSING) { giveUp(); return; }
            continue;
          }
          if (++failures >= REWRAP_MAX_FAILURES) { giveUp(); return; } // an older server, offline: at the next unlock
          continue;
        }
        failures = 0; missing = 0;
        if (mine !== gen) return;
        // still this phone's own upload, with the key as the server has it now
        await noteOwnUpload(me.user.id, j.id, wb);
        onDone?.(j.id, wb);
      } finally {
        s.memzero(j.key);
      }
      await wait(REWRAP_GAP_MS);
    }
  }
}

/** Nothing more in this unlock: the keys still queued are wiped (the next unlock opens and queues them again). */
function giveUp() {
  givenUp = true;
  for (const j of queue.values()) j.key.fill(0);
  queue.clear();
}

function forget() {
  gen++;
  for (const j of queue.values()) j.key.fill(0);
  queue.clear();
  seen.clear();
  failures = 0;
  missing = 0;
  givenUp = false;
}

onWipe(forget);

/** For tests: what is queued, and whether it gave up for this unlock. */
export const rewrapState = () => ({ queued: [...queue.keys()], givenUp, failures });
export const resetRewrap = forget;
