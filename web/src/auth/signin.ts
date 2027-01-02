// Signing in with the password, the second step (a code or a passkey), and the password proof of the signed-in account.
import { api, ApiError, setCsrf } from "../api";
import { getSodium } from "../crypto/sodium";
import { loginProof, loginProofs, normEmail, type Raise, unlockMasterKey, wrapForRaise } from "../crypto/account";
import type { KdfParams } from "../crypto/kdf";
import { mem, Me } from "../state";
import { clearPlayer } from "../player";
import { getPasskey } from "../passkeys";
import { claimProblem, SsoEnded } from "../sso";
import { assertSaneKdf, signedIn } from "./session";

/** The second step of a sign-in to an account with two-step sign-in: the password was right, and the server wants a
 *  code from the authenticator app (or a recovery code) before it hands out a session or any of the account's keys.
 *  It holds the key derived from the password until the code is accepted or the person starts over. */
export interface CodeStep {
  /** Which second steps the account has (the server says so after the right password): an authenticator app, and a
   *  passkey for this address. Older servers say neither: then a code is asked for. */
  totp: boolean;
  passkey: boolean;
  /** Sends the code and signs in when it is right. A wrong code throws and the step stays; CodeExpired means the
   *  password is needed again (too old, too many wrong codes, the password changed). */
  finish(code: string): Promise<void>;
  /** The same with a passkey: the browser asks for it, the server checks its answer to this sign-in's challenge. */
  usePasskey(): Promise<void>;
  /** Fetches the challenge ahead of the tap (some browsers allow the passkey dialog only right after a tap). */
  preparePasskey(): void;
  /** Starting over: the key derived from the password is overwritten. */
  cancel(): void;
}

export class CodeExpired extends Error {}

/** The pending token of a password step that needs a code, or "" (any other failure). */
export function pendingToken(e: unknown): string {
  return e instanceof ApiError && e.status === 401 && e.code === "two_factor_required" && typeof e.body?.pending === "string" ? e.body.pending : "";
}

/** What went wrong with a code or passkey: "wrong" (try again), "expired" (back to the password) or "other". */
export function codeProblem(e: unknown): "wrong" | "expired" | "other" {
  if (!(e instanceof ApiError) || e.status !== 401) return "other";
  return e.code === "wrong_code" || e.code === "wrong_passkey" ? "wrong" : e.code === "two_factor_expired" ? "expired" : "other";
}

/** Which second steps the password step said the account has; an older server says nothing (a code, then). */
export function methods(e: unknown): { totp: boolean; passkey: boolean } {
  const b = e instanceof ApiError ? e.body : null;
  if (!b || (typeof b.totp !== "boolean" && typeof b.passkey !== "boolean")) return { totp: true, passkey: false };
  return { totp: b.totp === true, passkey: b.passkey === true };
}

const EXPIRED = "This sign-in expired. Enter your password again.";

function codeStep(s: Awaited<ReturnType<typeof getSodium>>, email: string, kek: Uint8Array, pending: string, has: { totp: boolean; passkey: boolean }, raise: Raise | null): CodeStep {
  let open = true;
  const cancel = () => { if (open) { open = false; s.memzero(kek); if (raise) s.memzero(raise.kek); } };
  const send = async (second: { code: string } | { passkey: Record<string, unknown> }, wrong: string) => {
    let me: Me;
    try {
      me = await api<Me>("POST", "/api/auth/login/2fa", { pending, ...second });
    } catch (e) {
      if (codeProblem(e) === "expired") { cancel(); throw new CodeExpired(EXPIRED); }
      if (codeProblem(e) === "wrong") throw new Error(wrong);
      // a single sign-on that ended meanwhile (or whose link can't be made): its token is used up, start over
      const p = claimProblem(e);
      if (p instanceof SsoEnded) { cancel(); throw new CodeExpired(p.message); }
      throw e;
    }
    open = false;
    await finishSignIn(s, email, kek, me, raise);
  };
  // a challenge is answered once: each try fetches a new one (ahead of the tap when it can)
  let challenge: Promise<Record<string, unknown>> | null = null;
  const fetchChallenge = () => api<{ options: Record<string, unknown> }>("POST", "/api/auth/login/2fa/passkey", { pending }).then((r) => r.options);
  return {
    ...has,
    cancel,
    async finish(code: string) {
      if (!open) throw new CodeExpired(EXPIRED);
      challenge = null; // a code check uses up the passkey challenge too
      await send({ code: code.trim() }, "That code isn't right. Check the time on your phone and try the newest code.");
    },
    preparePasskey() {
      if (open && !challenge) { challenge = fetchChallenge(); challenge.catch(() => {}); }
    },
    async usePasskey() {
      if (!open) throw new CodeExpired(EXPIRED);
      const ready = challenge ?? fetchChallenge();
      challenge = null;
      let options: Record<string, unknown>;
      try {
        options = await ready;
      } catch (e) {
        if (codeProblem(e) === "expired") { cancel(); throw new CodeExpired(EXPIRED); }
        throw e;
      }
      const passkey = await getPasskey(options);
      if (!open) throw new CodeExpired(EXPIRED);
      await send({ passkey }, "That passkey wasn't accepted. Try again, or use a code.");
    },
  };
}

/** The sign-in's answer opens the master key; a raise of the password settings the server left open for this session
 *  is finished right after (kdf_upgrade). The keys derived from the password are zeroed either way. */
async function finishSignIn(s: Awaited<ReturnType<typeof getSodium>>, email: string, kek: Uint8Array, me: Me & { kdf_upgrade?: boolean }, raise: Raise | null) {
  try {
    const key = unlockMasterKey(s, email, kek, me.wrapped_master_pw);
    if (raise && me.kdf_upgrade === true) me = await raised(s, email, me, key, raise);
    await signedIn(me, key);
  } finally {
    s.memzero(kek);
    if (raise) s.memzero(raise.kek);
  }
}

/** Finishes a raise of the password settings (server/kdfupgrade.go): the master key wrapped under the stronger ones,
 *  with the new proof the sign-in sent. Never fails the sign-in: if it doesn't go through, the next sign-in tries
 *  again; if only its answer was lost, the settings are fetched again so later proofs use the ones the server has. */
async function raised(s: Awaited<ReturnType<typeof getSodium>>, email: string, me: Me, key: Uint8Array, raise: Raise): Promise<Me> {
  setCsrf(me.csrf); // the request is the new session's
  try {
    const r = await api<{ kdf: KdfParams; wrapped_master_pw: string }>("POST", "/api/auth/kdf-upgrade",
      { new_auth: raise.body.new_auth, new_wrapped_master_pw: wrapForRaise(s, email, key, raise.kek) });
    return { ...me, kdf: r.kdf, wrapped_master_pw: r.wrapped_master_pw };
  } catch {
    const fresh = await api<Me>("GET", "/api/me").catch(() => null);
    return fresh && fresh.user?.id === me.user.id ? { ...me, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw } : me;
  }
}

/** The sign-in request, with the raise when there is one. A server of 2.15.0 or before refuses fields it doesn't know
 *  (400, before it counts the attempt): then the same sign-in once more without them, and the settings stay. */
async function postLogin(email: string, auth: string, raise: Raise | null, sso?: string): Promise<Me> {
  const with_ = sso ? { sso } : {};
  try {
    return await api<Me>("POST", "/api/auth/login", { email, auth, ...with_, ...raise?.body });
  } catch (err) {
    if (!raise || !(err instanceof ApiError) || err.status !== 400) throw err;
    return api<Me>("POST", "/api/auth/login", { email, auth, ...with_ });
  }
}

/** Signs in. Returns a code step when the account has two-step sign-in (null when signed in already). An account whose
 *  password settings are below the default sends the proof made with stronger ones too, so the sign-in raises them.
 *  sso: the token of a single sign-on round trip (sso.ts claim): the same sign-in, with it. A wrong password leaves
 *  the token usable; one that ended throws SsoEnded. */
export async function login(email: string, password: string, sso?: string): Promise<CodeStep | null> {
  const s = await getSodium();
  const e = normEmail(email);
  const kdf = await api<KdfParams>("GET", `/api/auth/params?email=${encodeURIComponent(e)}`);
  assertSaneKdf(kdf);
  clearPlayer(); // a different account may sign in on this browser: drop anything the Service Worker still holds
  const { auth, kek, raise } = await loginProofs(s, password, kdf);
  let me: Me;
  try {
    me = await postLogin(e, auth, raise, sso);
  } catch (err) {
    const pending = pendingToken(err);
    if (!pending) { s.memzero(kek); if (raise) s.memzero(raise.kek); throw sso ? claimProblem(err) : err; }
    return codeStep(s, e, kek, pending, methods(err), raise);
  }
  await finishSignIn(s, e, kek, me, raise);
  return null;
}

export const sameKdf = (a: KdfParams, b: KdfParams) => a?.salt === b?.salt && a?.ops === b?.ops && a?.mem === b?.mem;

/** The proof of the signed-in account's password, checked here first (a typo shows before anything is sent). The
 *  password settings are fetched again then: another device's sign-in may have raised them since this tab got them
 *  (server/kdfupgrade.go), and the proof is made again with the new ones. */
export async function proofFor(s: Awaited<ReturnType<typeof getSodium>>, password: string): Promise<string> {
  const me = mem.me!;
  assertSaneKdf(me.kdf);
  const { auth, kek } = await loginProof(s, password, me.kdf);
  try {
    s.memzero(unlockMasterKey(s, me.user.email, kek, me.wrapped_master_pw));
  } catch {
    throw new Error("That password isn't right.");
  } finally {
    s.memzero(kek);
  }
  const fresh = await api<Me>("GET", "/api/me").catch(() => null);
  if (!fresh || fresh.user?.id !== me.user.id || !fresh.kdf || sameKdf(fresh.kdf, me.kdf) || mem.me?.user.id !== me.user.id) return auth;
  assertSaneKdf(fresh.kdf);
  mem.me = { ...mem.me, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw };
  const again = await loginProof(s, password, fresh.kdf);
  s.memzero(again.kek);
  return again.auth;
}

/** The sign-in proof of the signed-in account's password, checked here first (a typo shows before anything is sent):
 *  what changing two-step sign-in sends to the server. */
export async function passwordProof(password: string): Promise<string> {
  return proofFor(await getSodium(), password);
}
