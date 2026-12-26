// The owner's copy of a link (docs/SHARING.md section 4.2), under the master key, never readable by the server.
// Decision for password links: the copy also holds the final link key K_L (after the password's Argon2id output was
// mixed with f), never the password, so a new epoch can wrap the new share key for the link without asking the owner.
//
//   without a password:  wrap(f, masterKey, "wrap/link/own", link_id)            32-byte plaintext, 73 bytes
//   with a password:     wrap(f || K_L, masterKey, "wrap/link/own", link_id)     64-byte plaintext, 105 bytes
//
// Opening accepts both (an older link's copy holds f alone: its key can't be made again without the password).
import type { Sodium } from "@crypto/sodium";
import { open, seal } from "@crypto/wrap";
import { id16 } from "@crypto/sign";
import { LINK_LABEL, LINK_SECRET_LEN } from "@crypto/link";

export function wrapOwnerCopy(s: Sodium, f: Uint8Array, linkKey: Uint8Array | null, masterKey: Uint8Array, linkId: string): Uint8Array {
  if (f.length !== LINK_SECRET_LEN || (linkKey && linkKey.length !== 32)) throw new Error("bad link secret");
  id16(linkId);
  if (!linkKey) return seal(s, f, masterKey, LINK_LABEL.own, linkId);
  const pt = new Uint8Array(64);
  pt.set(f, 0); pt.set(linkKey, 32);
  try { return seal(s, pt, masterKey, LINK_LABEL.own, linkId); } finally { s.memzero(pt); }
}

/** f, and K_L where the copy holds it (a password link made with this format). The caller zeroes both. */
export function openOwnerCopy(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, linkId: string): { f: Uint8Array; linkKey: Uint8Array | null } {
  id16(linkId);
  const pt = open(s, blob, masterKey, LINK_LABEL.own, linkId);
  try {
    if (pt.length === 32) return { f: pt.slice(), linkKey: null };
    if (pt.length === 64) return { f: pt.slice(0, 32), linkKey: pt.slice(32) };
    throw new Error("bad link copy");
  } finally { s.memzero(pt); }
}
