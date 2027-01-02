// Single sign-on (server/sso.go), the requests around the browser round trip (ssoHandoff.ts): whether the server
// offers it, the claim of the round trip's code, and the server's refusals in plain words. The identity provider only
// proves who someone is: the account's own password still unlocks the library, so every SSO sign-in is the normal
// password sign-in with the claim's token added (session.ts login).
import { api, ApiError, remote, setServer } from "./api";
import { SsoFailed, viaBrowserSso, type SsoCode } from "./ssoHandoff";
import type { Platform } from "./passkeyHandoff";
import { t } from "./i18n";

export interface SsoInfo { enabled: boolean; display_name?: string; mode?: "optional" | "required"; signup?: boolean }

/** Whether this server signs in through an identity provider; off when it can't be read (an older server). */
export async function ssoInfo(server: string): Promise<SsoInfo> {
  try {
    const r = await api<SsoInfo>("GET", "/api/auth/sso", undefined, remote(server));
    return r && r.enabled === true ? r : { enabled: false };
  } catch { return { enabled: false }; }
}

/** What to call it: the server's name for it, "single sign-on" by default. */
export function nameOf(n?: unknown): string {
  const v = typeof n === "string" ? n.trim().slice(0, 60) : "";
  return v && v.toLowerCase() !== "single sign-on" ? v : t("single sign-on"); // the server's default, in the app's language
}

export interface SsoClaim { token: string; kind: "signin" | "link" | "signup"; email: string; display_name: string; expires_in: number }

/** The single sign-on ended (the token is gone, or the identity provider's account is linked elsewhere): start over. */
export class SsoEnded extends Error {}

/** Refusals of the claim and of the SSO password step in plain words. A wrong password stays as it is: the token is
 *  still good for another try. */
export function ssoProblem(e: unknown): unknown {
  if (!(e instanceof ApiError)) return e;
  if (e.status === 401 && e.code === "sso_expired") return new SsoEnded(t("This single sign-on has ended. Start again."));
  if (e.status === 409 && e.code === "sso_linked_elsewhere") return new SsoEnded(t("This account at your identity provider is already linked to another account here. Nothing was changed."));
  if (e.status === 429) return new Error(t("Too many tries. Wait a while, then try again."));
  return e;
}

/** Sends the round trip's code with its verifier; the answer's token is kept in memory only. The verifier is dropped
 *  here either way. */
export async function claim(got: SsoCode): Promise<SsoClaim> {
  const body = { code: got.code, verifier: got.verifier };
  got.verifier = "";
  try {
    const r = await api<SsoClaim>("POST", "/api/auth/sso/claim", body);
    if (!r || typeof r.token !== "string" || !r.token || !["signin", "link", "signup"].includes(r.kind) || typeof r.email !== "string" || !r.email) {
      throw new Error(t("Single sign-on didn't work. Try again, or sign in with your password."));
    }
    return r;
  } catch (e) {
    throw ssoProblem(e);
  } finally {
    body.verifier = "";
  }
}

/** The whole round trip for the sign-in screen: the browser, then the claim, on the configured server. */
export async function startSso(server: string, p?: Platform): Promise<SsoClaim> {
  setServer(server);
  let got: SsoCode;
  try {
    got = await viaBrowserSso(server, (body) => api("POST", "/api/auth/sso/app", body), p);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) throw new SsoFailed("disabled"); // off, or a server without this start
    throw ssoProblem(e);
  }
  return claim(got);
}

/** A password (or passkey) sign-in of an account that signs in through the identity provider only: its name, or
 *  null for any other failure. The server says so only after a right password. */
export function ssoRequired(e: unknown): { name: string } | null {
  if (!(e instanceof ApiError) || e.status !== 403 || e.code !== "sso_required") return null;
  return { name: nameOf((e.body as { display_name?: unknown } | null)?.display_name) };
}

// ---- Account ----

export interface SsoMe { available: boolean; linked: boolean; linked_at: number; display_name?: string; mode?: string; can_unlink: boolean; current?: boolean }

export const ssoMe = (): Promise<SsoMe> => api<SsoMe>("GET", "/api/me/sso");

/** The unlink's own refusal in plain words. */
export function unlinkProblem(e: unknown): unknown {
  if (e instanceof ApiError && e.status === 403 && e.code === "sso_required") return new Error(t("Single sign-on is required on this server: only an administrator can remove the link."));
  if (e instanceof ApiError && e.status === 404) return new Error(t("This account isn't linked to single sign-on."));
  return e;
}
