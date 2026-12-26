// Which sealed version the phone writes (docs/CRYPTO.md section 3, "Sealed blobs, version 3 (post-quantum)"). The
// formats themselves are the web client's (@crypto/sealed, @crypto/item, @crypto/search); here is only the choice:
// version 3 (X-Wing), to the X-Wing key computed from the master key (pinned for the background). Version 2 (X25519
// alone) is never written any more: without the X-Wing key, nothing is sealed (the background pauses and says why).
import type { Sodium } from "@crypto/sodium";
import { kemKeyPair, KEM_PK_LEN } from "@crypto/sealed";
import { sealItemKeyV3 } from "@crypto/item";
import { sealIndexEntryV3, type IndexEntry } from "@crypto/search";

/** The first byte of a wrapped item key or an index entry sealed to the X25519 key alone (only read, and sealed again). */
export const SEALED_V2 = 2;
/** The first byte of one sealed to the X-Wing key (version 3): what the background backup writes. */
export const SEALED_V3 = 3;

/** Whether the server knows version 3: the account bundle it sent has the kem_pubkey field at all (even ""). An older
 *  server has no such field, and refuses version 3 item keys (1209 bytes) at finalize. */
export const serverHasKem = (bundle: unknown): boolean => typeof bundle === "object" && bundle !== null && "kem_pubkey" in bundle;

/** Where something without the master key seals to: the account's X-Wing key, as computed from the master key. */
export interface SealTo { kemPk: Uint8Array }

export const sealItemKeyTo = (s: Sodium, itemKey: Uint8Array, to: SealTo, itemId: string): Uint8Array =>
  sealItemKeyV3(s, itemKey, to.kemPk, itemId);

export const sealIndexEntryTo = (s: Sodium, entry: IndexEntry, to: SealTo, itemId: string): Uint8Array =>
  sealIndexEntryV3(s, entry, to.kemPk, itemId);

/** The X-Wing public key to pin, as base64: only ever the one computed from the master key. The server's copy (the
 *  bundle's kem_pubkey) is never taken; `differs` says it must be set again (missing, or not this account's). */
export function pinnableKem(s: Sodium, master: Uint8Array, serverKemB64: string | undefined): { kemPubkey: string; differs: boolean } {
  const kp = kemKeyPair(s, master);
  s.memzero(kp.sk);
  const kemPubkey = s.to_base64(kp.pk, s.base64_variants.URLSAFE_NO_PADDING);
  let differs = true;
  try { differs = !serverKemB64 || !s.memcmp(s.from_base64(serverKemB64, s.base64_variants.URLSAFE_NO_PADDING), kp.pk); } catch { /* not base64: differs */ }
  return { kemPubkey, differs };
}

/** The X-Wing key to pin for the background given the bundle the server sent: none where the server doesn't know
 *  version 3 (the background then pauses until it does). */
export const kemToPin = (s: Sodium, master: Uint8Array, bundle: { kem_pubkey?: string }): string | undefined =>
  serverHasKem(bundle) ? pinnableKem(s, master, bundle.kem_pubkey).kemPubkey : undefined;

/** Why the background seals nothing: the server doesn't know version 3 (its bundle has no kem_pubkey field: one
 *  from before 2.15.0, rolled back, or trying to have the phone write version 2), or no X-Wing key is pinned on the
 *  phone yet (backup or search turned on by an older version of the app, or with such a server, and the app not
 *  unlocked since: the next unlock pins it, postQuantum.ts). */
export type Paused = "server" | "unpinned";

/** What the background seals to (it has no master key, only what was pinned): version 3 with the pinned X-Wing key, and
 *  only while the server knows version 3. Otherwise nothing is written, never version 2: why, for the person. */
export function backgroundSealTo(s: Sodium, pinnedB64: string | undefined, bundle: unknown): SealTo | Paused {
  if (!serverHasKem(bundle)) return "server";
  const kemPk = pinnedKem(s, pinnedB64);
  return kemPk ? { kemPk } : "unpinned";
}

/** A pinned X-Wing key as stored (base64), checked for its length; null when none is pinned or it is unusable. */
export function pinnedKem(s: Sodium, b64: string | undefined): Uint8Array | null {
  if (!b64) return null;
  try {
    const k = s.from_base64(b64, s.base64_variants.URLSAFE_NO_PADDING);
    return k.length === KEM_PK_LEN ? k : null;
  } catch { return null; }
}
