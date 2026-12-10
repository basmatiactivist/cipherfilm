// Passkeys as the second step of a sign-in (server/passkeys.go), through Android's Credential Manager (Passkeys.kt).
// Never instead of the password, which derives the keys: only instead of the code from the authenticator app.
import N from "../modules/cf-native/src/CfNativeModule";
import { api, server } from "./api";
import { passkeyFor, passkeyTrouble } from "./twoStep";
import { rememberBrowser, viaBrowser, viaBrowserPasskey } from "./passkeyHandoff";
import { t } from "./i18n";
import { getSodium } from "@crypto/sodium";
import { prfSalt } from "@crypto/account";

type J = Record<string, unknown>;
export interface Passkey { id: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number; unlock?: boolean }
/** What a change to two-step sign-in sends: the password proof and the second step, a code or a passkey's answer. */
export interface Proof { current_auth: string; code?: string; passkey?: J }

export const passkeysSupported = (): boolean => { try { return N.passkeysSupported(); } catch { return false; } };

/** The passkey's trouble in plain words. */
export function passkeyError(e: unknown): Error {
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

/** Android's Credential Manager, or the browser for a server Android can't vouch for (passkeyHandoff.ts); a server
 *  Android refuses is remembered and tried once more through the browser at once. */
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
    rememberBrowser(srv);
    try { return await viaBrowserPasskey(srv, op, options); } catch (e2) { throw passkeyError(e2); }
  }
}

export const getPasskey = (options: J): Promise<J> => passkey("get", options);
/** PRF is asked for when the passkey is made (a security key turns hmac-secret on only then), so it can unlock later. */
const createPasskey = (options: J): Promise<J> => passkey("create", { ...options, extensions: { prf: {} } });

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

// ---- passkey unlock (server/passkeyunlock.go, docs/CRYPTO.md §5) ----

export const noSecret = () => t("This passkey can't unlock your library: the password manager it's in doesn't support it. It still works as the second step of a sign-in.");

const b64uOf = (s: Awaited<ReturnType<typeof getSodium>>, u: Uint8Array) => s.to_base64(u, s.base64_variants.URLSAFE_NO_PADDING);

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
    const kp = s.crypto_box_keypair();
    try {
      const { sealed_prf: sealed, ...answer } = await viaBrowserPasskey(srv, "get", options, undefined, b64uOf(s, kp.publicKey));
      let secret: Uint8Array | null = null;
      if (typeof sealed === "string") {
        try { secret = s.crypto_box_seal_open(s.from_base64(sealed, s.base64_variants.URLSAFE_NO_PADDING), kp.publicKey, kp.privateKey); } catch { secret = null; }
      }
      return { answer, secret: secret && secret.length === 32 ? secret : null };
    } finally {
      s.memzero(kp.privateKey);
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
  if (await viaBrowser(srv)) {
    try { return await viaPage(); } catch (e) { throw passkeyError(e); }
  }
  try {
    return await native();
  } catch (e) {
    if (passkeyTrouble(e) !== "server") throw passkeyError(e);
    rememberBrowser(srv);
    try { return await viaPage(); } catch (e2) { throw passkeyError(e2); }
  }
}

export const beginUnlock = async (id: string, currentAuth: string): Promise<J> =>
  (await api<{ options: J }>("POST", `/api/me/passkeys/${encodeURIComponent(id)}/unlock/begin`, { current_auth: currentAuth })).options;
export const finishUnlock = (id: string, credential: J, wrapped: string) =>
  api("PUT", `/api/me/passkeys/${encodeURIComponent(id)}/unlock`, { credential, wrapped_master_prf: wrapped });
export const removeUnlock = (id: string) => api("DELETE", `/api/me/passkeys/${encodeURIComponent(id)}/unlock`, {});
