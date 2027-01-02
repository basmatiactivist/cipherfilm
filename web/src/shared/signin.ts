// The parts of signing in both apps share (web/src/auth/signin.ts and auth/session.ts, mobile/src/session.ts and
// twoStep.ts: @shared/signin): the checks on the password settings a server hands out, reading its answers to the
// password step, the sign-in request with a raise of the settings, and finishing that raise. How each app sends
// (its api.ts), what it says (the texts) and what it does around a sign-in (a lock while unlocking, the Service
// Worker) stay its own and are passed in.
import type { KdfParams } from "../crypto/kdf";
import { kdfInRange } from "../crypto/kdf";
import { wrapForRaise, type Raise } from "../crypto/account";
import type { Sodium } from "../crypto/sodium";
import type { Me } from "./apiTypes";

/** Whether password settings from the server are ones to run: Argon2id version 1, the range the server itself
 *  enforces (server/keys.go; whole numbers) and a salt of 16 bytes (22 base64url characters). A server can't talk an
 *  app into weak or absurd settings. */
export const saneKdf = (k: KdfParams): boolean =>
  !!k && k.alg === "argon2id13" && k.v === 1 && kdfInRange(k.ops, k.mem) && typeof k.salt === "string" && /^[A-Za-z0-9_-]{22}$/.test(k.salt);

export const sameKdf = (a: KdfParams, b: KdfParams) => a?.salt === b?.salt && a?.ops === b?.ops && a?.mem === b?.mem;

/** What a failed request carries (each app's ApiError); each app passes only its own ApiError. */
export interface Failed { status?: number; code?: string; body?: unknown }

/** The pending token when the password was right but the account wants a code next; else null. */
export function pendingToken(f: Failed | null): string | null {
  if (!f || f.status !== 401 || f.code !== "two_factor_required") return null;
  const p = (f.body as { pending?: unknown } | null)?.pending;
  return typeof p === "string" && p.length > 0 ? p : null;
}

/** Why the sign-in's code or passkey was refused (server/twofactor.go: 401): wrong (try again), expired (the password
 *  is needed again), or anything else. `wrongAlso`: other statuses a wrong code counts at (the phone reads the
 *  account checks' 403 the same way); an expired sign-in is a 401 only. */
export function codeProblem(f: Failed | null, wrongAlso: readonly number[] = []): "wrong" | "expired" | "other" {
  if (!f) return "other";
  if ((f.code === "wrong_code" || f.code === "wrong_passkey") && (f.status === 401 || wrongAlso.includes(f.status ?? 0))) return "wrong";
  return f.status === 401 && f.code === "two_factor_expired" ? "expired" : "other";
}

/** Which second steps the password step said the account has; an older server says nothing (a code, then). */
export function methods(f: Failed | null): { totp: boolean; passkey: boolean } {
  const b = f?.body as { totp?: unknown; passkey?: unknown } | null | undefined;
  if (!b || (typeof b.totp !== "boolean" && typeof b.passkey !== "boolean")) return { totp: true, passkey: false };
  return { totp: b.totp === true, passkey: b.passkey === true };
}

/** How an app sends: its api(), the new session's CSRF token, and whether an error is its ApiError with this status. */
export interface SigninApi {
  api: <T>(method: string, path: string, body?: unknown) => Promise<T>;
  setCsrf: (t: string) => void;
  status: (e: unknown) => number | null;
}

/** The sign-in request, with the raise when there is one. A server of 2.15.0 or before refuses fields it doesn't know
 *  (400, before it counts the attempt): then the same sign-in once more without them, and the settings stay. */
export async function postLogin(a: SigninApi, email: string, auth: string, raise: Raise | null, sso?: string): Promise<Me> {
  const withSso = sso ? { sso } : {};
  try {
    return await a.api<Me>("POST", "/api/auth/login", { email, auth, ...withSso, ...raise?.body });
  } catch (err) {
    if (!raise || a.status(err) !== 400) throw err;
    return a.api<Me>("POST", "/api/auth/login", { email, auth, ...withSso });
  }
}

/** Finishes a raise of the password settings (server/kdfupgrade.go): the master key wrapped under the stronger ones,
 *  with the new proof the sign-in sent. Never fails the sign-in: if it doesn't go through, the next sign-in tries
 *  again; if only its answer was lost, the settings are fetched again so later proofs use the ones the server has. */
export async function raised(a: SigninApi, s: Sodium, email: string, me: Me, key: Uint8Array, raise: Raise): Promise<Me> {
  a.setCsrf(me.csrf); // the request is the new session's
  try {
    const r = await a.api<{ kdf: KdfParams; wrapped_master_pw: string }>("POST", "/api/auth/kdf-upgrade",
      { new_auth: raise.body.new_auth, new_wrapped_master_pw: wrapForRaise(s, email, key, raise.kek) });
    return { ...me, kdf: r.kdf, wrapped_master_pw: r.wrapped_master_pw };
  } catch {
    const fresh = await a.api<Me>("GET", "/api/me").catch(() => null);
    return fresh && fresh.user?.id === me.user.id ? { ...me, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw } : me;
  }
}
