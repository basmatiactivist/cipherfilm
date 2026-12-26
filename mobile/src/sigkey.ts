// The account's signing key for sharing (docs/SHARING.md sections 2.2 and 2.3): Ed25519 + ML-DSA-44, derived from the
// master key, never stored. At every unlock the phone computes it and compares it with what the server publishes
// (`sig_pubkey` in /api/me): missing, it publishes it with the identity statement (which binds the user id, the
// e-mail, the X25519 key and the X-Wing key, all computed here, never taken from the server); different, it says so
// ("Your sharing key on the server isn't the one your devices make") and offers to put the right one back, which the
// server takes only with the password (and the second step).
import { useSyncExternalStore } from "react";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { fingerprint, identityPayload, possessionProof, sign, signingKeys, SIGN_LABEL, wipeSigningKeys, type SigningKeys } from "@crypto/sign";
import { kemKeyPair } from "@crypto/sealed";
import { accountKeyPair } from "@crypto/item";
import { normEmail } from "@crypto/account";
import { api, ApiError } from "./api";
import { onWipe, passwordProof, refreshMe, session, type Me } from "./session";
import { withStep, type Step } from "./twoStep";
import { t } from "./i18n";

/** The server knows sharing: its account bundle has the field at all (an older server has none: sharing is hidden). */
export const serverShares = (me: Pick<Me, "sig_pubkey"> | null | undefined): boolean => typeof me?.sig_pubkey === "string";
/** Sharing is on for this account (the administrator's switches, server-wide and per account; default on). */
export const sharingAllowed = (me: Pick<Me, "sig_pubkey" | "sharing"> | null | undefined): boolean => serverShares(me) && me?.sharing !== false;

let mine: { master: Uint8Array; keys: SigningKeys; fp: Uint8Array } | null = null;
onWipe(() => {
  if (mine) { const m = mine; mine = null; getSodium().then((s) => wipeSigningKeys(s, m.keys), () => {}); }
});

/** This account's signing keys and fingerprint, computed from the master key in use (kept until the next lock). */
export function ownSigning(s: Sodium, master: Uint8Array): { keys: SigningKeys; fp: Uint8Array } {
  if (mine && mine.master === master) return mine;
  if (mine) wipeSigningKeys(s, mine.keys);
  const keys = signingKeys(s, master);
  mine = { master, keys, fp: fingerprint(s, keys.pk) };
  return mine;
}

/** The identity statement this phone makes: the keys all computed from the master key. */
export function identityFor(s: Sodium, master: Uint8Array, me: Me): { sig_pubkey: string; identity_sig: string } {
  const { keys } = ownSigning(s, master);
  const pair = accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
  const kem = kemKeyPair(s, master);
  try {
    const p = identityPayload(me.user.id, me.user.email, keys.pk, pair.pk, kem.pk);
    return { sig_pubkey: b64(s, keys.pk), identity_sig: b64(s, sign(s, keys, SIGN_LABEL.identity, p)) };
  } finally {
    s.memzero(pair.sk);
    s.memzero(kem.sk);
  }
}

/** The answer to the server's possession challenge for this phone's signing key (@crypto/sign possessionProof): a
 *  first publication takes it, so a stolen session alone can't publish a key of its own (section 2.3). */
export async function possessionFor(s: Sodium, master: Uint8Array, me: Me): Promise<string> {
  const { challenge } = await api<{ challenge: string }>("POST", "/api/me/sig-pubkey/challenge");
  const { keys } = ownSigning(s, master);
  const pair = accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
  try { return b64(s, possessionProof(s, unb64(s, challenge), pair, me.user.id, keys.pk)); } finally { s.memzero(pair.sk); }
}

export type KeyState = "unknown" | "ok" | "mismatch" | "off";
let state: KeyState = "unknown";
const subs = new Set<() => void>();
const setState = (k: KeyState) => { if (k !== state) { state = k; subs.forEach((f) => f()); } };
onWipe((how) => { if (how === "ended") setState("unknown"); });
export const useSigKeyState = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
export const sigKeyState = () => state;

/** Once per unlock (postQuantum.ts afterUnlock, after the X-Wing key is set): publishes the signing key where the
 *  server has none, notes a different one. Never throws. */
export async function publishIdentity(): Promise<KeyState> {
  const { me, masterKey: master } = session();
  if (!me || !master) return state;
  if (!serverShares(me)) { setState("off"); return state; }
  try {
    const s = await getSodium();
    const id = identityFor(s, master, me);
    if (me.sig_pubkey && me.sig_pubkey === id.sig_pubkey) { setState("ok"); return state; }
    if (me.sig_pubkey) {
      // compared as bytes too (another base64 spelling of the same key is the same key)
      let same = false;
      try { same = s.memcmp(unb64(s, me.sig_pubkey), unb64(s, id.sig_pubkey)); } catch { /* not base64 */ }
      setState(same ? "ok" : "mismatch");
      return state;
    }
    await api("PUT", "/api/me/sig-pubkey", { ...id, possession: await possessionFor(s, master, me) });
    if (session().masterKey !== master) return state;
    await refreshMe().catch(() => null);
    setState("ok");
  } catch (e) {
    // a different key was set meanwhile (409), or the X-Wing key isn't there yet (400): looked at again next time
    if (e instanceof ApiError && e.status === 409) setState("mismatch");
  }
  return state;
}

/** Puts this account's own key back on the server (the "mismatch" warning's way out): the password proof and, while
 *  two-step sign-in is on, the second step. */
export async function putKeyBack(password: string, second?: () => Promise<Step>): Promise<void> {
  const { me, masterKey: master } = session();
  if (!me || !master) throw new Error(t("Unlock your library first."));
  const s = await getSodium();
  const auth = await passwordProof(password);
  const id = identityFor(s, master, me);
  await api("PUT", "/api/me/sig-pubkey", withStep({ ...id, current_auth: auth }, second ? await second() : null));
  await refreshMe().catch(() => null);
  setState("ok");
}
