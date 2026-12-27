// For tests only: the version 2 writers (sealed to the account's X25519 key alone), which no app uses any more
// (docs/CRYPTO.md section 3; the server refuses new version 2 blobs). Tests make version 2 blobs with them to check that
// every reader still opens what an earlier version stored. Never imported by app code.
import type { Sodium } from "./sodium";
import { SEALED } from "./item";
import { indexPlaintext, type IndexEntry } from "./search";

export function sealItemKey(s: Sodium, itemKey: Uint8Array, pubkey: Uint8Array, itemId: string): Uint8Array {
  const pt = new Uint8Array(48);
  pt.set(itemKey);
  pt.set(s.from_hex(itemId), 32);
  const c = s.crypto_box_seal(pt, pubkey);
  s.memzero(pt);
  const out = new Uint8Array(1 + c.length);
  out[0] = SEALED;
  out.set(c, 1);
  return out;
}

export function sealIndexEntry(s: Sodium, entry: IndexEntry, pubkey: Uint8Array, itemId: string): Uint8Array {
  const c = s.crypto_box_seal(indexPlaintext(s, entry, itemId), pubkey);
  const out = new Uint8Array(1 + c.length);
  out[0] = 2;
  out.set(c, 1);
  return out;
}
