// Single sign-on through the browser (server/sso.go). The app first sends the server, itself, this app's name (which
// picks the fixed address the answer comes back to: cipherfilm://sso, cipherfilm-test://sso for a test build), a random
// state and a PKCE-style challenge (POST /api/auth/sso/app), and gets a one-time start token. The identity provider's
// sign-in then happens in the phone's own browser, opened at the server's /api/auth/sso/start with that token only, so
// no web page can start a round trip whose answer comes to this app's address.
// The server sends back only a one-time code (cipherfilm://sso#s=STATE&c=CODE, or #s=STATE&error=REASON), which
// +native-intent.ts hands here. The code counts only together with the verifier of the challenge, which never leaves
// this app's memory until it is sent with the code to POST /api/auth/sso/claim: another app that sees the address
// can't use the code. Like the passkey hand-off (passkeyHandoff.ts): only the waiting request whose state the answer
// carries takes it, once; anything else of this form is ignored.
// No React Native or Expo module at import: +native-intent.ts (and its unit tests in plain Node) load this module.
import { getSodium } from "@crypto/sodium";
import { Sha256 } from "@crypto/sha256";
import { appName, newState, scheme, type Platform } from "./passkeyHandoff";
import { t } from "./i18n";

const STATE = /^[A-Za-z0-9_-]{16,64}$/;

/** A random verifier for one request: 32 random bytes, base64url without padding (43 characters). */
export async function newVerifier(): Promise<string> {
  const s = await getSodium();
  const b = s.randombytes_buf(32);
  try { return s.to_base64(b, s.base64_variants.URLSAFE_NO_PADDING); } finally { s.memzero(b); }
}

/** The challenge sent with the start: base64url (no padding) of SHA-256 of the verifier, as the server checks it. */
export async function challengeOf(verifier: string): Promise<string> {
  const s = await getSodium();
  // the shared SHA-256 (the browser's libsodium build, which the tests run, has none)
  return s.to_base64(new Sha256().update(s.from_string(verifier)).digest(), s.base64_variants.URLSAFE_NO_PADDING);
}

/** What the app sends the server first (POST /api/auth/sso/app): its name, the state and the challenge. */
export function startBody(state: string, challenge: string): { app: string; state: string; challenge: string } {
  if (!STATE.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error(t("Single sign-on didn't work. Try again, or sign in with your password."));
  return { app: appName(), state, challenge };
}

/** The address the browser opens: the server's own start with the one-time token of the server's answer, never
 *  anything else an answer names. https only. */
export function startUrl(server: string, answer: unknown): string {
  const base = server.trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^/?#]/i.test(base)) throw new Error(t("Single sign-on needs the server's https address."));
  const tok = (answer as { t?: unknown } | null)?.t;
  if (typeof tok !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(tok)) throw new Error(t("Single sign-on didn't work. Try again, or sign in with your password."));
  return `${base}/api/auth/sso/start?t=${tok}`;
}

/** Sends the start request to the server (sso.ts: the app's own request to the configured server). */
export type SsoBegin = (body: { app: string; state: string; challenge: string }) => Promise<unknown>;

/** Whether an address that opened the app is single sign-on's answer (cipherfilm://sso#…). */
export const isSsoReturn = (url: string): boolean => new RegExp(`^${scheme().replace(/[\\^$.*+?()[\]{}|\/-]/g, "\\$&")}://sso(?:[/?#]|$)`, "i").test(url);

export type SsoAnswer = { state: string; code: string } | { state: string; error: string } | null;

/** The answer in such an address: its state and the one-time code, or the reason it failed. Anything not exactly of
 *  this form is null (never taken). */
export function readSsoReturn(url: string): SsoAnswer {
  const i = url.indexOf("#");
  if (i < 0) return null;
  const m = /^s=([A-Za-z0-9_-]{16,64})&(?:c=([A-Za-z0-9_-]{16,100})|error=([a-z_]{1,40}))$/.exec(url.slice(i + 1));
  if (!m) return null;
  return m[2] ? { state: m[1], code: m[2] } : { state: m[1], error: m[3] };
}

/** A round trip that ended without a code: the server's reason, or "left" (back without an answer) or "timeout". */
export class SsoFailed extends Error {
  constructor(public reason: string) { super(ssoErrorMessage(reason)); }
}

/** The reasons from the server's fixed list in plain words; any other gets a general sentence. */
export function ssoErrorMessage(reason: string): string {
  switch (reason) {
    case "expired": return t("That took too long, or it was opened in another browser. Start again.");
    case "cancelled": return t("The sign-in was cancelled at your identity provider.");
    case "failed": return t("Your identity provider's answer wasn't accepted. Try again, or ask your administrator.");
    case "disabled": return t("Single sign-on is turned off on this server, or its settings changed meanwhile.");
    case "busy": return t("Too many sign-ins at once. Wait a moment, then try again.");
    case "not_allowed": return t("Your account at the identity provider isn't allowed to use this server, or your account here is locked. Ask your administrator.");
    case "unverified_email": return t("Your identity provider didn't confirm your e-mail address. Confirm it there, then try again.");
    case "no_account": return t("There's no account here for your e-mail address. Ask your administrator for an invite.");
    case "linked_elsewhere": return t("This account at your identity provider is already linked to another account here.");
    case "setup": return t("This server isn't set up yet.");
    case "left": return t("The sign-in in the browser didn't finish. Try again.");
    case "timeout": return t("That took too long. Start again.");
    default: return t("Single sign-on didn't work. Try again, or sign in with your password.");
  }
}

/** How long a request waits for its answer at most. */
export const WAIT_MS = 10 * 60_000;
/** How long after coming back to the app an answer may still arrive. */
export const GRACE_MS = 2500;

let waiting: { state: string; done: (a: SsoAnswer) => void } | null = null;

/** +native-intent.ts: an answer came back. Only the waiting request whose state it carries takes it (once); a stale
 *  answer, or one another app or page made up, is ignored. */
export function ssoReturned(url: string) {
  const a = readSsoReturn(url);
  if (a && waiting && a.state === waiting.state) waiting.done(a);
}

function phone(): Platform {
  // React Native only here, when it runs
  const { AppState, Linking } = require("react-native") as typeof import("react-native");
  return {
    openURL: (u) => Linking.openURL(u),
    onAppState: (f) => AppState.addEventListener("change", f),
    away: () => (require("./autolock") as typeof import("./autolock")).expectAway(),
  };
}

/** The round trip's result for the claim: the one-time code and the verifier of this request's challenge. */
export interface SsoCode { code: string; verifier: string }

/** Opens the server's single sign-on in the browser and waits for its answer. A newer request replaces an older one
 *  (which fails as "left"); coming back to the app without an answer fails it after a short grace; after WAIT_MS it
 *  fails as "timeout". */
export async function viaBrowserSso(server: string, begin: SsoBegin, p: Platform = phone()): Promise<SsoCode> {
  const base = server.trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^/?#]/i.test(base)) throw new Error(t("Single sign-on needs the server's https address."));
  const state = await newState();
  let verifier = await newVerifier();
  const url = startUrl(server, await begin(startBody(state, await challengeOf(verifier))));
  waiting?.done(null);
  return new Promise<SsoCode>((resolve, reject) => {
    let left = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const limit = setTimeout(() => finish(null, "timeout"), WAIT_MS);
    const sub = p.onAppState((s) => {
      if (s !== "active") { left = true; return; }
      if (left) { clearTimeout(grace); grace = setTimeout(() => finish(null), GRACE_MS); }
    });
    const finish = (a: SsoAnswer, why = "left") => {
      if (waiting !== me) return; // settled already, or a newer request waits now
      waiting = null;
      clearTimeout(grace);
      clearTimeout(limit);
      sub.remove();
      if (a && "code" in a) resolve({ code: a.code, verifier });
      else reject(new SsoFailed(a && "error" in a ? a.error : why));
      verifier = "";
    };
    const me = { state, done: (a: SsoAnswer) => finish(a) };
    waiting = me;
    p.away(); // the browser for a while: not a reason to lock
    p.openURL(url).catch(() => finish(null));
  });
}
