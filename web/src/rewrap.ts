// Leftover version-2 item keys (sealed to X25519 alone by an earlier version's background backup, docs/CRYPTO.md
// section 3) are sealed again to the account's X-Wing key (version 3) when this browser, unlocked, meets them, so items
// from a phone that is no longer used don't stay X25519-only forever. Never to version 1: that counts as made by the
// owner's devices, and this browser can't tell a sealed key the phone made from one anyone holding the public key
// (the server included) made (crypto/reseal.ts). Only keys older than RESEAL_AFTER_S, so the uploading phone, if still
// in use, moves its own to version 1 first; the server replaces only a version-2 key, and only if it is still the one
// it has (409 otherwise: another device was quicker). A few at a time, each once per unlock; 404 and 409 are quiet;
// 400 (a server from before that takes only version 1), 413 (the storage limit) or a few other failures in a row stop
// it until the next unlock. Nothing at all while the server says a signed-in Android app of the account is older than
// 2.15.0 or didn't say its version (old_android_apps): such an app can't open version 3 keys.
import { api, ApiError } from "./api";
import { kemKeyPair } from "./crypto/sealed";
import { noOldReaders, resealDue, resealV3 } from "./crypto/reseal";
import { b64, getSodium } from "./crypto/sodium";
import { mem } from "./state";

interface Job { id: string; key: Uint8Array }

const queue = new Map<string, Job>();
const seen = new Set<string>(); // queued or tried in this unlock
let failures = 0;
let givenUp = false;
let gen = 0;
let running: Promise<void> | null = null;

export const RESEAL_BATCH = 20;
export const RESEAL_GAP_MS = 250;
export const RESEAL_MAX_FAILURES = 3;

/** Whether the server knows version 3 at all (its account bundle has kem_pubkey, even ""): only then is it asked. */
const serverHasKem = () => !!mem.me && "kem_pubkey" in mem.me;

/** An item whose key is version 2 and opened (and its metadata with it): queued once per unlock if old enough. The
 *  key is copied (wiped when done). */
export function noteSealedV2(id: string, createdAt: number, itemKey: Uint8Array, nowMs = Date.now()) {
  if (givenUp || seen.has(id) || itemKey.length !== 32 || !serverHasKem() || !noOldReaders(mem.me) || !resealDue(createdAt, nowMs)) return;
  seen.add(id);
  queue.set(id, { id, key: itemKey.slice() });
}

/** Works through the queue in the background; the same promise while it runs. */
export function kickReseal(): Promise<void> {
  if (!queue.size || givenUp) return running ?? Promise.resolve();
  running ??= drain(gen).catch(() => {}).finally(() => { running = null; });
  return running;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function drain(mine: number) {
  const s = await getSodium();
  while (queue.size && !givenUp && mine === gen) {
    const master = mem.masterKey;
    if (!master) return;
    if (!noOldReaders(mem.me)) { giveUp(); return; } // an older Android app signed in meanwhile
    const batch = [...queue.values()].slice(0, RESEAL_BATCH);
    const kem = kemKeyPair(s, master); // from the master key, never the server's copy of the public key
    try {
      for (const j of batch) {
        if (mine !== gen || mem.masterKey !== master) return; // locked meanwhile: the wipe zeroed the rest
        queue.delete(j.id);
        try {
          let w: Uint8Array;
          try { w = resealV3(s, j.key, kem, j.id); } catch { continue; } // never sent unless it opens to the same key
          try {
            await api("POST", `/api/items/${j.id}/rewrap`, { wrapped_item_key: b64(s, w) });
            failures = 0;
          } catch (e) {
            if (e instanceof ApiError && e.code === "old_android_apps") { giveUp(); return; } // the server knows of an older Android app
            if (e instanceof ApiError && (e.status === 409 || e.status === 404)) { failures = 0; continue; } // moved already, or gone
            if (e instanceof ApiError && (e.status === 400 || e.status === 413)) { giveUp(); return; } // an older server, or full
            if (++failures >= RESEAL_MAX_FAILURES) { giveUp(); return; } // offline: at the next unlock
            continue;
          }
        } finally {
          s.memzero(j.key);
        }
        await wait(RESEAL_GAP_MS);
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

/** At every lock and sign-out (items.ts forgetDecrypted): the queue and its keys go. */
export function forgetReseal() {
  gen++;
  for (const j of queue.values()) j.key.fill(0);
  queue.clear();
  seen.clear();
  failures = 0;
  givenUp = false;
}

/** For tests: what is queued, and whether it gave up for this unlock. */
export const resealState = () => ({ queued: [...queue.keys()], givenUp, failures });
