// Passkeys through Android's Credential Manager (Passkeys.kt): as the second step of a sign-in (server/passkeys.go),
// only instead of the code from the authenticator app; and sign-in passkeys (server/signinpasskeys.go), a list of their
// own, which sign in and unlock alone with a copy of the master key wrapped under their PRF secret.
import N from "../modules/cf-native/src/CfNativeModule";
import { api, server } from "./api";
import { passkeyFor, passkeyTrouble } from "./twoStep";
import { hostOf, privateHost, viaBrowser, viaBrowserPasskey } from "./passkeyHandoff";
import { t } from "./i18n";
import { getSodium, type Sodium } from "@crypto/sodium";
import { prfSalt } from "@crypto/account";
import { handoffKeyPair, openPrf } from "@crypto/handoff";
import type { KemPair } from "@crypto/sealed";

type J = Record<string, unknown>;
/** cred_id: the credential id (base64url), from a server of 2.18 on; one passkey for both uses has the same one in both
 *  lists. */
export interface Passkey { id: string; cred_id?: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number }
/** What a change to two-step sign-in sends: the password proof and the second step, a code or a passkey's answer. */
export interface Proof { current_auth: string; code?: string; passkey?: J }

export const passkeysSupported = (): boolean => { try { return N.passkeysSupported(); } catch { return false; } };

/** The passkey's trouble in plain words. */
export function passkeyError(e: unknown): Error {
  // the server's /passkey page says this app is too old for it: its own words
  if (e instanceof Error && (e as { code?: unknown }).code === "ERR_UPDATE_APP") return e;
  switch (passkeyTrouble(e)) {
    case "cancelled": return new Error(t("No passkey was used. Try again, or use a code instead."));
    case "none": return new Error(t("This phone has no passkey for this server. Use a code instead."));
    case "unsupported": return new Error(t("Passkeys need Android 14 or newer. Use a code instead."));
    case "server": return new Error(t("Android couldn't check this server for passkeys: it must be reachable from the internet by its https name. Use a code instead."));
    default: {
      // never the bridge's own wording ("Call to function 'CfNative.passkeyGet' has been rejected. → Caused by: …")
      const m = (e instanceof Error ? e.message : String(e)).split(/Caused by:\s*/).pop()?.replace(/\s*\[androidx[^\]]*\]/g, "").trim();
      return new Error(m ? t("The passkey didn't work ({reason}). Try again, or use a code instead.", { reason: m }) : t("The passkey didn't work. Try again, or use a code instead."));
    }
  }
}

/** Refuses a request for another site's passkey (twoStep.ts, passkeyFor). */
function ownServer(options: J, create: boolean) {
  if (!passkeyFor(options, create, server())) throw new Error(t("This server asked for a passkey of another site. Use a code instead."));
}

/** Of the server's options for a passkey's answer, only what a sign-in needs: no extensions. The server must never
 *  choose an extension (it could ask for the PRF secret that opens a passkey's copy of the master key). */
export function requestOnly(options: J): J {
  const out: J = {};
  for (const k of ["challenge", "rpId", "allowCredentials", "userVerification", "timeout"]) if (k in options) out[k] = options[k];
  return out;
}

/** Android's Credential Manager, or the browser for a server on a private network (passkeyHandoff.ts). A server Android
 *  refuses goes to the browser only after the person said yes, each time, never remembered: the server's own page
 *  there can turn any passkey prompt for it into a request for a sign-in passkey's secret (which opens the master key),
 *  and a server can make Android refuse it on purpose. */
async function passkey(op: "get" | "create", options: J): Promise<J> {
  ownServer(options, op === "create");
  const srv = server();
  if (await viaBrowser(srv)) {
    try { return await viaBrowserPasskey(srv, op, options); } catch (e) { throw passkeyError(e); }
  }
  try {
    if (op === "create") return JSON.parse(await N.passkeyCreate(JSON.stringify(options))) as J;
    const answer = JSON.parse(await N.passkeyGet(JSON.stringify(requestOnly(options)))) as J;
    answer.clientExtensionResults = {}; // whatever an extension gave stays on this phone
    return answer;
  } catch (e) {
    if (passkeyTrouble(e) !== "server") throw passkeyError(e);
    if (!(await askBrowser())) throw passkeyError(e);
    try { return await viaBrowserPasskey(srv, op, options); } catch (e2) { throw passkeyError(e2); }
  }
}

export const getPasskey = (options: J): Promise<J> => passkey("get", options);
/** PRF is asked for when the passkey is made (a security key turns hmac-secret on only then), so it can unlock later.
 *  Whatever extensions the server's options name, only that one is asked for. */
const createPasskey = (options: J): Promise<J> => passkey("create", { ...options, extensions: { prf: {} } });

/** Whether a new passkey's provider says it has the PRF secret (undefined: it doesn't say, as through the browser). */
export function prfEnabled(answer: J): boolean | undefined {
  const enabled = ((answer.clientExtensionResults as J | undefined)?.prf as J | undefined)?.enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
}

/** Makes a sign-in passkey: its answer without any extension results (they never go to the server), and whether its
 *  provider says it can give the secret that unlocks. */
export async function createSigninPasskey(options: J): Promise<{ answer: J; prf: boolean | undefined }> {
  const answer = await createPasskey(options);
  const prf = prfEnabled(answer);
  return { answer: { ...answer, clientExtensionResults: {} }, prf };
}

export const list = () => api<{ passkeys: Passkey[]; available: boolean }>("GET", "/api/me/passkeys");
export const remove = (id: string, proof: Proof) => api<{ two_factor: boolean }>("DELETE", `/api/me/passkeys/${encodeURIComponent(id)}`, proof);

/** A passkey's answer for a change that needs a second step (the signed-in session's own challenge). */
export async function proofPasskey(): Promise<J> {
  const { options } = await api<{ options: J }>("POST", "/api/me/2fa/passkey", {});
  return getPasskey(options);
}

/** Adds a passkey; returns the recovery codes when it is the account's first second step (two-step sign-in is on now). */
export async function add(proof: Proof, name: string): Promise<string[] | null> {
  const { options } = await api<{ options: J }>("POST", "/api/me/passkeys/register/begin", proof);
  const credential = await createPasskey(options);
  const r = await api<{ recovery_codes?: string[] }>("POST", "/api/me/passkeys/register/finish", { name, credential });
  return r.recovery_codes ?? null;
}

// ---- sign-in passkeys (server/signinpasskeys.go, docs/CRYPTO.md §5) ----

export interface SigninPasskey { id: string; cred_id?: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number }

/** What to say when a passkey's provider gives no secret for the app's salt (no PRF). */
export const noSecret = () => t("This passkey can't sign in on its own: the password manager or device it's in can't give it the secret it needs. Use another one, like your phone's or computer's own, or a newer password manager.");

export const signinList = () => api<{ passkeys: SigninPasskey[]; available: boolean; max: number }>("GET", "/api/me/signin-passkeys");
export const signinRename = (id: string, name: string) => api("PATCH", `/api/me/signin-passkeys/${encodeURIComponent(id)}`, { name });
export const signinRemove = (id: string) => api("DELETE", `/api/me/signin-passkeys/${encodeURIComponent(id)}`, {});
/** Step 1: the password and, while two-step sign-in is on, the second step; the options to make the passkey with. */
export const signinBegin = async (proof: Proof): Promise<J> => (await api<{ options: J }>("POST", "/api/me/signin-passkeys/begin", proof)).options;
/** Step 2: the new passkey (no extension results); the options of the challenge it answers next, and its id. */
export const signinCheck = (credential: J, name: string) => api<{ options: J; cred_id: string; salt_v?: number }>("POST", "/api/me/signin-passkeys/check", { credential, name });
/** Step 3: its answer (no extension results) and the master key wrapped with its secret; only then is it stored. */
export const signinAdd = (credential: J, wrapped: string, secondStep = false) =>
  api<{ passkey: SigninPasskey; second_step?: Passkey; recovery_codes?: string[] }>("PUT", "/api/me/signin-passkeys", { credential, wrapped_master_prf: wrapped, ...(secondStep ? { second_step: true } : {}) });
/** One of the sign-in passkeys becomes a second step too (the password and, while two-step sign-in is on, a second
 *  step): the recovery codes when it is the account's first second step, else null. */
export async function signinAsSecondStep(id: string, proof: Proof): Promise<string[] | null> {
  const r = await api<{ recovery_codes?: string[] }>("POST", `/api/me/signin-passkeys/${encodeURIComponent(id)}/second-step`, proof);
  return r.recovery_codes ?? null;
}
export const rename = (id: string, name: string) => api("PATCH", `/api/me/passkeys/${encodeURIComponent(id)}`, { name });

// ---- one list of the account's passkeys (Account › Passkeys, app/signin-passkeys.tsx) ----

/** A passkey as the person sees it: what it is used for, signing in (`signin`), as a second step (`step`) or both. The
 *  server keeps the two lists apart; one passkey for both is in both, with the same credential id. Without that id (a
 *  server before 2.18) nothing is matched, so each is shown with its one use. (The web's mergePasskeys.) */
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
  return k.signin && k.step ? t("Signs in, and is a second step") : k.signin ? t("Signs in without the password") : t("Second step after the password");
}

/** Whether two credential ids (base64url, padded or not, or plain base64) are the same. */
export function sameCredId(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return !!a && !!b && n(a) === n(b);
}

const b64uOf = (s: Awaited<ReturnType<typeof getSodium>>, u: Uint8Array) => s.to_base64(u, s.base64_variants.URLSAFE_NO_PADDING);

/** Asks the person whether a passkey prompt may go on in the browser, where the server's own page can see (or ask for)
 *  a passkey's secret that opens the master key. True only for "Continue in browser". The unit tests pass their own. */
type AskBrowser = () => Promise<boolean>;
const askOnPhone: AskBrowser = () => new Promise<boolean>((resolve) => {
  // React Native only here, when it runs: the unit tests (plain Node) load this module
  const { Alert } = require("react-native") as typeof import("react-native");
  Alert.alert(
    t("Continue in the browser?"),
    t("Android couldn't check this server for passkeys. In the browser, the server's own page can get the key that opens your library. Only continue if you trust this server."),
    [
      { text: t("Cancel"), style: "cancel", onPress: () => resolve(false) },
      { text: t("Continue in browser"), onPress: () => resolve(true) },
    ],
    { cancelable: true, onDismiss: () => resolve(false) },
  );
});
let askBrowser: AskBrowser = askOnPhone;
/** For the unit tests: what the question answers. */
export function setAskBrowser(f: AskBrowser | null) { askBrowser = f ?? askOnPhone; }

/** The passkey's secret as the /passkey page sealed it to this request's one-time X-Wing key (crypto/handoff.ts,
 *  sealed_prf3). Nothing else is taken: the X25519 form of pages from 2.15.0 and older is gone. Null when it doesn't
 *  open. */
export function openHandoffSecret(s: Sodium, got: { sealed3?: unknown }, xw: KemPair): Uint8Array | null {
  let secret: Uint8Array | null = null;
  try {
    if (typeof got.sealed3 === "string") secret = openPrf(s, s.from_base64(got.sealed3, s.base64_variants.URLSAFE_NO_PADDING), xw.sk);
  } catch { secret = null; }
  return secret && secret.length === 32 ? secret : null;
}

/** A passkey's answer and the secret its provider derived for this app's PRF salt (null: the provider has none). The
 *  salt is always this app's own, never the server's. The secret never goes to the server: Android's answer carries it
 *  in its extension results, which are taken off here; through the browser it comes back sealed to a one-time key of
 *  this request (the /passkey page, web/src/screens.tsx). The caller zeroes it. */
export async function passkeyWithSecret(options: J): Promise<{ answer: J; secret: Uint8Array | null }> {
  ownServer(options, false);
  const s = await getSodium();
  const opts: J = { ...requestOnly(options), extensions: { prf: { eval: { first: b64uOf(s, prfSalt(s)) } } } };
  const srv = server();
  const viaPage = async (): Promise<{ answer: J; secret: Uint8Array | null }> => {
    // a one-time X-Wing key for this request
    const xw = handoffKeyPair(s);
    try {
      const { sealed_prf: _old, sealed_prf3: sealed3, ...answer } = await viaBrowserPasskey(srv, "get", options, undefined, { xpk: b64uOf(s, xw.pk) });
      return { answer, secret: openHandoffSecret(s, { sealed3 }, xw) };
    } finally {
      s.memzero(xw.sk);
    }
  };
  const native = async (): Promise<{ answer: J; secret: Uint8Array | null }> => {
    const answer = JSON.parse(await N.passkeyGet(JSON.stringify(opts))) as J;
    const first = ((answer.clientExtensionResults as J | undefined)?.prf as J | undefined)?.results as J | undefined;
    answer.clientExtensionResults = {}; // the secret stays on this phone
    let secret: Uint8Array | null = null;
    if (first && typeof first.first === "string") {
      try { secret = s.from_base64(first.first.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"), s.base64_variants.URLSAFE_NO_PADDING); } catch { secret = null; }
    }
    return { answer, secret: secret && secret.length === 32 ? secret : null };
  };
  // a server on a private network: always the browser (Android can't reach it to check it). Any other server: Android's
  // own dialog, whatever an ordinary passkey prompt remembered; a server can make Android refuse it on purpose, so the
  // browser (where the server's page sees the secret) only after the person said yes, each time, never remembered.
  if (privateHost(hostOf(srv))) {
    try { return await viaPage(); } catch (e) { throw passkeyError(e); }
  }
  try {
    return await native();
  } catch (e) {
    if (passkeyTrouble(e) !== "server") throw passkeyError(e);
    if (!(await askBrowser())) throw passkeyError(e);
    try { return await viaPage(); } catch (e2) { throw passkeyError(e2); }
  }
}
