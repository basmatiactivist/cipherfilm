// The owner's copy of a link (docs/SHARING.md section 4.2), under the master key, never readable by the server: the
// shared code's format (@crypto/link wrapLinkOwnerCopy / openLinkOwnerKeys), the same bytes as the web's.
//
//   every link made here:  wrap(f || K_L, masterKey, "wrap/link/own", link_id)    64-byte plaintext, 105 bytes
//   the first form:        wrap(f, masterKey, "wrap/link/own", link_id)           32-byte plaintext, 73 bytes (read only)
//
// K_L is the final link key (with a password: after the password's Argon2id output was mixed with f), never the
// password: a new epoch wraps the new share key for every link without asking the owner. A first-form copy of a link
// with a password can't give K_L (it would need the password): such a link is revoked at a new epoch.
import type { Sodium } from "@crypto/sodium";
import { openLinkOwnerCopy, openLinkOwnerKeys, wrapLinkOwnerCopy } from "@crypto/link";

/** linkKey null: the first form (f alone); only tests and old copies have it. */
export function wrapOwnerCopy(s: Sodium, f: Uint8Array, linkKey: Uint8Array | null, masterKey: Uint8Array, linkId: string): Uint8Array {
  return wrapLinkOwnerCopy(s, f, masterKey, linkId, undefined, linkKey ?? undefined);
}

/** f, and K_L where the copy holds it (the 105-byte form). The caller zeroes both. */
export function openOwnerCopy(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, linkId: string): { f: Uint8Array; linkKey: Uint8Array | null } {
  if (blob.length === 105) return openLinkOwnerKeys(s, blob, masterKey, linkId, true);
  return { f: openLinkOwnerCopy(s, blob, masterKey, linkId), linkKey: null };
}
