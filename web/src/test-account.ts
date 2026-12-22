// For tests only: what /api/me gives for an account whose private key the given master key opens (crypto/item.ts
// accountKeyPair), from a fixed seed, so the same account comes back after a module reset.
import { b64, type Sodium } from "./crypto/sodium";
import { normEmail } from "./crypto/account";
import { seal, LABEL } from "./crypto/wrap";

export function accountMe(s: Sodium, master: Uint8Array, user = { id: "u1", email: "a@x.org", role: "user" as const }, seed = 9) {
  const kp = s.crypto_box_seed_keypair(new Uint8Array(32).fill(seed));
  return { user, wrapped_privkey: b64(s, seal(s, kp.privateKey, master, LABEL.privkey, normEmail(user.email))), pubkey: b64(s, kp.publicKey), publicKey: kp.publicKey };
}
