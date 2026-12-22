// Which sealed version the phone writes (docs/CRYPTO.md section 3, "Sealed blobs, version 3 (post-quantum)"). The
// formats themselves are the web client's (@crypto/sealed, @crypto/item, @crypto/search); here is only the choice:
// version 3 (X-Wing) where the server can take it and the X-Wing key is known on the phone, version 2 (X25519) else.
import type { Sodium } from "@crypto/sodium";
import { kemKeyPair, KEM_PK_LEN } from "@crypto/sealed";
import { sealItemKey, sealItemKeyV3 } from "@crypto/item";
import { sealIndexEntry, sealIndexEntryV3, type IndexEntry } from "@crypto/search";

/** The first byte of a wrapped item key or an index entry sealed to the X25519 key alone. */
export const SEALED_V2 = 2;

/** Whether the server knows version 3: the account bundle it sent has the kem_pubkey field at all (even ""). An older
 *  server has no such field, and refuses version 3 item keys (1209 bytes) at finalize. */
export const serverHasKem = (bundle: unknown): boolean => typeof bundle === "object" && bundle !== null && "kem_pubkey" in bundle;

/** Where something without the master key seals to: the X25519 key always, the X-Wing key once it is pinned. */
export interface SealTo { pk: Uint8Array; kemPk?: Uint8Array | null }

/** Version 3 when an X-Wing key is given, version 2 until then. */
export const sealItemKeyTo = (s: Sodium, itemKey: Uint8Array, to: SealTo, itemId: string): Uint8Array =>
  to.kemPk ? sealItemKeyV3(s, itemKey, to.kemPk, itemId) : sealItemKey(s, itemKey, to.pk, itemId);

export const sealIndexEntryTo = (s: Sodium, entry: IndexEntry, to: SealTo, itemId: string): Uint8Array =>
  to.kemPk ? sealIndexEntryV3(s, entry, to.kemPk, itemId) : sealIndexEntry(s, entry, to.pk, itemId);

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
 *  version 3 (the background then keeps writing version 2). */
export const kemToPin = (s: Sodium, master: Uint8Array, bundle: { kem_pubkey?: string }): string | undefined =>
  serverHasKem(bundle) ? pinnableKem(s, master, bundle.kem_pubkey).kemPubkey : undefined;

/** What the background seals to (it has no master key, only what was pinned): version 3 with the pinned X-Wing key,
 *  version 2 while none is pinned (backup or search turned on with a server from before version 3, or by an older
 *  version of the app and not unlocked since). Once a key is pinned it never goes back to version 2: null when the
 *  server's bundle no longer has kem_pubkey, which only a server trying to have the phone write version 2 again (or one
 *  rolled back) does; nothing is written then. */
export function backgroundSealTo(s: Sodium, pk: Uint8Array, pinnedB64: string | undefined, bundle: unknown): SealTo | null {
  const kemPk = pinnedKem(s, pinnedB64);
  if (kemPk) return serverHasKem(bundle) ? { pk, kemPk } : null;
  return { pk, kemPk: null };
}

/** A pinned X-Wing key as stored (base64), checked for its length; null when none is pinned or it is unusable. */
export function pinnedKem(s: Sodium, b64: string | undefined): Uint8Array | null {
  if (!b64) return null;
  try {
    const k = s.from_base64(b64, s.base64_variants.URLSAFE_NO_PADDING);
    return k.length === KEM_PK_LEN ? k : null;
  } catch { return null; }
}
