import type { KdfParams } from "./crypto/kdf";

export interface Me {
  user: { id: string; email: string; role: "admin" | "user"; nsfw?: boolean };
  /** this browser in the device list, and the device that computes the search index (docs/SEARCH.md) */
  session_id?: string;
  indexer?: string;
  csrf: string;
  kdf: KdfParams;
  wrapped_master_pw: string;
  wrapped_privkey: string;
  pubkey: string;
  /** the account's X-Wing public key (docs/CRYPTO.md section 3), "" until a client with the master key set it;
   *  older servers don't send it */
  kem_pubkey?: string;
  /** a signed-in Android app of the account is older than 2.15.0 or didn't say its version (server/appversion.go): no
   *  leftover item key is sealed again with version 3 meanwhile, which such an app can't open (crypto/reseal.ts) */
  old_android_apps?: boolean;
  server_version?: string;
  /** the map tab's base map styles (light, dark: tried in order); absent when the server turned the map off (MAP_STYLE) */
  map?: { light: string[]; dark: string[] };
  /** two-step sign-in is on: a new sign-in asks for a code after the password (older servers don't send it) */
  two_factor?: boolean;
  /** sharing (docs/SHARING.md): the account's published signing key and its identity statement ("" until a client
   *  with the master key set them; sigkey.ts), and whether sharing is on for the account (an administrator can turn it
   *  off). Absent: a server without sharing. */
  sig_pubkey?: string;
  identity_sig?: string;
  sharing?: boolean;
}

/** Key material lives only in this module's memory: a reload or tab close locks the library. */
export const mem: { masterKey: Uint8Array | null; me: Me | null } = { masterKey: null, me: null };

/** Drops the master key and overwrites its bytes. The reference goes first: work still running compares mem.masterKey
 *  with the key it started with and stops (SignedOut); requests on their way were aborted before (dropRequests). */
export function dropMasterKey() {
  const k = mem.masterKey;
  mem.masterKey = null;
  k?.fill(0);
}
