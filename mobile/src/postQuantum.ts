// Once per unlock (the master key is here): the account's X-Wing key (docs/CRYPTO.md section 3, version 3) is computed
// from the master key and
//  - pinned for the background backup and the background search indexer, where they are on for this account and
//    server (an install that turned them on before version 3 pauses them until this ran once: never version 2), and
//  - set on the server when the bundle's kem_pubkey is missing or isn't the one computed here (quietly: tried again at
//    the next unlock), with the answer to the server's challenge sealed to the account's X25519 key (which only the
//    master key opens), so a stolen session alone can't set one.
// The server's kem_pubkey is never pinned: a server that sent another key would otherwise get the new uploads sealed
// to a key of its own. A server from before version 3 (its bundle has no kem_pubkey field at all) gets none of this:
// nothing is set there and nothing pinned. A key pinned earlier stays pinned: a bundle that drops the field doesn't
// take the phone back to anything (the background then pauses, crypto/sealed3.ts backgroundSealTo); only
// another account or server (where backup and search are turned on again) starts without it.
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { normEmail } from "@crypto/account";
import { accountKeyPair } from "@crypto/item";
import { kemPossessionProof } from "@crypto/sign";
import { pinnableKem, serverHasKem } from "./crypto/sealed3";
import { api, server } from "./api";
import { onWipe, session, type Me } from "./session";
import { loadConfig, saveConfig } from "./backup";
import { loadSettings, saveSettings } from "./search/settings";

let doneFor: Uint8Array | null = null;
onWipe(() => { doneFor = null; });

const bare = (o: string) => o.replace(/\/+$/, "");

/** Pins `kemPubkey` (computed from the master key, base64) where the backup or the search indexer runs for `me` on
 *  `here` and doesn't have it pinned yet (or has another). */
export async function pinKem(me: Pick<Me, "user">, kemPubkey: string, here: string) {
  const c = await loadConfig().catch(() => null);
  if (c && c.userId === me.user.id && bare(c.server) === bare(here) && c.pubkey && c.kemPubkey !== kemPubkey) {
    await saveConfig({ ...c, kemPubkey });
  }
  const st = await loadSettings();
  if (st.userId === me.user.id && st.server && bare(st.server) === bare(here) && st.pubkey && st.kemPubkey !== kemPubkey) {
    await saveSettings({ kemPubkey });
  }
}

/** Sets the X-Wing key on the server with the answer to its possession challenge (@crypto/sign kemPossessionProof). */
export async function setKem(s: Sodium, me: Me, master: Uint8Array, kemPubkey: string): Promise<void> {
  const { challenge } = await api<{ challenge: string }>("POST", "/api/me/kem-pubkey/challenge");
  const pair = accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
  let possession: string;
  try { possession = b64(s, kemPossessionProof(s, unb64(s, challenge), pair, me.user.id, unb64(s, kemPubkey))); } finally { s.memzero(pair.sk); }
  await api("PUT", "/api/me/kem-pubkey", { kem_pubkey: kemPubkey, possession });
}

/** The work after an unlock, once per unlock; never throws. */
export async function afterUnlock(): Promise<void> {
  const { me, masterKey: master } = session();
  if (!me || !master || doneFor === master) return;
  doneFor = master;
  try {
    const s = await getSodium();
    if (!serverHasKem(me)) return; // a server from before version 3: nothing to set or pin (a pin stays)
    const { kemPubkey, differs } = pinnableKem(s, master, me.kem_pubkey);
    if (differs) await setKem(s, me, master, kemPubkey).catch(() => { /* next unlock */ });
    if (session().masterKey !== master) return; // locked meanwhile
    await pinKem(me, kemPubkey, server());
  } catch { /* the next unlock */ }
  // sharing (docs/SHARING.md): the signing key published once the X-Wing key is there, then what waits for this
  // device (a new key for a shared album someone left, the shared copies of edited photos); loaded only when needed
  // (a server without sharing has no sig_pubkey field: nothing of it is loaded)
  if (session().masterKey !== master || typeof me.sig_pubkey !== "string") return;
  try {
    const { publishIdentity } = await import("./sigkey");
    await publishIdentity();
    // in the background: a new epoch for a large album takes a while, and nothing else waits for it
    void import("./sharesUpkeep").then((m) => m.afterUnlockShares()).catch(() => { /* the next unlock */ });
  } catch { /* the next unlock */ }
}
