// Passkeys through the browser, for a server Android can't vouch for. Before an app may use a passkey of a domain,
// Google fetches that domain's /.well-known/assetlinks.json from the internet; a server only on a private network
// (Tailscale, a home LAN) is out of its reach, and Android refuses ("passkeys aren't supported for this app"). A
// browser checks the address itself, so for such a server the app opens the server's own /passkey page
// (web/src/screens.tsx PasskeyHandoff), and the answer comes back to this app's own address
// (cipherfilm://passkey#…, cipherfilm-test:// for a test build), which +native-intent.ts hands here.
// The options travel in the address's fragment, which the browser never sends to the server. An answer counts only when
// the browser made it on the configured server's own page for this request (answerFor: origin, kind and challenge).
import { getSodium } from "@crypto/sodium";
import { t } from "./i18n";

type J = Record<string, unknown>;
// Expo's native modules only when used: +native-intent.ts (and its unit tests in plain Node) load this module
const store = () => require("expo-secure-store") as typeof import("expo-secure-store");

let schemeForTests: string | undefined;
/** For the unit tests (plain Node has no Expo config): the scheme the build has, as a test build's "cipherfilm-test". */
export function setSchemeForTests(s: string | undefined) { schemeForTests = s; }
export const scheme = (): string => {
  if (schemeForTests) return schemeForTests;
  try {
    const Constants = require("expo-constants").default as typeof import("expo-constants").default;
    const s = Constants.expoConfig?.scheme;
    return (Array.isArray(s) ? s[0] : s) || "cipherfilm";
  } catch { return "cipherfilm"; }
};
/** What the /passkey page is told to return to (a fixed list there, never an address from here). */
export const appName = (): "android" | "android-test" => (scheme() === "cipherfilm-test" ? "android-test" : "android");

// private names, private IPv4 addresses (only as a whole address, never a name like 10.example.org) and private IPv6
// addresses (only as a literal in brackets: unique local fc00::/7, link-local fe80::/10, loopback). Not *.ts.net: such
// a name can be public too (published from the tailnet to the internet), so it is handled like any other name, and a
// server only in the tailnet gets there through the question before the browser (passkeys.ts).
const PRIVATE_NAME = /(^|\.)(local|lan|home\.arpa|internal|localhost)$/i;
const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const PRIVATE_V4 = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const PRIVATE_V6 = /^\[(?:f[cd][0-9a-f]{2}:[0-9a-f:.]*|fe[89ab][0-9a-f]:[0-9a-f:.]*(?:%[^\]]*)?|::1)\]$/i;

/** Whether the host (as hostOf gives it) is on a private network: Android can't check it for passkeys. */
export const privateHost = (host: string): boolean =>
  PRIVATE_NAME.test(host) || (IPV4.test(host) && PRIVATE_V4.test(host)) || PRIVATE_V6.test(host);

// Until this version a server Android refused was remembered here, and its passkeys went to the browser from then on
// without asking. Never again: that note is deleted where one is left.
const failedKey = (host: string) => `passkey_browser_${host.replace(/[^a-z0-9.-]/gi, "_")}`;
const cleared = new Set<string>();

/** The server's host name ("https://photos.example.org:8443/" is "photos.example.org"). */
export function hostOf(server: string): string {
  const m = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(server.trim());
  return m ? m[1].toLowerCase() : "";
}

/** Whether passkeys for this server go through the browser at once: only a private network's name or address. Any
 *  other server gets Android's own dialog first, every time (the browser only after a question, passkeys.ts). */
export async function viaBrowser(server: string): Promise<boolean> {
  const host = hostOf(server);
  if (!host) return false;
  if (!cleared.has(host)) {
    cleared.add(host);
    await (async () => store().deleteItemAsync(failedKey(host)))().catch(() => {});
  }
  return privateHost(host);
}

const b64u = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s: string) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/** A random state for one request (libsodium's random bytes, as everywhere in the app): the page gives it back with
 *  the answer, and only the request with it takes it. */
export async function newState(): Promise<string> {
  const s = await getSodium();
  return s.to_hex(s.randombytes_buf(16)); // 32 hex characters
}

/** An unlock's one-time X-Wing public key (base64url), which the page seals the passkey's secret to. Since 2.17 no
 *  X25519 key is sent: a server whose page is from 2.15.0 or before can't answer an unlock (it needs an update). */
export interface HandoffKeys { xpk: string }

/** The /passkey page's address with what to do, the options and the request's state in the fragment. */
export function handoffUrl(server: string, op: "get" | "create", options: J, state: string, keys?: HandoffKeys): string {
  const base = server.replace(/\/+$/, "");
  if (!/^https:\/\//i.test(base)) throw new Error(t("Passkeys need the server's https address. Use a code instead."));
  // keys: an unlock (a sign-in passkey): the one-time public keys the page seals the passkey's secret to
  return `${base}/passkey#${b64u(JSON.stringify({ op, options, app: appName(), state, ...(keys ? { xpk: keys.xpk } : {}) }))}`;
}

/** Whether an address that opened the app is the /passkey page's answer. */
export const isPasskeyReturn = (url: string): boolean => url.toLowerCase().startsWith(`${scheme()}://passkey`);

/** The answer in such an address ("s=<state>&a=<answer>" or "s=<state>&error=…"): its state, and the passkey's JSON
 *  or null when it was cancelled or failed (then the page's reason, as "update_app": this app is too old for it). */
export function readReturn(url: string): { state: string; answer: J | null; error?: string } {
  const frag = url.split("#")[1] ?? "";
  const m = /^s=([A-Za-z0-9_-]+)&(?:a=([A-Za-z0-9_-]+)|error=([a-z_]*).*)$/.exec(frag);
  if (!m) return { state: "", answer: null };
  if (!m[2]) return { state: m[1], answer: null, ...(m[3] ? { error: m[3] } : {}) };
  try {
    const v = JSON.parse(unb64u(m[2]));
    return { state: m[1], answer: v && typeof v === "object" && !Array.isArray(v) ? (v as J) : null };
  } catch { return { state: m[1], answer: null }; }
}

/** The browser's origin of the server's address ("https://Photos.example.org:443/" is "https://photos.example.org"):
 *  what the server's own /passkey page writes into a passkey's answer. Empty for anything but https. */
export function originOf(server: string): string {
  const m = /^https:\/\/(\[[^\]]+\]|[^/:?#@]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(server.trim());
  if (!m) return "";
  const port = m[2] && Number(m[2]) !== 443 ? `:${Number(m[2])}` : "";
  return `https://${m[1].toLowerCase()}${port}`;
}

const sameB64u = (a: string, b: string) => {
  const n = (s: string) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return n(a) === n(b);
};

/** Whether a passkey's answer was made on the configured server's own /passkey page for this very request. The
 *  browser writes the page's origin, the kind of request and its challenge into the answer (clientDataJSON, which the
 *  passkey signs); an answer made on another site's page (that the server's page sent the browser on to) never fits. */
export function answerFor(answer: J, server: string, op: "get" | "create", options: J): boolean {
  try {
    const r = answer.response as J | undefined;
    const want = originOf(server);
    if (!want || !r || typeof r.clientDataJSON !== "string" || typeof options.challenge !== "string") return false;
    const c = JSON.parse(unb64u(r.clientDataJSON)) as J;
    return c.origin === want && c.type === (op === "get" ? "webauthn.get" : "webauthn.create") && c.crossOrigin !== true &&
      typeof c.challenge === "string" && !!c.challenge && sameB64u(c.challenge, options.challenge);
  } catch { return false; }
}

let waiting: { state: string; done: (url: string | null) => void } | null = null;

/** +native-intent.ts: the page sent an answer back. Only the waiting request whose state it carries takes it; any
 *  other address of this form (a stale answer, one another app or page made up) is ignored. */
export function passkeyReturned(url: string) {
  if (waiting && readReturn(url).state === waiting.state) waiting.done(url);
}

/** Opens the server's /passkey page in the browser and waits for its answer. Rejects when the person comes back
 *  without one (cancelled, or the browser didn't hand it back). */
/** What the wait needs from the phone (React Native's; the unit tests pass their own). */
export interface Platform {
  openURL: (url: string) => Promise<unknown>;
  onAppState: (f: (state: string) => void) => { remove: () => void };
  away: () => void;
}
function phone(): Platform {
  // React Native only here, when it runs: the unit tests (plain Node) load this module through the sign-in
  const { AppState, Linking } = require("react-native") as typeof import("react-native");
  return {
    openURL: (u) => Linking.openURL(u),
    onAppState: (f) => AppState.addEventListener("change", f),
    away: () => (require("./autolock") as typeof import("./autolock")).expectAway(),
  };
}

export async function viaBrowserPasskey(server: string, op: "get" | "create", options: J, p: Platform = phone(), keys?: HandoffKeys): Promise<J> {
  const state = await newState();
  const url = handoffUrl(server, op, options, state, keys);
  waiting?.done(null);
  return new Promise<J>((resolve, reject) => {
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sub = p.onAppState((s) => {
      if (s !== "active") { left = true; return; }
      // back in the app: the answer comes with this, or shortly after; nothing means it was left without one
      if (left) { clearTimeout(timer); timer = setTimeout(() => finish(null), 2500); }
    });
    const finish = (u: string | null) => {
      if (waiting !== me) return; // settled already, or a newer request is waiting now
      waiting = null;
      clearTimeout(timer);
      sub.remove();
      const got = u ? readReturn(u) : null;
      const answer = got?.answer ?? null;
      if (!answer && got?.error === "update_app") reject(Object.assign(new Error(t("This app is too old for passkeys through the browser. Update Cipherfilm, then try again.")), { code: "ERR_UPDATE_APP" }));
      else if (answer && !answerFor(answer, server, op, options)) reject(new Error(t("its answer was made for another site, not for this server")));
      else if (answer) resolve(answer); else reject(Object.assign(new Error(t("No passkey was used. Try again, or use a code instead.")), { code: "ERR_PASSKEY_CANCELLED" }));
    };
    const me = { state, done: finish };
    waiting = me;
    p.away(); // the browser for a moment: not a reason to lock
    p.openURL(url).catch(() => finish(null));
  });
}
