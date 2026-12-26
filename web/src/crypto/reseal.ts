import type { Sodium } from "./sodium";
import { openSealedItemKeyV3, sealItemKeyV3, unwrapItemKey, wrapItemKey } from "./item";
import type { KemPair } from "./sealed";

// Leftover version-2 item keys (sealed to X25519 alone, docs/CRYPTO.md section 3) moved off X25519 by an unlocked
// client of the owner (POST /api/items/{id}/rewrap; web/src/rewrap.ts, mobile/src/rewrap.ts). Two targets:
//  - version 1 (under the master key) only for the uploading phone's own uploads (mobile/src/ownUploads.ts
//    provablyOwn): version 1 counts as made by the owner's devices (Free up space, the location), and a version-2 key
//    may have been made by anyone holding the public key, the server included;
//  - version 3 (sealed again to the account's X-Wing key) for every other one: still a key anyone holding a public key
//    could have made, so nothing counts as the owner's that didn't before, but no longer X25519 alone.
// The new key is checked to open back to the very item key before it is sent: a wrong one would lose the item.

/** How long a version-2 key is left to the phone that uploaded it before another client seals it again to version 3
 *  (seconds since the server's created_at): a phone still in use moves its own uploads to version 1 when it is next
 *  unlocked; once another device has moved one to version 3 that phone no longer knows it as its own (docs/CRYPTO.md
 *  section 3 says why 90 days). */
export const RESEAL_AFTER_S = 90 * 86400;

/** Whether the server says no signed-in Android app of the account is too old to open version 3 (older than 2.15.0,
 *  or one that didn't say its version): only an explicit false counts; a server that doesn't say (2.15.0) never. */
export const noOldReaders = (me: { old_android_apps?: boolean } | null | undefined): boolean => me?.old_android_apps === false;

/** Whether a version-2 key is old enough for a client other than its uploader (createdAt: the server's, in seconds). */
export const resealDue = (createdAt: number, nowMs: number = Date.now()): boolean =>
  Number.isFinite(createdAt) && createdAt > 0 && nowMs / 1000 - createdAt >= RESEAL_AFTER_S;

/** The item key sealed again to version 3 with the account's X-Wing pair (computed from the master key, never the
 *  server's copy of the public key), checked to open back to the same key for the same item. Throws when it doesn't. */
export function resealV3(s: Sodium, itemKey: Uint8Array, kem: KemPair, itemId: string): Uint8Array {
  const w = sealItemKeyV3(s, itemKey, kem.pk, itemId);
  const back = openSealedItemKeyV3(s, w, kem, itemId);
  const same = back.length === itemKey.length && s.memcmp(back, itemKey);
  s.memzero(back);
  if (!same) throw new Error("the new key doesn't open to the same item key");
  return w;
}

/** The item key wrapped again under the master key (version 1), checked the same way. Throws when it doesn't. */
export function rewrapV1(s: Sodium, itemKey: Uint8Array, master: Uint8Array, itemId: string): Uint8Array {
  const w = wrapItemKey(s, itemKey, master, itemId);
  const back = unwrapItemKey(s, w, master, itemId);
  const same = back.length === itemKey.length && s.memcmp(back, itemKey);
  s.memzero(back);
  if (!same) throw new Error("the new key doesn't open to the same item key");
  return w;
}
