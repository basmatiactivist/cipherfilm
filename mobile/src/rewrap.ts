// Item keys of version 2 (sealed to the account's X25519 key alone by the background backup) are moved off X25519 when
// the unlocked app meets them (docs/CRYPTO.md section 3, "Sealed blobs, version 3"), with POST /api/items/{id}/rewrap
// (the server replaces a version 2 key by a version 1 or a version 3 key, a version 3 key only by a version 1 key). This
// phone's own uploads (ownUploads.ts provablyOwn) are wrapped again under the master key as version 1, as made by the
// owner's devices: those sealed as version 2 by an earlier backup, and those its background backup sealed as version 3
// (it has no master key), which would otherwise stay sealed ones for good (the web doesn't edit them, and their
// metadata versions are among those that make room in the version store). A version 3 key that isn't this phone's
// own stays as it is. Any
// other one, once older than RESEAL_AFTER_S (left that long to the phone that uploaded it), is sealed again to the
// account's X-Wing key as version 3: a version 2 key may have been made by anyone holding the public key, the server
// included, so it must not become a version 1 key here, but it needn't stay X25519-only either (@crypto/reseal). Either
// is checked to open back to the same key before it is sent. A few at a time, each once per unlock; 404 and 409 (gone,
// or moved already, maybe by another device) are quiet; after a few other failures in a row (or many 404s: a server
// from before version 3) it waits for the next unlock, and 400 or 413 for a version 3 key (a server that takes only
// version 1, the storage limit) stop the version 3 ones until then.
import { getSodium, b64 } from "@crypto/sodium";
import { kemKeyPair } from "@crypto/sealed";
import { noOldReaders, resealDue, resealV3, rewrapV1 } from "@crypto/reseal";
import { api, ApiError } from "./api";
import { onWipe, session } from "./session";
import { noteOwnUpload, provablyOwn } from "./ownUploads";

interface Job { id: string; wrapped: string; key: Uint8Array; createdAt: number; v3?: boolean }

const queue = new Map<string, Job>();
const seen = new Set<string>(); // queued or tried in this unlock
let failures = 0;
let missing = 0; // 404s in a row
let givenUp = false;
let noV3 = false; // the server took no version 3 key in this unlock (400, 413)
let gen = 0;
let running: Promise<void> | null = null;

export const REWRAP_BATCH = 20;
export const REWRAP_GAP_MS = 250;
export const REWRAP_MAX_FAILURES = 3;
/** 404 after 404: a server from before version 3 (no such route), not items gone one after the other */
export const REWRAP_MAX_MISSING = 5;

/** An opened item key whose wrapped form is version 2 (and which opened the item's metadata): queued once per unlock
 *  (a copy of the key, wiped when done). createdAt: the server's, in seconds. */
export function noteSealedV2(id: string, wrappedB64: string, itemKey: Uint8Array, createdAt: number) {
  if (givenUp || seen.has(id) || itemKey.length !== 32) return;
  seen.add(id);
  queue.set(id, { id, wrapped: wrappedB64, key: itemKey.slice(), createdAt });
}

/** An opened item key whose wrapped form is version 3 (and which opened the item's metadata): queued once per unlock,
 *  moved to version 1 only if it is this phone's own upload with the very key it sent (provablyOwn), else left alone. */
export function noteSealedV3(id: string, wrappedB64: string, itemKey: Uint8Array, createdAt: number) {
  if (givenUp || seen.has(id) || itemKey.length !== 32) return;
  seen.add(id);
  queue.set(id, { id, wrapped: wrappedB64, key: itemKey.slice(), createdAt, v3: true });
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
    const kem = kemKeyPair(s, master); // from the master key, never the server's copy of the public key
    try {
      for (const j of batch) {
        if (mine !== gen || session().masterKey !== master) return; // locked meanwhile: the wipe zeroed the rest
        queue.delete(j.id);
        try {
          const mine1 = own.has(j.id);
          if (j.v3 && !mine1) continue; // version 3 already: only this phone's own upload goes on, to version 1
          // not this phone's: version 3, once the phone that uploaded it had its time (and the server takes it)
          // and never while an Android app of the account too old to open version 3 is signed in (old_android_apps)
          if (!mine1 && (noV3 || !noOldReaders(session().me) || !resealDue(j.createdAt))) continue;
          let w: Uint8Array;
          try { w = mine1 ? rewrapV1(s, j.key, master, j.id) : resealV3(s, j.key, kem, j.id); } catch { continue; } // only one that opens to the same key
          const wb = b64(s, w);
          try {
            await api("POST", `/api/items/${j.id}/rewrap`, { wrapped_item_key: wb });
          } catch (e) {
            if (!mine1 && e instanceof ApiError && e.code === "old_android_apps") { noV3 = true; continue; } // the server knows of an older Android app
            if (e instanceof ApiError && e.status === 409) { failures = 0; missing = 0; continue; } // moved already
            if (e instanceof ApiError && e.status === 404) { // gone, or a server that can't do it
              failures = 0;
              if (++missing >= REWRAP_MAX_MISSING) { giveUp(); return; }
              continue;
            }
            if (!mine1 && e instanceof ApiError && (e.status === 400 || e.status === 413)) { noV3 = true; continue; } // an older server, or full
            if (++failures >= REWRAP_MAX_FAILURES) { giveUp(); return; } // an older server, offline: at the next unlock
            continue;
          }
          failures = 0; missing = 0;
          if (mine !== gen) return;
          // still this phone's own upload, with the key as the server has it now; a version 3 one is not (and never was)
          if (mine1) await noteOwnUpload(me.user.id, j.id, wb);
          onDone?.(j.id, wb);
        } finally {
          s.memzero(j.key);
        }
        await wait(REWRAP_GAP_MS);
      }
    } finally {
      s.memzero(kem.sk);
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
  noV3 = false;
}

onWipe(forget);

/** For tests: what is queued, and whether it gave up for this unlock. */
export const rewrapState = () => ({ queued: [...queue.keys()], givenUp, failures, noV3 });
export const resetRewrap = forget;
