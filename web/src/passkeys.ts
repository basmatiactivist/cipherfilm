// Passkeys as the second step of a sign-in (server/passkeys.go): never instead of the password, which derives the
// keys; only instead of the code from an authenticator app. The server sends WebAuthn options as JSON (binary fields
// base64url); the browser wants ArrayBuffers, and the answer goes back as JSON again.
import { api } from "./api";

type J = Record<string, any>;

/** cred_id: the credential id (base64url), from a server of 2.18 on; one passkey for both uses has the same one in both
 *  lists. */
export interface Passkey { id: string; cred_id?: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number }

const fromB64u = (s: string): Uint8Array<ArrayBuffer> => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
};

export const toB64u = (buf: ArrayBuffer | ArrayBufferView): string => {
  const u = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const descriptors = (l?: J[]) => l?.map((d) => ({ ...d, id: fromB64u(d.id) }));

/** The server's creation options as navigator.credentials.create wants them. The PRF extension is always asked for
 *  (and nothing else): a security key turns hmac-secret on only when the passkey is made, and without it the passkey
 *  could never unlock later (passkey unlock). */
export function creationOptions(o: J): PublicKeyCredentialCreationOptions {
  return { ...o, challenge: fromB64u(o.challenge), user: { ...o.user, id: fromB64u(o.user.id) }, excludeCredentials: descriptors(o.excludeCredentials), extensions: { prf: {} } } as unknown as PublicKeyCredentialCreationOptions;
}

/** The server's request options as navigator.credentials.get wants them. The PRF salt, when asked for, is always this
 *  app's own (prfSalt), never one the server chose. */
export function requestOptions(o: J, salt?: Uint8Array): PublicKeyCredentialRequestOptions {
  const out: J = { ...o, challenge: fromB64u(o.challenge), allowCredentials: descriptors(o.allowCredentials) };
  const { prf: _, ...ext } = (o.extensions ?? {}) as J;
  out.extensions = salt ? { ...ext, prf: { eval: { first: new Uint8Array(salt) } } } : Object.keys(ext).length ? ext : undefined;
  if (!out.extensions) delete out.extensions;
  return out as unknown as PublicKeyCredentialRequestOptions;
}

/** A new or used passkey's answer, as JSON for the server. */
export function credentialJSON(c: PublicKeyCredential): J {
  const r = c.response as AuthenticatorAttestationResponse & AuthenticatorAssertionResponse;
  const response: J = { clientDataJSON: toB64u(r.clientDataJSON) };
  if ("attestationObject" in r && r.attestationObject) {
    response.attestationObject = toB64u(r.attestationObject);
    if (typeof r.getTransports === "function") response.transports = r.getTransports();
  } else {
    response.authenticatorData = toB64u(r.authenticatorData);
    response.signature = toB64u(r.signature);
    if (r.userHandle) response.userHandle = toB64u(r.userHandle);
  }
  return { id: c.id, rawId: toB64u(c.rawId), type: c.type, response, clientExtensionResults: {}, authenticatorAttachment: c.authenticatorAttachment ?? undefined };
}

/** Whether this browser can use passkeys here: WebAuthn, in a secure context, and the page reached by a name. */
export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof window.PublicKeyCredential === "function" && !!navigator.credentials &&
    !/^\[|^\d+\.\d+\.\d+\.\d+$/.test(location.hostname);
}

/** Why the browser's passkey dialog ended without a passkey, in plain words. */
export function passkeyFailure(e: unknown): Error {
  const n = (e as { name?: string } | null)?.name;
  if (n === "NotAllowedError" || n === "AbortError") return new Error("No passkey was used. Try again, or use a code instead.");
  if (n === "InvalidStateError") return new Error("This passkey is already added.");
  if (n === "SecurityError") return new Error("Passkeys work only when Cipherfilm is opened by its https address.");
  return e instanceof Error ? e : new Error(String(e));
}

/** Asks the browser for a passkey's answer to the server's request options. */
export async function getPasskey(options: J): Promise<J> {
  let c: Credential | null;
  try {
    c = await navigator.credentials.get({ publicKey: requestOptions(options) });
  } catch (e) {
    throw passkeyFailure(e);
  }
  if (!c) throw new Error("No passkey was used. Try again, or use a code instead.");
  return credentialJSON(c as PublicKeyCredential);
}

/** A passkey's answer plus the secret its provider derived for the PRF salt (null: the provider has none). The secret
 *  stays here: credentialJSON never sends extension results. The caller zeroes it. */
export async function getPasskeyWithSecret(options: J, salt: Uint8Array): Promise<{ answer: J; secret: Uint8Array | null }> {
  let c: Credential | null;
  try {
    c = await navigator.credentials.get({ publicKey: requestOptions(options, salt) });
  } catch (e) {
    throw passkeyFailure(e);
  }
  if (!c) throw new Error("No passkey was used. Try again.");
  const pc = c as PublicKeyCredential;
  const first = (pc.getClientExtensionResults() as J).prf?.results?.first as ArrayBuffer | ArrayBufferView | undefined;
  const secret = first ? new Uint8Array(first instanceof ArrayBuffer ? first : first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength)) : null;
  return { answer: credentialJSON(pc), secret: secret && secret.length === 32 ? secret : null };
}

/** What to say when a passkey's provider gave no secret for the salt (no PRF). */
export const NO_SECRET = "This passkey can't sign in on its own: the password manager or device it's in can't give it the secret it needs. Use another one, like your phone's or computer's own, or a newer password manager.";

/** Asks the browser to make a passkey for the server's creation options. */
export async function createPasskey(options: J): Promise<J> {
  return (await createPasskeyPRF(options)).answer;
}

/** The same, and whether the provider says the passkey has the PRF secret (undefined: it doesn't say). */
export async function createPasskeyPRF(options: J): Promise<{ answer: J; prf: boolean | undefined }> {
  let c: Credential | null;
  try {
    c = await navigator.credentials.create({ publicKey: creationOptions(options) });
  } catch (e) {
    throw passkeyFailure(e);
  }
  if (!c) throw new Error("No passkey was made.");
  const pc = c as PublicKeyCredential;
  const enabled = (pc.getClientExtensionResults() as J).prf?.enabled;
  return { answer: credentialJSON(pc), prf: typeof enabled === "boolean" ? enabled : undefined };
}

// ---- the account's passkeys ----

/** What a change to two-step sign-in sends: the password proof and the second step, a code or a passkey's answer. */
export interface Proof { current_auth: string; code?: string; passkey?: J }

export const list = () => api<{ passkeys: Passkey[]; available: boolean; max: number }>("GET", "/api/me/passkeys");
export const rename = (id: string, name: string) => api("PATCH", `/api/me/passkeys/${encodeURIComponent(id)}`, { name });
export const remove = (id: string, proof: Proof) => api<{ two_factor: boolean }>("DELETE", `/api/me/passkeys/${encodeURIComponent(id)}`, proof);

/** A passkey's answer for a change that needs a second step (the signed-in session's own challenge). */
export async function proofPasskey(): Promise<J> {
  const { options } = await api<{ options: J }>("POST", "/api/me/2fa/passkey", {});
  return getPasskey(options);
}

/** Starts adding a passkey (checks the password and the second step): the options for the browser. */
export const beginAdd = async (proof: Proof): Promise<J> => (await api<{ options: J }>("POST", "/api/me/passkeys/register/begin", proof)).options;

/** Makes the passkey (call it right on a tap) and stores it; returns the recovery codes when it is the account's first
 *  second step (two-step sign-in is on now). */
export async function finishAdd(options: J, name: string): Promise<string[] | null> {
  const credential = await createPasskey(options);
  const r = await api<{ recovery_codes?: string[] }>("POST", "/api/me/passkeys/register/finish", { name, credential });
  return r.recovery_codes ?? null;
}

/** A name for a new passkey, from what this browser runs on; the person can change it. */
export function suggestName(ua: string): string {
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `Passkey on ${os}` : "Passkey";
}

// ---- the apps' hand-off (docs/THREAT_MODEL.md, "Passkeys") ----

/** Which app asked: the Android app (its release or test build). A hand-off that names no app, or another one, is
 *  refused: only these fixed addresses are ever answered. */
export type HandoffApp = "android" | "android-test";
/** Where each app's answer goes: fixed here, never an address taken from the hand-off. */
const RETURN: Record<HandoffApp, string> = {
  android: "cipherfilm://passkey#",
  "android-test": "cipherfilm-test://passkey#",
};

/** What an app hands to /passkey in the address's fragment (never sent to the server): what to do, the options, which
 *  app it is, and a random state its answer must carry back, so the app takes only the answer to its
 *  own request. */
export interface Handoff {
  op: "get" | "create"; options: J; app: HandoffApp; state?: string; xpk?: string;
  /** an unlock from an app of 2.15.0 or older: only an X25519 key, no X-Wing key. Not answered: the page asks the person
   *  to update the app, and returns UPDATE_APP. */
  tooOld?: true;
}
/** The error the page returns to an app too old for the hand-off (no X-Wing key). */
export const UPDATE_APP = "update_app";
/** A one-time X-Wing public key in base64url (crypto/handoff.ts HANDOFF_XPK_B64_LEN). */
const XPK = /^[A-Za-z0-9_-]{1622}$/;
/** Whether the hand-off asks for an unlock: the passkey's secret, sealed to the app's one-time key. */
export const unlocks = (h: Handoff): boolean => !!h.xpk;

const own = (o: unknown, k: string) => !!o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
/** The account name a passkey made through the hand-off gets in the password manager: always this, never a name from
 *  the link (which anyone can write), so a link can't plant a passkey under a name of its choice. */
export const HANDOFF_USER_NAME = "Cipherfilm";
/** A user handle as the server makes it (server/passkeys.go WebAuthnID: the account id, 32 lowercase hex characters),
 *  in base64url. */
const USER_HANDLE = /^[0-9a-f]{32}$/;
const userHandleOK = (v: unknown): boolean => {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(v)) return false;
  try { return USER_HANDLE.test(new TextDecoder().decode(fromB64u(v))); } catch { return false; }
};

/** Only the fields the server's options have (server/passkeys.go): a link made by someone else can't add a user name
 *  of its choice, extensions or an attestation request to what the browser is asked. For a "create", the user's name
 *  and display name are never the link's (HANDOFF_USER_NAME), and its handle only one of the server's form (else no
 *  hand-off). */
function pickOptions(op: "get" | "create", o: J): J {
  const take = (src: J, keys: string[]) => Object.fromEntries(keys.filter((k) => own(src, k)).map((k) => [k, src[k]]));
  if (op === "get") return take(o, ["challenge", "rpId", "allowCredentials", "userVerification", "timeout"]);
  const out = take(o, ["challenge", "pubKeyCredParams", "timeout", "excludeCredentials", "authenticatorSelection"]);
  if (own(o, "rp")) out.rp = take(o.rp as J, ["id", "name"]);
  out.user = { id: (o.user as J).id, name: HANDOFF_USER_NAME, displayName: HANDOFF_USER_NAME };
  out.attestation = "none";
  return out;
}

export function readHandoff(hash: string): Handoff | null {
  try {
    const h = JSON.parse(new TextDecoder().decode(fromB64u(hash.replace(/^#/, ""))));
    if (!((h?.op === "get" || h?.op === "create") && h.options && typeof h.options.challenge === "string")) return null;
    const app: unknown = h.app;
    if (typeof app !== "string" || !own(RETURN, app)) return null;
    if (h.state !== undefined && !(typeof h.state === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(h.state))) return null;
    // an unlock (passkey unlock): the app's one-time X-Wing public key, which the passkey's secret is sealed to
    // (crypto/handoff.ts). pk, an X25519 key, is what apps of 2.15.0 and older send (2.16 apps send it next to xpk): it
    // is never used; with no xpk the app is too old and is told to update
    if (h.pk !== undefined && !(h.op === "get" && typeof h.pk === "string" && /^[A-Za-z0-9_-]{43}$/.test(h.pk))) return null;
    if (h.xpk !== undefined && !(h.op === "get" && typeof h.xpk === "string" && XPK.test(h.xpk))) return null;
    if (h.pk && !h.xpk) return { op: "get", options: pickOptions("get", h.options), app: app as HandoffApp, ...(h.state ? { state: h.state } : {}), tooOld: true };
    // a sign-in by passkey alone (no passkeys named: any of the person's) only for an app that sent its one-time key: the
    // answer then signs in and unlocks, and a link made by someone else must not be able to ask for it bare
    const named = Array.isArray(h.options.allowCredentials) && h.options.allowCredentials.length > 0;
    if (h.op === "get" && !named && !h.xpk) return null;
    // a passkey is made only for a user handle of the server's form (the name the link gives is never used)
    if (h.op === "create" && !(h.options.user && typeof h.options.user === "object" && userHandleOK(h.options.user.id))) return null;
    return { op: h.op, options: pickOptions(h.op, h.options), app: app as HandoffApp, ...(h.state ? { state: h.state } : {}), ...(h.xpk ? { xpk: h.xpk } : {}) };
  } catch { /* not a hand-off */ }
  return null;
}

/** What the /passkey page warns of before it asks for the passkey. Any answer to a "get" can sign the app in: the page
 *  can't tell a sign-in passkey's challenge from a second step's, and naming a passkey in the link (which its author
 *  chooses) doesn't make it less, so every "get" is said to sign in; one with the app's one-time key also unlocks. A
 *  "create" makes a passkey for this server in the password manager, which may take the place of one there already. */
export function handoffWarning(h: Handoff): "unlocks" | "signsIn" | "creates" {
  if (h.op !== "get") return "creates";
  return unlocks(h) ? "unlocks" : "signsIn";
}

/** Whether the app the hand-off names can be on this device (ua: the browser's user agent): the Android app's answer
 *  goes back only from Android. So a link opened on a computer can't send its answer to an address no Cipherfilm app
 *  there claims (another app could). */
export function handoffFits(app: HandoffApp, ua: string): boolean {
  return own(RETURN, app) && /Android/.test(ua);
}

/** Where the answer goes back to the app: its own fixed address. With a state: "s=<state>&a=<answer>" or
 *  "s=<state>&error=…"; without: the answer or "error=…" alone. */
export function handoffReturn(answer: J | null, error: string, app: HandoffApp, state?: string): string {
  const body = answer ? toB64u(new TextEncoder().encode(JSON.stringify(answer))) : "error=" + encodeURIComponent(error || "cancelled");
  return RETURN[app] + (state ? `s=${state}&` + (answer ? `a=${body}` : body) : body);
}

// ---- sign-in passkeys (server/signinpasskeys.go): apart from those of two-step sign-in ----

export interface SigninPasskey { id: string; cred_id?: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number }

export const signinList = () => api<{ passkeys: SigninPasskey[]; available: boolean; max: number }>("GET", "/api/me/signin-passkeys");
export const signinRename = (id: string, name: string) => api("PATCH", `/api/me/signin-passkeys/${encodeURIComponent(id)}`, { name });
export const signinRemove = (id: string) => api("DELETE", `/api/me/signin-passkeys/${encodeURIComponent(id)}`, {});

/** Step 1: the password and, while two-step sign-in is on, the second step; the options to make the passkey with. */
export const signinBegin = async (proof: Proof): Promise<J> => (await api<{ options: J }>("POST", "/api/me/signin-passkeys/begin", proof)).options;
/** Step 2: the new passkey; the options of the challenge it then answers with the PRF salt. */
export const signinCheck = (credential: J, name: string) => api<{ options: J; cred_id: string }>("POST", "/api/me/signin-passkeys/check", { credential, name });
/** Step 3: its answer and the master key wrapped with its secret; only then is it stored. secondStep: stored as a
 *  second step of two-step sign-in too (the same passkey, one for both); then the recovery codes come back when it is the
 *  account's first second step. */
export const signinAdd = (credential: J, wrapped: string, secondStep = false) =>
  api<{ passkey: SigninPasskey; second_step?: Passkey; recovery_codes?: string[] }>("PUT", "/api/me/signin-passkeys", { credential, wrapped_master_prf: wrapped, ...(secondStep ? { second_step: true } : {}) });
/** One of the sign-in passkeys becomes a second step too (the password and, while two-step sign-in is on, a second
 *  step): the recovery codes when it is the account's first second step, else null. */
export async function signinAsSecondStep(id: string, proof: Proof): Promise<string[] | null> {
  const r = await api<{ passkey: Passkey; recovery_codes?: string[] }>("POST", `/api/me/signin-passkeys/${encodeURIComponent(id)}/second-step`, proof);
  return r.recovery_codes ?? null;
}

// ---- one list of the account's passkeys (Account › Passkeys) ----

/** A passkey as the person sees it: what it is used for, signing in (`signin`), as a second step (`step`) or both. The
 *  server keeps the two lists apart; one passkey for both is in both, with the same credential id. Without that id (a
 *  server before 2.18) nothing is matched, so each is shown with its one use. */
export interface AccountPasskey { key: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number; signin?: SigninPasskey; step?: Passkey }

export function mergePasskeys(signin: SigninPasskey[], steps: Passkey[]): AccountPasskey[] {
  const byCred = new Map<string, Passkey>();
  for (const k of steps) if (k.cred_id) byCred.set(k.cred_id, k);
  const out: AccountPasskey[] = [];
  const taken = new Set<string>();
  for (const k of signin) {
    const step = k.cred_id ? byCred.get(k.cred_id) : undefined;
    if (step) taken.add(step.id);
    out.push({ key: "s:" + k.id, name: k.name, rp_id: k.rp_id, here: k.here, created_at: Math.min(k.created_at, step?.created_at ?? k.created_at),
      last_used_at: Math.max(k.last_used_at, step?.last_used_at ?? 0), signin: k, step });
  }
  for (const k of steps) if (!taken.has(k.id)) out.push({ key: "t:" + k.id, name: k.name, rp_id: k.rp_id, here: k.here, created_at: k.created_at, last_used_at: k.last_used_at, step: k });
  return out.sort((a, b) => a.created_at - b.created_at || a.key.localeCompare(b.key));
}

/** What a passkey is used for, in the words of the list. */
export function passkeyUse(k: Pick<AccountPasskey, "signin" | "step">): string {
  return k.signin && k.step ? "Signs in, and is a second step" : k.signin ? "Signs in without the password" : "Second step after the password";
}
