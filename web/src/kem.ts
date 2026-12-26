import { api } from "./api";
import { kemKeyPair } from "./crypto/sealed";
import { b64, getSodium } from "./crypto/sodium";
import { mem, type Me } from "./state";

// The account's X-Wing public key (docs/CRYPTO.md section 3) is derived from the master key; the server only keeps a
// copy (kem_pubkey) for the phone's background backup to seal to, which writes nothing without it. A new account gets
// it with its key bundle (crypto/account.ts createAccount). After an unlock this browser sets it when it is missing or
// differs from the one computed here: once per session, quietly; a failure is tried again at the next unlock.

let doneFor = "";

export async function syncKemPubkey(me: Me, masterKey: Uint8Array): Promise<void> {
  const session = `${me.user.id}\0${me.session_id ?? ""}`;
  if (doneFor === session) return;
  doneFor = session;
  try {
    const s = await getSodium();
    if (mem.masterKey !== masterKey) { doneFor = ""; return; } // locked meanwhile: the next unlock does it
    const kp = kemKeyPair(s, masterKey);
    s.memzero(kp.sk);
    const pk = b64(s, kp.pk);
    if (me.kem_pubkey === pk) return;
    await api("PUT", "/api/me/kem-pubkey", { kem_pubkey: pk });
    if (mem.me?.user.id === me.user.id) mem.me.kem_pubkey = pk;
  } catch { if (doneFor === session) doneFor = ""; /* not now: the next unlock tries again */ }
}

/** At sign-out: a later sign-in (maybe of another account) in this tab checks again. */
export function forgetKemSync() {
  doneFor = "";
}
