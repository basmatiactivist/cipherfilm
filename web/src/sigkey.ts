// The account's signing key (docs/SHARING.md §2.2, §2.3): derived from the master key, the same on every device, never
// stored. At every unlock this browser computes it and compares it with the copy the server hands out (/api/me):
// missing, it publishes it with the identity statement (PUT /api/me/sig-pubkey; the X-Wing key must be set first,
// kem.ts); the same key with a statement that no longer fits (the X-Wing key changed), it publishes the statement
// again; a different key it never takes: it warns ("Your sharing key on the server isn't the one your devices make")
// and offers to put the right one back, which takes the password (and the second step) on the server.
import { api } from "./api";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import { fingerprint, identityPayload, possessionProof, sign, SIGN_LABEL, signingKeys, verify, wipeSigningKeys, type SigningKeys } from "./crypto/sign";
import { normEmail } from "./crypto/account";
import { accountKeyPair } from "./crypto/item";
import { kemKeyPair } from "./crypto/sealed";
import { mem, type Me } from "./state";

/** unsupported: the server has no sharing; ok: published and the same; mismatch: the server's copy is another key */
export type SigState = "unknown" | "unsupported" | "ok" | "mismatch" | "error";

let held: { master: Uint8Array; keys: SigningKeys; fp: Uint8Array } | null = null;
let state: SigState = "unknown";
const listeners = new Set<() => void>();
const set = (s: SigState) => { state = s; for (const f of listeners) f(); };

export const sigState = (): SigState => state;
export function onSigState(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }

/** The account's signing keys, from the master key open now (computed once per unlock, wiped at lock). */
export function ownSigning(s: Sodium): { keys: SigningKeys; fp: Uint8Array } {
  const master = mem.masterKey;
  if (!master) throw new Error("Unlock your library first.");
  if (held?.master !== master) {
    if (held) wipeSigningKeys(s, held.keys);
    const keys = signingKeys(s, master);
    held = { master, keys, fp: fingerprint(s, keys.pk) };
  }
  return held;
}

/** The account's X25519 and X-Wing public keys as this browser computes them from the master key: what a statement
 *  binds, never the copies the server hands out (a server that says another X-Wing key would otherwise get the
 *  account's own signature over its key, and every contact would seal album keys to it). */
function ownPublicKeys(s: Sodium, me: Me, master: Uint8Array): { pub: Uint8Array; kem: Uint8Array } {
  const pair = accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
  s.memzero(pair.sk);
  const kem = kemKeyPair(s, master);
  s.memzero(kem.sk);
  return { pub: pair.pk, kem: kem.pk };
}

/** The server's copies of the account's public keys are the ones computed here. */
function serverKeysFit(s: Sodium, me: Me, own: { pub: Uint8Array; kem: Uint8Array }): boolean {
  try {
    return !!me.kem_pubkey && s.memcmp(unb64(s, me.kem_pubkey), own.kem) && s.memcmp(unb64(s, me.pubkey), own.pub);
  } catch { return false; }
}

/** The identity statement (§2.3) over the keys computed here (the user id and e-mail are the account's: the unlock
 *  is bound to the e-mail), with this signing key. */
export function identityStatement(s: Sodium, me: Me, keys: SigningKeys, master: Uint8Array): Uint8Array {
  const own = ownPublicKeys(s, me, master);
  return sign(s, keys, SIGN_LABEL.identity, identityPayload(me.user.id, normEmail(me.user.email), keys.pk, own.pub, own.kem));
}

/** Whether the server's statement verifies over the account's current keys (a new X-Wing key needs a new one). */
function statementFits(s: Sodium, me: Me, pk: Uint8Array, own: { pub: Uint8Array; kem: Uint8Array }): boolean {
  try {
    return verify(s, pk, SIGN_LABEL.identity, identityPayload(me.user.id, normEmail(me.user.email), pk, own.pub, own.kem), unb64(s, me.identity_sig ?? ""));
  } catch { return false; }
}

/** The answer to the server's possession challenge for this signing key (crypto/sign.ts possessionProof): a first
 *  publication takes it. */
async function possession(s: Sodium, me: Me, master: Uint8Array, sigPk: Uint8Array): Promise<string> {
  const { challenge } = await api<{ challenge: string }>("POST", "/api/me/sig-pubkey/challenge");
  const pair = accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
  try { return b64(s, possessionProof(s, unb64(s, challenge), pair, me.user.id, sigPk)); } finally { s.memzero(pair.sk); }
}

let doneFor = "";

/** At unlock (after the X-Wing key is in place): publish, check or warn. Once per session; a failure is tried again
 *  at the next unlock. */
export async function syncSigKey(me: Me, master: Uint8Array): Promise<void> {
  const session = `${me.user.id}\0${me.session_id ?? ""}`;
  if (doneFor === session && state !== "error") return;
  doneFor = session;
  if (me.sig_pubkey === undefined) { set("unsupported"); return; }
  try {
    const s = await getSodium();
    if (mem.masterKey !== master) return;
    if (!me.kem_pubkey) { set("error"); return; } // kem.ts sets it first; the next unlock tries again
    const { keys } = ownSigning(s);
    const mine = b64(s, keys.pk);
    if (me.sig_pubkey && me.sig_pubkey !== mine) { set("mismatch"); return; }
    // the server's X25519 or X-Wing key isn't the one this browser computes (kem.ts couldn't set it, or the server
    // says another): nothing is signed over it; the next unlock tries again
    const own = ownPublicKeys(s, me, master);
    if (!serverKeysFit(s, me, own)) { set("error"); return; }
    if (me.sig_pubkey === mine && statementFits(s, me, keys.pk, own)) { set("ok"); return; }
    const sig = b64(s, identityStatement(s, me, keys, master));
    // a first key takes the proof that this device holds the account's private key (a new statement for the same key
    // doesn't, and the server ignores it then)
    const proof = me.sig_pubkey ? {} : { possession: await possession(s, me, master, keys.pk) };
    await api("PUT", "/api/me/sig-pubkey", { sig_pubkey: mine, identity_sig: sig, ...proof });
    if (mem.me?.user.id === me.user.id) { mem.me.sig_pubkey = mine; mem.me.identity_sig = sig; }
    set("ok");
  } catch (e) {
    // another key was set meanwhile (409 sig_key_set): the same warning as a different key at the start
    set((e as { code?: string } | null)?.code === "sig_key_set" ? "mismatch" : "error");
  }
}

/** The signing keys for something the owner signs now (a roster): the server must hand out this very key, published
 *  first if it has none yet. A different one stops it with the reason (Account › Sharing puts it back). The keys are
 *  the ones held for this unlock: callers don't wipe them. */
export async function signingReady(s: Sodium): Promise<SigningKeys> {
  const me = mem.me, master = mem.masterKey;
  if (!me || !master) throw new Error("Unlock your library first.");
  const { keys } = ownSigning(s);
  const mine = b64(s, keys.pk);
  if (me.sig_pubkey && me.sig_pubkey !== mine) throw new Error("Your sharing key on the server isn't the one your devices make. Put yours back under Account › Sharing first.");
  if (me.sig_pubkey !== mine || state !== "ok") {
    doneFor = "";
    await syncSigKey(me, master);
  }
  if (mem.me?.sig_pubkey !== mine || state === "mismatch") {
    throw new Error(state === "mismatch" ? "Your sharing key on the server isn't the one your devices make. Put yours back under Account › Sharing first."
      : state === "unsupported" ? "This server doesn't support sharing." : "Your sharing key couldn't be published. Try again in a moment.");
  }
  return keys;
}

/** Puts this account's own key back over a different one on the server: needs the password proof and, with two-step
 *  sign-in, the second step (pk.Proof). */
export async function replaceSigKey(proof: { current_auth: string; code?: string; passkey?: unknown }): Promise<void> {
  const s = await getSodium();
  const me = mem.me!, master = mem.masterKey;
  if (!master) throw new Error("Unlock your library first.");
  const { keys } = ownSigning(s);
  const mine = b64(s, keys.pk);
  if (!serverKeysFit(s, me, ownPublicKeys(s, me, master))) throw new Error("Your account's keys on the server aren't the ones your devices make. Reload the page and try again.");
  const sig = b64(s, identityStatement(s, me, keys, master));
  await api("PUT", "/api/me/sig-pubkey", { sig_pubkey: mine, identity_sig: sig, ...proof });
  if (mem.me?.user.id === me.user.id) { mem.me.sig_pubkey = mine; mem.me.identity_sig = sig; }
  set("ok");
}

/** At lock and sign-out: the signing keys leave memory. */
export function forgetSigning(signOut = false): void {
  if (held) {
    const k = held.keys;
    held = null;
    k.edSk.fill(0); k.mlSk.fill(0);
  }
  if (signOut) { doneFor = ""; set("unknown"); }
}
