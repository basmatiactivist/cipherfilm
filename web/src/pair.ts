import { api, ApiError } from "./api";
import { mem } from "./state";
import { getSodium, b64, unb64 } from "./crypto/sodium";
import { Sha256 } from "./crypto/sha256";
import { KEM_PK_LEN } from "./crypto/sealed";
import { normEmail } from "./crypto/account";
import { joinMacOk, pairCode, pairLink, sealHandover, PAIR_CLAIM_LEN } from "./crypto/pair";
import type { Proof } from "./passkeys";

// Account › Connect a phone (server/pair.go, crypto/pair.ts, docs/CRYPTO.md section 5): this browser shows a QR code,
// checks the phone that answers it against the code's secret, and on Allow seals the master key to that phone. The
// secret stays in this module's memory and is wiped when the code is done with.

export interface Shown {
  id: string;
  /** the QR code's text */
  link: string;
  /** when the server lets the code go (seconds since 1970) */
  expiresAt: number;
  secret: Uint8Array;
}

/** A phone answered and its request checked out with the secret: its name and the code both screens show. */
export interface Asking { name: string; code: string; pk: Uint8Array; expiresAt: number }

export type Polled =
  | { state: "waiting"; expiresAt: number }
  | { state: "asking"; phone: Asking }
  /** an answer that wasn't made with the QR code's secret (a key the server swapped in): refused already */
  | { state: "refused" }
  /** allowed: the phone is signing in */
  | { state: "allowed" }
  /** expired, used, or cancelled on another tab */
  | { state: "gone" };

interface PairView { state: "waiting" | "joined" | "approved" | "denied"; expires_at: number; pubkey?: string; device_name?: string; mac?: string }

const gone = (e: unknown) => e instanceof ApiError && e.status === 404;

/** A new code (one at a time: it replaces one shown before in this tab). */
export async function showCode(origin = location.origin): Promise<Shown> {
  const s = await getSodium();
  const r = await api<{ id: string; expires_at: number }>("POST", "/api/pair/start");
  const secret = s.randombytes_buf(32);
  return { id: r.id, expiresAt: r.expires_at, secret, link: pairLink(s, origin, r.id, secret) };
}

/** Where the pairing is: a phone that answered is checked here, with the secret the server never saw. One whose MAC
 *  doesn't fit (the server put in another key or name) is refused on the server at once and never shown. */
export async function check(shown: Shown): Promise<Polled> {
  let v: PairView;
  try {
    v = await api<PairView>("GET", `/api/pair/${shown.id}`);
  } catch (e) {
    if (gone(e)) return { state: "gone" };
    throw e;
  }
  if (v.state === "waiting") return { state: "waiting", expiresAt: v.expires_at };
  if (v.state === "approved") return { state: "allowed" };
  if (v.state !== "joined") return { state: "gone" };
  const s = await getSodium();
  let pk: Uint8Array, mac: Uint8Array;
  try {
    pk = unb64(s, v.pubkey ?? "");
    mac = unb64(s, v.mac ?? "");
  } catch {
    pk = new Uint8Array(0);
    mac = new Uint8Array(0);
  }
  const name = typeof v.device_name === "string" ? v.device_name : "";
  if (pk.length !== KEM_PK_LEN || !joinMacOk(s, shown.secret, shown.id, pk, name, mac)) {
    await cancel(shown);
    return { state: "refused" };
  }
  return { state: "asking", phone: { name, code: pairCode(s, shown.secret, shown.id, pk), pk, expiresAt: v.expires_at } };
}

/** Allow: the master key, a fresh claim, the user id and the e-mail sealed to the phone's key, bound to the secret; the server
 *  gets the box and the claim's SHA-256, with the password proof and the second step. */
export async function allow(shown: Shown, phone: Asking, proof: Proof): Promise<void> {
  const s = await getSodium();
  const me = mem.me;
  if (!me || !mem.masterKey) throw new Error("Unlock your library first.");
  // a copy: a lock meanwhile zeroes the live key in place, and zeros must never be sealed
  const master = new Uint8Array(mem.masterKey);
  const claim = s.randombytes_buf(PAIR_CLAIM_LEN);
  try {
    const box = sealHandover(s, shown.secret, shown.id, phone.pk, { masterKey: master, claim, userId: me.user.id, email: normEmail(me.user.email) });
    await api("POST", `/api/pair/${shown.id}/approve`, { ...proof, box: b64(s, box), claim_hash: b64(s, new Sha256().update(claim).digest()) });
  } finally {
    s.memzero(master);
    s.memzero(claim);
  }
}

/** Deny, or no longer showing the code: the server forgets it (a phone that answered is told it was declined). */
export async function cancel(shown: Shown): Promise<void> {
  try {
    await api("DELETE", `/api/pair/${shown.id}`);
  } catch (e) {
    if (!gone(e)) throw e;
  }
}

/** The secret is overwritten: the code can't be checked or used from this tab any more. */
export function forget(shown: Shown) {
  shown.secret.fill(0);
}

/** What the server's refusals of a pairing mean, in the words of this screen. */
export function pairProblem(e: unknown): Error {
  if (gone(e)) return new Error("This code expired or was already used. Show a new one.");
  return e instanceof Error ? e : new Error(String(e));
}
