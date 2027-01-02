// Single sign-on (server/sso.go): an identity provider proves who someone is; their own password still unlocks the
// library (every SSO sign-in sends the normal password proof, with the round trip's token). The IdP is only navigated
// to (a top-level navigation to /api/auth/sso/start, which redirects there): nothing here fetches from it.
import { api, ApiError } from "./api";
import type { Proof } from "./passkeys";

export interface SsoInfo { enabled: boolean; display_name?: string; mode?: "optional" | "required"; signup?: boolean }

/** Whether this server signs in through an identity provider, and what to call it ("single sign-on" by default). */
export const ssoInfo = (): Promise<SsoInfo> => api<SsoInfo>("GET", "/api/auth/sso").catch(() => ({ enabled: false }));

const DEFAULT_NAME = "single sign-on";
export const nameOf = (n?: string): string => (n && n.trim()) || DEFAULT_NAME;

/** The button's words: "Sign in with single sign-on", "Sign in with Company login". */
export const buttonLabel = (n?: string): string => `Sign in with ${nameOf(n)}`;

/** Starts the round trip: a top-level navigation (the server redirects to the identity provider), never a fetch. */
export function startSso(link?: string): void {
  location.assign(link ?? "/api/auth/sso/start");
}

// ---- where the round trip ends: /sso#done, /sso#linked, /sso#error=<code> ----

type SsoErrorCode = "expired" | "cancelled" | "failed" | "disabled" | "busy" | "not_allowed" | "unverified_email" | "no_account" | "linked_elsewhere" | "setup";
export type SsoReturn = { t: "done" } | { t: "linked" } | { t: "error"; code: string } | { t: "app"; to: string; code?: string; error?: string } | { t: "none" };

/** The Android apps' fixed addresses (as server/sso.go ssoApps): the page sends the browser on to one of these only,
 *  never to an address the fragment names. */
const APPS: Record<string, string> = { android: "cipherfilm://sso", "android-test": "cipherfilm-test://sso" };

/** What the address's fragment says (a fragment never reaches the server). Anything else is "none". An app's round
 *  trip (to=android&s=…&c=… or &error=…) becomes the app's own address with the state and the one-time code, which
 *  counts only with the verifier that stays in the app. */
export function parseReturn(hash: string): SsoReturn {
  const h = hash.replace(/^#/, "");
  const a = h.match(/^to=(android|android-test)&(s=[A-Za-z0-9_-]{16,64}&(?:c=([A-Za-z0-9_-]{16,100})|error=([a-z_]{1,40})))$/);
  if (a) return a[3] ? { t: "app", to: `${APPS[a[1]]}#${a[2]}`, code: a[3] } : { t: "app", to: `${APPS[a[1]]}#${a[2]}`, error: a[4] };
  if (h === "done") return { t: "done" };
  if (h === "linked") return { t: "linked" };
  const m = h.match(/^error=([a-z_]{1,40})$/);
  if (m) return { t: "error", code: m[1] };
  return { t: "none" };
}

const ERRORS: Record<SsoErrorCode, string> = {
  expired: "That took too long, or it was opened in another browser. Start again.",
  cancelled: "The sign-in was cancelled at your identity provider.",
  failed: "Your identity provider's answer wasn't accepted. Try again, or ask your administrator.",
  disabled: "Single sign-on is turned off on this server, or its settings changed meanwhile.",
  busy: "Too many sign-ins at once. Wait a moment, then try again.",
  not_allowed: "Your account at the identity provider isn't allowed to use this server, or your account here is locked. Ask your administrator.",
  unverified_email: "Your identity provider didn't confirm your e-mail address. Confirm it there, then try again.",
  no_account: "There's no account here for your e-mail address. Ask your administrator for an invite.",
  linked_elsewhere: "This account at your identity provider is already linked to another account here.",
  setup: "This server isn't set up yet.",
};
export const GENERIC_ERROR = "Single sign-on didn't work. Try again, or sign in with your password.";

/** A friendly sentence for an error code from the server's fixed list; an unknown code gets a general one. */
export const errorMessage = (code: string): string => (Object.prototype.hasOwnProperty.call(ERRORS, code) ? ERRORS[code as SsoErrorCode] : GENERIC_ERROR);

/** Whether trying the round trip again can help with this error. */
export const retryable = (code: string): boolean => ["expired", "cancelled", "failed", "busy"].includes(code);

// ---- claim: the round trip's result, for the password step that follows ----

export interface SsoClaim { token: string; kind: "signin" | "link" | "signup"; email: string; display_name: string; expires_in: number }

export const EXPIRED = "This single sign-on has ended. Start again.";
export const LINKED_ELSEWHERE = "This account at your identity provider is already linked to another account here. Nothing was changed.";
export const TOO_MANY = "Too many tries. Wait a while, then try again.";

/** An Android app's result, before the page hands it to the app's address: which account it is for. The result stays
 *  unclaimed; an ended one is SsoEnded. */
export async function appCheck(code: string): Promise<{ kind: string; email: string; display_name: string }> {
  try {
    const r = await api<{ kind: string; email: string; display_name: string }>("POST", "/api/auth/sso/app/check", { code });
    if (!r || !["signin", "link", "signup"].includes(r.kind) || typeof r.email !== "string" || !r.email) throw new Error(GENERIC_ERROR);
    return r;
  } catch (e) {
    throw claimProblem(e);
  }
}

/** The person said no: the app's result is dropped on the server, so no app can claim it. */
export const appCancel = (code: string): Promise<unknown> => api("POST", "/api/auth/sso/app/cancel", { code }).catch(() => {});

/** The token is kept in memory only: never in storage, never in the address. */
export async function claim(): Promise<SsoClaim> {
  try {
    const r = await api<SsoClaim>("POST", "/api/auth/sso/claim", {});
    if (!r || typeof r.token !== "string" || !r.token || !["signin", "link", "signup"].includes(r.kind) || typeof r.email !== "string") throw new Error(GENERIC_ERROR);
    return r;
  } catch (e) {
    throw claimProblem(e);
  }
}

/** Refusals of the claim, the SSO password step and the SSO sign-up in plain words; "ended" says the token is gone
 *  (start the round trip again). Anything else (a wrong password) as it is: the token stays usable for a retry. */
export class SsoEnded extends Error {}

export function claimProblem(e: unknown): unknown {
  if (!(e instanceof ApiError)) return e;
  if (e.status === 401 && e.code === "sso_expired") return new SsoEnded(EXPIRED);
  if (e.status === 409 && e.code === "sso_linked_elsewhere") return new SsoEnded(LINKED_ELSEWHERE);
  if (e.status === 429) return new Error(TOO_MANY);
  return e;
}

/** The SSO sign-up's own refusals: the e-mail has an account already (made meanwhile). */
export function signupProblem(e: unknown): unknown {
  const p = claimProblem(e);
  if (p instanceof ApiError && p.status === 409) return new SsoEnded("An account with this e-mail already exists here. Sign in with your password, or start again.");
  return p;
}

// ---- a password sign-in of an account that must use single sign-on ----

/** The server's answer to a right password (or passkey) of an account that signs in through the identity provider
 *  only: its name, or null for any other failure. */
export function ssoRequired(e: unknown): { name: string; message: string } | null {
  if (!(e instanceof ApiError) || e.status !== 403 || e.code !== "sso_required") return null;
  const name = nameOf(typeof e.body?.display_name === "string" ? e.body.display_name : "");
  // the server's own sentence ("This account signs in with …; your password then unlocks it.")
  return { name, message: e.message && e.message !== "Something went wrong." ? e.message : `This account signs in with ${name}. Your password then unlocks it.` };
}

// ---- Account ----

export interface SsoMe { available: boolean; linked: boolean; linked_at: number; display_name?: string; mode?: string; can_unlink: boolean; current?: boolean }

export const me = (): Promise<SsoMe> => api<SsoMe>("GET", "/api/me/sso");
/** The password (and second step) first; the answer is the address that starts the link round trip. */
export async function link(proof: Proof): Promise<void> {
  const r = await api<{ url: string }>("POST", "/api/me/sso/link", proof);
  // only a path on this server: never an address the answer names elsewhere
  if (typeof r?.url !== "string" || !r.url.startsWith("/api/auth/sso/start?")) throw new Error(GENERIC_ERROR);
  startSso(r.url);
}
export async function unlink(proof: Proof): Promise<void> {
  try {
    await api("POST", "/api/me/sso/unlink", proof);
  } catch (e) {
    if (e instanceof ApiError && e.status === 403 && e.code === "sso_required") throw new Error("Single sign-on is required on this server: only an administrator can remove the link.");
    throw e;
  }
}

// ---- Admin ----

export interface SsoSettings {
  enabled: boolean; issuer: string; client_id: string; scopes: string[]; display_name: string; groups_claim: string;
  allowed_groups: string[]; admin_groups: string[]; signup: boolean; mode: "optional" | "required" | string; second_step: boolean;
}
export type SsoField = keyof SsoSettings;
export interface SsoAdminView {
  settings: SsoSettings; stored: SsoSettings; locked: Partial<Record<SsoField | "client_secret", boolean>>; secret_set: boolean;
  redirect_uris: string[]; linked_accounts: number; active: boolean; problem?: string;
}
export interface SsoTest { ok: boolean; issuer?: string; authorization_endpoint?: string; token_endpoint?: string; userinfo_endpoint?: string; warning?: string; error?: string }

export const FIELDS: SsoField[] = ["enabled", "issuer", "client_id", "scopes", "display_name", "groups_claim", "allowed_groups", "admin_groups", "signup", "mode", "second_step"];

/** The environment variable that sets a field on the server: SSO_ISSUER, SSO_CLIENT_SECRET. */
export const envName = (f: string): string => "SSO_" + f.toUpperCase();

/** Groups may contain spaces: split on commas only. */
export const splitGroups = (s: string): string[] => uniq(s.split(","));
/** Scopes never contain spaces: commas or spaces both separate them. */
export const splitScopes = (s: string): string[] => uniq(s.split(/[\s,]+/));
const uniq = (l: string[]): string[] => l.map((x) => x.trim()).filter((x, i, a) => x !== "" && a.indexOf(x) === i);
const joinList = (l: string[] | null | undefined): string => (l ?? []).join(", ");

/** What the admin form holds: lists as typed. */
export interface SsoForm {
  enabled: boolean; issuer: string; client_id: string; scopes: string; display_name: string; groups_claim: string;
  allowed_groups: string; admin_groups: string; signup: boolean; mode: string; second_step: boolean;
  client_secret: string; clear_secret: boolean;
}

export function formOf(v: SsoAdminView): SsoForm {
  const s = v.settings;
  return {
    enabled: !!s.enabled, issuer: s.issuer ?? "", client_id: s.client_id ?? "", scopes: joinList(s.scopes), display_name: s.display_name ?? "",
    groups_claim: s.groups_claim ?? "", allowed_groups: joinList(s.allowed_groups), admin_groups: joinList(s.admin_groups),
    signup: !!s.signup, mode: s.mode || "optional", second_step: !!s.second_step, client_secret: "", clear_secret: false,
  };
}

/** The PUT body without the proof: every field, a locked one with the value in force (the server checks it is
 *  unchanged); the secret only when one was typed (empty keeps the one set), or the wish to remove it. */
export function putBody(v: SsoAdminView, f: SsoForm): { settings: SsoSettings; client_secret?: string; clear_secret?: boolean } {
  const typed: SsoSettings = {
    enabled: f.enabled, issuer: f.issuer.trim(), client_id: f.client_id.trim(), scopes: splitScopes(f.scopes), display_name: f.display_name.trim(),
    groups_claim: f.groups_claim.trim(), allowed_groups: splitGroups(f.allowed_groups), admin_groups: splitGroups(f.admin_groups),
    signup: f.signup, mode: f.mode, second_step: f.second_step,
  };
  const settings = { ...typed } as Record<SsoField, unknown>;
  for (const k of FIELDS) if (v.locked[k]) settings[k] = v.settings[k];
  const out: { settings: SsoSettings; client_secret?: string; clear_secret?: boolean } = { settings: settings as unknown as SsoSettings };
  if (!v.locked.client_secret) {
    if (f.clear_secret) out.clear_secret = true;
    else if (f.client_secret.trim()) out.client_secret = f.client_secret.trim();
  }
  return out;
}

/** The warnings the form shows for what is typed (or in force, for a locked field). */
export function warnings(v: SsoAdminView, f: SsoForm): { openSignup: boolean; secondStep: boolean; required: boolean } {
  const b = putBody(v, f).settings;
  return { openSignup: b.enabled && b.signup && b.allowed_groups.length === 0, secondStep: b.second_step, required: b.mode === "required" };
}

export const adminGet = (): Promise<SsoAdminView> => api<SsoAdminView>("GET", "/api/admin/sso");
export const adminPut = (body: ReturnType<typeof putBody>, proof: Proof): Promise<SsoAdminView> => api<SsoAdminView>("PUT", "/api/admin/sso", { ...body, ...proof });
export const adminTest = (issuer: string): Promise<SsoTest> => api<SsoTest>("POST", "/api/admin/sso/test", { issuer: issuer.trim() });
export const adminUnlink = (id: string): Promise<unknown> => api("DELETE", `/api/admin/users/${encodeURIComponent(id)}/sso`);

/** A refused save in plain words: a field set on the server, or settings the server doesn't accept. */
export function saveProblem(e: unknown): unknown {
  if (!(e instanceof ApiError) || e.status !== 400) return e;
  if (e.code === "locked") {
    const f = typeof e.body?.field === "string" ? e.body.field : "";
    return new Error(f ? `This setting is set on the server (${envName(f)}): change it there.` : e.message);
  }
  return e; // "invalid": the server's own sentence says what
}
