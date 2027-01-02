// The signed-in account as the server describes it (GET /api/me and the sign-in answers), read by both apps
// (web/src/state.ts, mobile/src/session.ts: @shared/apiTypes). Public keys in it are never trusted as they come: each
// app computes its own from the master key (postQuantum.ts, sigkey.ts).
import type { KdfParams } from "../crypto/kdf";

export interface Me {
  user: { id: string; email: string; role: "admin" | "user"; nsfw?: boolean };
  /** this device in the device list, and the device that computes the search index ("" = none yet; docs/SEARCH.md) */
  session_id?: string;
  indexer?: string;
  csrf: string;
  kdf: KdfParams;
  wrapped_master_pw: string;
  wrapped_privkey: string;
  pubkey: string;
  /** the account's X-Wing public key (docs/CRYPTO.md section 3, version 3); "" or absent until a device with the master
   *  key set it; older servers don't send it */
  kem_pubkey?: string;
  /** a signed-in Android app of the account is older than 2.15.0 or didn't say its version (server/appversion.go): no
   *  leftover item key is sealed again with version 3 meanwhile, which such an app can't open (crypto/reseal.ts) */
  old_android_apps?: boolean;
  /** the server's version (older servers don't send it) */
  server_version?: string;
  /** the map tab's base map styles (light, dark: tried in order); absent when the server turned the map off (MAP_STYLE) */
  map?: { light: string[]; dark: string[] };
  /** two-step sign-in is on: a new sign-in asks for a code after the password (older servers don't send it) */
  two_factor?: boolean;
  /** sharing (docs/SHARING.md): the account's published signing key and its identity statement ("" until a device with
   *  the master key set them; absent on a server without sharing) */
  sig_pubkey?: string;
  identity_sig?: string;
  /** sharing is on for this account: the administrator's switches, server-wide and per account */
  sharing?: boolean;
}
