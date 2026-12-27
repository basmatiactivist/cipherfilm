// The server's JSON API, as the web client uses it. The session is the server's cookie, which Android's cookie store
// keeps; the CSRF token comes with /api/me and lives in memory. expo/fetch sends the ciphertext bytes natively.
import { fetch } from "expo/fetch";
import { Platform } from "react-native";
import { t } from "./i18n";

let base = "";
let csrf = "";
let onSessionEnded: () => void = () => {};
let onRevoked: (origin: string, reason: RevokeReason) => void = () => {};

/** How this phone shows in the account's device list (web, Account › Devices); only a label. */
// ASCII only: a header value with any other character makes the request fail before it is sent
// the phone's maker and model ("OPPO CPH2791"), never the name the person gave it in Android's settings (often theirs)
const DEVICE = (() => {
  const c = Platform.constants as { Model?: string; Brand?: string; Manufacturer?: string };
  const model = String(c.Model ?? "Android");
  const maker = String(c.Manufacturer || c.Brand || "");
  const name = maker && !model.toLowerCase().startsWith(maker.toLowerCase()) ? `${maker.toUpperCase() === maker ? maker : maker[0].toUpperCase() + maker.slice(1)} ${model}` : model;
  return `${name.replace(/[^\x20-\x7e]/g, "").slice(0, 60)} (Android app)`;
})();

/** This phone's label (DEVICE): the name it gives when it connects with the web's QR code (pair.ts). */
export const deviceName = () => DEVICE;

/** This app's version ("2.16.0"), sent with every request (X-CF-App): the server tells the account's devices whether
 *  any of its Android apps is too old to open version 3 item keys (server/appversion.go). Only a version, nothing else;
 *  "" (not sent) for anything that doesn't read as one. */
export const cleanVersion = (v: unknown): string =>
  typeof v === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}[0-9A-Za-z.+-]{0,20}$/.test(v) ? v : "";
let appVersion: string | undefined;
const appVersionNow = (): string => {
  if (appVersion === undefined) {
    try { appVersion = cleanVersion((require("../modules/cf-native/src/CfNativeModule").default as { appVersion(): { name: string } }).appVersion().name); } catch { appVersion = ""; }
  }
  return appVersion;
};
/** For the unit tests (plain Node has no native module): the version the app says it is. */
export function setAppVersionForTests(v: string) { appVersion = cleanVersion(v); }

export class ApiError extends Error {
  /** for logs: what the network layer said (a timeout, a refused connection), never shown as the message */
  constructor(public status: number, message: string, public detail = "", public code = "", public body: unknown = null) {
    super(message);
  }
}
const why = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 200);

export const setServer = (origin: string) => { base = origin.replace(/\/+$/, ""); };
export const server = () => base;
export const setCsrf = (t: string) => { csrf = t; };
export const csrfToken = () => csrf;
/** Where a background job sends its requests, with the CSRF token of its own /api/me: the app's server and token stay
 *  as they are, whatever the job does. The session cookie is still the one in Android's cookie store. */
export interface Remote {
  base: string; csrf: string;
  /** a periodic check of the background (noticeCheck.ts): its GETs don't count as using the phone (X-CF-Background),
   *  so they neither keep the session from ending when idle nor show the phone as active in the device list */
  background?: boolean;
  /** the sign-in it was made under (newSignIn): a "signed out" answer to it ends only that one, never a newer one */
  epoch?: number;
}
let epoch = 0;
/** session.ts, when the phone's session may have changed hands: answers to requests made before don't end the new one. */
export const newSignIn = () => { epoch++; };
export const remote = (origin: string): Remote => ({ base: origin.replace(/\/+$/, ""), csrf: "", epoch });
const here = (): Remote => ({ base, csrf, epoch });

export const whenSessionEnds = (f: () => void) => { onSessionEnded = f; };
/** The person signed this phone out from another device: everything it keeps for the account goes. Gets the server
 *  that said so (session.ts checks it is the app's own, also for a background run, which has its own Remote). */
export const whenRevoked = (f: (origin: string, reason: RevokeReason) => void) => { onRevoked = f; };

/** Why another device signed this one out, as the server says (X-CF-Session-Reason, server/sessions.go): the
 *  password changed (and with it the recovery key), or the account was recovered; "" for Account › Devices. */
export type RevokeReason = "" | "password" | "password_recovery_key" | "recovered";
export const revokeReason = (h: string | null): RevokeReason =>
  h === "password" || h === "password_recovery_key" || h === "recovered" ? h : "";

// a request that gets no answer fails instead of waiting forever (uploads get longer for a 4 MB part)
const JSON_TIMEOUT = 20_000;
const BYTES_TIMEOUT = 120_000;
const within = (ms: number) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
/** A time limit that can be moved: a JSON answer gets JSON_TIMEOUT to start, then as long as bytes to arrive (a page
 *  of the library is up to 4 MB, which a slow mobile connection doesn't bring in 20 seconds). */
function limit(ms: number) {
  const c = new AbortController();
  let t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, move(to: number) { clearTimeout(t); t = setTimeout(() => c.abort(), to); }, end() { clearTimeout(t); } };
}

// in the phone's language when they are made (the language can change while the app runs)
const offline = () => t("Can't connect to the server. Check your connection and try again.");
const friendly = (s: string): string | undefined => ({
  "invalid request": t("That didn't work. Check what you entered and try again."),
  "server error": t("The server had a problem. Wait a moment and try again."),
  "not found": t("That couldn't be found. It may have been removed."),
} as Record<string, string>)[s];
const sentence = (s: string): string => friendly(s) ?? (s ? s[0].toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? "" : ".") : s);

function ended(res: Response, path: string, to: Remote) {
  // only an answer from the app's own server ends its session
  if (res.status !== 401 || path.startsWith("/api/auth/")) return;
  // revoked: also to a background run, whose server session.ts compares with the stored one
  if (res.headers.get("X-CF-Session") === "revoked") { if ((to.epoch ?? epoch) === epoch) onRevoked(to.base, revokeReason(res.headers.get("X-CF-Session-Reason"))); }
  else if (to.base === base && path !== "/api/me") onSessionEnded();
}

export async function api<T = any>(method: string, path: string, body?: unknown, to: Remote = here()): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", "X-CF-Device": DEVICE, ...(appVersionNow() ? { "X-CF-App": appVersionNow() } : {}) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && to.csrf) headers["X-CSRF-Token"] = to.csrf;
  if (method === "GET" && to.background) headers["X-CF-Background"] = "1";
  let res: Response;
  const time = limit(JSON_TIMEOUT);
  try {
    res = await fetch(to.base + path, { method, credentials: "include", headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: time.signal });
  } catch (e) {
    time.end();
    throw new ApiError(0, offline(), `${method} ${path.replace(/[0-9a-f]{32}/g, ":id")}: ${why(e)}`);
  }
  time.move(BYTES_TIMEOUT);
  // a body cut off (the time limit, a dropped connection) or that isn't JSON (a proxy's or captive portal's page) is a
  // failed request, never an answer of null that the caller would read from
  let text = "";
  try { text = await res.text(); } catch (e) { if (res.ok) throw new ApiError(0, offline(), `${method} ${path.replace(/[0-9a-f]{32}/g, ":id")}: body ${why(e)}`); } finally { time.end(); }
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) { ended(res, path, to); throw new ApiError(res.status, serverSays(data?.error) ?? t("Something went wrong."), "", data?.code ?? "", data); }
  // a GET always answers with an object or a list; other methods may answer with nothing
  if ((text && data === null) || (method === "GET" && (data === null || typeof data !== "object"))) {
    throw new ApiError(0, offline(), `${method} ${path.replace(/[0-9a-f]{32}/g, ":id")}: ${res.status}, not a JSON answer`);
  }
  return data as T;
}

const RETRYABLE = new Set([0, 408, 429, 500, 502, 503, 504]);

/** PUT ciphertext, retrying network drops and busy servers with backoff (about a minute and a half in all: a phone
 *  changing networks or reconnecting its VPN needs that long); other 4xx fail at once. */
/** The server's own message as a sentence, in the app's language where the app knows it (the server speaks English):
 *  the ones people meet in normal use are in the dictionary, any other stays as the server wrote it. */
function serverSays(msg: unknown): string | undefined {
  if (typeof msg !== "string" || !msg) return undefined;
  return t(sentence(msg));
}

export async function putBytes(path: string, bytes: Uint8Array, to: Remote = here(), tries = 8): Promise<void> {
  let last: ApiError | undefined;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** (i - 1), 30_000)));
    let res: Response;
    try {
      res = await fetch(to.base + path, { method: "PUT", credentials: "include", headers: { "Content-Type": "application/octet-stream", "X-CSRF-Token": to.csrf }, body: bytes as unknown as ArrayBuffer, signal: within(BYTES_TIMEOUT) });
    } catch (e) {
      last = new ApiError(0, offline(), `PUT ${path.replace(/[0-9a-f]{32}/g, ":id")}: ${why(e)}`);
      continue;
    }
    if (res.ok) return;
    ended(res, path, to);
    let msg = t("Something went wrong.");
    try { msg = serverSays((await res.json()).error) ?? msg; } catch { /* no body */ }
    last = new ApiError(res.status, msg);
    if (!RETRYABLE.has(res.status)) break;
  }
  throw last!;
}

export async function getBytes(path: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(base + path, { credentials: "include", signal: within(BYTES_TIMEOUT) });
  } catch (e) {
    throw new ApiError(0, offline(), `GET ${path.replace(/[0-9a-f]{32}/g, ":id")}: ${why(e)}`);
  }
  if (!res.ok) { ended(res, path, here()); throw new ApiError(res.status, t("Couldn't load this item.")); }
  return new Uint8Array(await res.arrayBuffer());
}

/** POST JSON and take the answer as raw bytes (many thumbnails' ciphertext in one request). */
export async function postForBytes(path: string, body: unknown): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(base + path, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body), signal: within(BYTES_TIMEOUT) });
  } catch (e) {
    throw new ApiError(0, offline(), `POST ${path.replace(/[0-9a-f]{32}/g, ":id")}: ${why(e)}`);
  }
  if (!res.ok) { ended(res, path, here()); throw new ApiError(res.status, t("Couldn't load these items.")); }
  return new Uint8Array(await res.arrayBuffer());
}
