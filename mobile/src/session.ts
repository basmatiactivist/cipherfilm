// Who is signed in, and whether the library is unlocked. The master key lives in memory only, plus (if the person
// chose it) in the phone's hardware keystore, released only after a fingerprint or face check.
import { useSyncExternalStore } from "react";
import * as SecureStore from "expo-secure-store";
import { getSodium, b64, unb64 } from "@crypto/sodium";
import { loginProof, loginProofs, newRecoveryKit, normEmail, type Raise, rewrapForPassword, unlockMasterKey, unlockWithPasskey as openWithPasskey, wrapForPasskey, wrapForRaise } from "@crypto/account";
import { open, LABEL } from "@crypto/wrap";
import type { KdfParams } from "@crypto/kdf";
import { api, ApiError, deviceName, newSignIn, remote, type RevokeReason, server, setCsrf, setServer, whenRevoked, whenSessionEnds } from "./api";
import { PairFailed, type PairIO } from "./pair";
import { t, tn } from "./i18n";
import { anchored, counted, readGuesses, waitMs } from "./guesses";
import N from "../modules/cf-native/src/CfNativeModule";
import { codeProblem, methods, pendingToken, withStep, type Step } from "./twoStep";
import { createSigninPasskey, getPasskey, noSecret, passkeyWithSecret, sameCredId, signinAdd, signinBegin, signinCheck, type Proof } from "./passkeys";
import { httpsMap } from "@places/mapHosts";
import { passwordCommit } from "./passwordChange";
import { SsoEnded, ssoProblem, unlinkProblem } from "./sso";

export interface Me {
  user: { id: string; email: string; role: "admin" | "user"; nsfw?: boolean };
  csrf: string;
  kdf: KdfParams;
  wrapped_master_pw: string;
  wrapped_privkey: string;
  pubkey: string;
  /** the account's X-Wing public key (docs/CRYPTO.md section 3, version 3); "" or absent until a device with the master
   *  key set it (postQuantum.ts), and never trusted as it comes: the app computes its own from the master key */
  kem_pubkey?: string;
  /** a signed-in Android app of the account is older than 2.15.0 or didn't say its version (server/appversion.go): no
   *  leftover item key is sealed again with version 3 meanwhile, which such an app can't open (crypto/reseal.ts) */
  old_android_apps?: boolean;
  /** this phone in the device list, and the device that computes the search index ("" = none yet; docs/SEARCH.md) */
  session_id?: string;
  indexer?: string;
  /** the server's version (older servers don't send it) */
  server_version?: string;
  /** the map tab's base map styles (light, dark: tried in order); absent when the server turned the map off */
  map?: { light: string[]; dark: string[] };
  /** two-step sign-in is on: a new sign-in asks for a code after the password (older servers don't send it) */
  two_factor?: boolean;
  /** sharing (docs/SHARING.md): the published signing key and identity statement ("" until a device set them; absent
   *  on a server without sharing, which hides it here), never trusted as they come (sigkey.ts computes its own) */
  sig_pubkey?: string;
  identity_sig?: string;
  /** sharing is on for this account: the administrator's switches, server-wide and per account */
  sharing?: boolean;
}

type Phase = "starting" | "noServer" | "signedOut" | "locked" | "unlocked";
interface State {
  phase: Phase; server: string; me: Me | null; masterKey: Uint8Array | null; biometric: boolean; notice?: string;
  /** locked with "Lock now" or by shaking: the unlock screen then waits for a tap instead of asking for the
   *  fingerprint at once (the phone may be in someone else's hand) */
  byHand?: boolean;
}

let state: State = { phase: "starting", server: "", me: null, masterKey: null, biometric: false };
const subs = new Set<() => void>();
const set = (patch: Partial<State>) => {
  // only https map styles, from the hosts the question before the map names (mapHosts.ts)
  if (patch.me) patch = { ...patch, me: { ...patch.me, map: httpsMap(patch.me.map) } };
  state = { ...state, ...patch };
  subs.forEach((f) => f());
};

/** Everything derived from the master key (item keys, decrypted names and images) registers here and is wiped at
 *  every lock, sign-out, session end or server change, not in one screen. "ended" is everything but a plain lock. */
type Wipe = (how: "locked" | "ended") => void;
const wipers = new Set<Wipe>();
export const onWipe = (f: Wipe) => { wipers.add(f); };
function wipe(how: "locked" | "ended") {
  for (const f of wipers) { try { f(how); } catch { /* keep wiping the rest */ } }
}

/** What this phone keeps for the account beyond the key (backup and search settings, the session cookie) registers
 *  here and is deleted at sign-out, not when the server ends the session (the backup goes on after signing in again). */
const signOuts = new Set<() => Promise<void> | void>();
export const onSignOut = (f: () => Promise<void> | void) => { signOuts.add(f); };
async function forgetAccount() {
  for (const f of signOuts) { try { await f(); } catch { /* keep deleting the rest */ } }
}

/** What only the person's own sign-out, deleting the account or leaving the server deletes, never a session the server
 *  ended (a plain 401, a revoked one): which metadata versions this phone saw (library.ts). Otherwise a server could
 *  make the phone forget them just by ending the session, then hand out older metadata as current. */
const ownSignOuts = new Set<() => void>();
export const onOwnSignOut = (f: () => void) => { ownSignOuts.add(f); };
function ownSignOut() {
  for (const f of ownSignOuts) { try { f(); } catch { /* the rest */ } }
}

/** Called whenever who the phone's session belongs to may have changed (a session end, a sign-in, another account,
 *  another server): work running for the account before (the backup) stops before its next request. */
const handovers = new Set<() => void>();
export const onSessionChange = (f: () => void) => { handovers.add(f); };
function handedOver() {
  newSignIn(); // a "signed out" answer to a request made before this doesn't end what comes now
  for (const f of handovers) { try { f(); } catch { /* tell the rest */ } }
}

export const useSession = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
export const session = () => state;

const SERVER = "cf.server";
/** The server the app uses, as stored: the background jobs run only for that one. */
export const savedServer = async () => (await SecureStore.getItemAsync(SERVER)) ?? "";
const keyName = (userId: string) => `cf.mk.${userId}`; // only letters, digits, ".", "-", "_" are allowed
const bioName = (userId: string) => `cf.bio.${userId}`;
const bioNoName = (userId: string) => `cf.bioNo.${userId}`; // "Not now" to fingerprint unlock: not offered again
const guessName = (userId: string) => `cf.pwWrong.${userId}`; // wrong passwords checked on this phone (guesses.ts)
/** Whose keys are on the phone: a session that ends before /api/me answered (the app's start, a background run) still
 *  knows which fingerprint key to delete. */
const LAST_USER = "cf.user";
const lastUser = async () => (await SecureStore.getItemAsync(LAST_USER).catch(() => null)) ?? "";
/** The fingerprint key goes (the session is over); with `all`, also the "Not now" and whose keys these were. */
async function dropKeys(userId: string, all: boolean) {
  if (!userId) return;
  // with all: also the map's yes (mapConsent.ts), whose name holds the account's id
  for (const k of [keyName(userId), bioName(userId), ...(all ? [bioNoName(userId), `map_on_${userId}`, guessName(userId)] : [])]) await SecureStore.deleteItemAsync(k).catch(() => {});
  if (all && (await lastUser()) === userId) await SecureStore.deleteItemAsync(LAST_USER).catch(() => {});
}
const prompt = () => t("Unlock Cipherfilm");
/** A sign-out from elsewhere learned where not every part of the app had registered what it deletes (a background run,
 *  which loads only the backup): the next start, with the whole app loaded, deletes the rest. */
const TEARDOWN = "cf.teardown";
let started = false; // start() ran: the whole app is loaded, every onWipe and onSignOut registered

/** Same bounds as the server and the web client: a server can't talk the app into weak or absurd Argon2 settings. */
export function assertSaneKdf(k: KdfParams) {
  const ok = k.alg === "argon2id13" && k.v === 1 && Number.isInteger(k.ops) && Number.isInteger(k.mem)
    && k.ops >= 2 && k.ops <= 10 && k.mem >= 32 * 1024 * 1024 && k.mem <= 1024 * 1024 * 1024
    && typeof k.salt === "string" && /^[A-Za-z0-9_-]{22}$/.test(k.salt); // 16 bytes, base64url
  if (!ok) {
    throw new Error(t("The server sent unexpected password settings. Sign-in stopped for your safety."));
  }
}

/** A master key is only accepted if it opens something the server keeps sealed under it. */
async function checkKey(me: Me, key: Uint8Array): Promise<boolean> {
  const s = await getSodium();
  try {
    const priv = open(s, unb64(s, me.wrapped_privkey), key, LABEL.privkey, normEmail(me.user.email));
    s.memzero(priv);
    return true;
  } catch {
    return false;
  }
}

// An unlock (or a sign-in) takes a while (Argon2, the fingerprint prompt, the server): a lock that falls due meanwhile
// (the screen turned off, the timer in the background) finds nothing to lock yet. It is remembered and done as soon as
// the key is there, so the library never ends up open after the screen went off.
let unlocks = 0;
let lockPending = false;
/** A lock fell due while the library was not open: if an unlock is running, it locks again right when it opens. */
export function lockAfterUnlock() { if (unlocks > 0) lockPending = true; }
/** Android's own prompts during an unlock (the fingerprint, the passkey dialog) are no leave that locks: autolock.ts
 *  hands in its away() here when it loads (no import of it here: it imports this module). */
type Away = <T>(show: () => Promise<T>) => Promise<T>;
let ownPrompt: Away = (show) => show();
export function setOwnPrompt(f: Away) { ownPrompt = f; }

async function unlocking<T>(f: () => Promise<T>): Promise<T> {
  unlocks++;
  try {
    return await f();
  } finally {
    if (--unlocks === 0) lockPending = false;
  }
}

/**
 * A password checked on this phone only (unlocking, passwordProof, deleting the account): waits as guesses.ts says
 * after too many wrong ones, counted in the keystore before the check, so neither a restart of the app nor stopping it
 * during the check gives more tries. A right password clears the count.
 */
async function checkedHere<T>(userId: string, check: () => Promise<T>): Promise<T> {
  const name = guessName(userId);
  const now = Date.now(), mono = sinceStart();
  // the clock set back, or the phone restarted since: the wait counts from now (guesses.ts)
  const g = anchored(readGuesses(await SecureStore.getItemAsync(name).catch(() => null)), now, mono);
  const wait = waitMs(g, now, mono);
  if (wait > 0) {
    await SecureStore.setItemAsync(name, JSON.stringify(g)).catch(() => {});
    const s = Math.ceil(wait / 1000);
    throw new Error(s < 60 ? tn(s, "Too many wrong passwords. Try again in {n} second.", "Too many wrong passwords. Try again in {n} seconds.")
      : tn(Math.ceil(s / 60), "Too many wrong passwords. Try again in {n} minute.", "Too many wrong passwords. Try again in {n} minutes."));
  }
  // counted before the check; if the keystore can't take it, nothing is checked
  await SecureStore.setItemAsync(name, JSON.stringify(counted(g, now, mono)));
  const out = await check();
  clearGuesses(userId);
  return out;
}
/** The phone's time since it started (ms), which setting the clock doesn't move; null if it can't be read. */
function sinceStart(): number | null {
  try { const v = N.elapsedRealtime(); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
}
const clearGuesses = (userId: string) => { SecureStore.deleteItemAsync(guessName(userId)).catch(() => {}); };

function adopt(me: Me, masterKey: Uint8Array | null) {
  if (state.me && state.me.user.id !== me.user.id) { wipe("ended"); handedOver(); }
  SecureStore.setItemAsync(LAST_USER, me.user.id).catch(() => {});
  setCsrf(me.csrf);
  set({ me, masterKey, phase: masterKey ? "unlocked" : "locked", notice: undefined, byHand: false });
  if (masterKey) clearGuesses(me.user.id); // the right password, the fingerprint or a sign-in: the count starts over
  if (masterKey && lockPending) { lockPending = false; lock(); }
}

whenSessionEnds(() => {
  if (state.phase === "unlocked" || state.phase === "locked") {
    // the next sign-in needs the password anyway: the key behind the fingerprint doesn't stay for a session that's over
    const id = state.me?.user.id ?? "";
    dropKeys(id, false).catch(() => {});
    wipe("ended");
    handedOver();
    if (state.masterKey) state.masterKey.fill(0);
    set({ phase: "signedOut", me: null, masterKey: null, notice: t("Your session ended. Sign in again.") });
  }
});

/** Signed out from another device (web, Account › Devices), or the password changed or an admin turned the account
 *  off: as at sign-out, minus telling the server. Also when it comes before /api/me answered (the app's start) or to a
 *  background run (no account loaded, the app's server not set yet): whose keys these are is stored for that. */
/** What the sign-in screen says after another device signed this phone out, by the reason the server gave. */
export function revokedText(why: RevokeReason): string {
  if (why === "password_recovery_key") return t("Your password was changed on another device, and a new recovery key replaced the old one. This phone was signed out and its copy of your library was deleted. If that wasn't you, tell your administrator right away.");
  if (why === "password") return t("Your password was changed on another device. This phone was signed out and its copy of your library was deleted. If that wasn't you, tell your administrator right away.");
  if (why === "recovered") return t("Your account was recovered with its recovery key on another device: it has a new password and a new recovery key. This phone was signed out and its copy of your library was deleted.");
  return t("This phone was signed out from another device. Its copy of your library was deleted.");
}

async function revoked(from: string, why: RevokeReason = "") {
  const bare = (o: string) => o.replace(/\/+$/, "");
  const origin = bare(from);
  const saved = bare(await savedServer().catch(() => ""));
  if (!origin || (origin !== bare(server()) && origin !== saved)) return; // only this phone's own server
  const me = state.me;
  handedOver(); // a backup still running stops before its next request
  const whole = started;
  if (!whole) await SecureStore.setItemAsync(TEARDOWN, "1").catch(() => {});
  await dropKeys(me?.user.id ?? (await lastUser()), true);
  wipe("ended");
  await forgetAccount();
  if (state.masterKey) state.masterKey.fill(0);
  setCsrf("");
  set({ phase: "signedOut", me: null, masterKey: null, biometric: false, notice: revokedText(why) });
}
// one after the other: a second answer waits for the first wipe (and then finds nothing left to delete)
let revoking: Promise<void> = Promise.resolve();
whenRevoked((origin, why) => { revoking = revoking.then(() => revoked(origin, why)).catch(() => {}); });

/** Fetches the account again (an admin may have allowed explicit search, another device may index now). */
export async function refreshMe(): Promise<Me | null> {
  if (!state.me) return null;
  const me = await api<Me>("GET", "/api/me");
  if (state.me?.user.id !== me.user.id) return state.me;
  setCsrf(me.csrf);
  set({ me });
  return me;
}

export async function start() {
  started = true;
  // signed out from elsewhere in a background run: what that run hadn't loaded is deleted now (no one can have signed
  // in since: that needs the app on screen, which starts here)
  if (await SecureStore.getItemAsync(TEARDOWN).catch(() => null)) {
    wipe("ended");
    await forgetAccount();
    await SecureStore.deleteItemAsync(TEARDOWN).catch(() => {});
  }
  const server = (await SecureStore.getItemAsync(SERVER)) ?? "";
  if (!server) return set({ phase: "noServer" });
  setServer(server);
  set({ server });
  try {
    const me = await api<Me>("GET", "/api/me");
    adopt(me, null);
    set({ biometric: (await SecureStore.getItemAsync(bioName(me.user.id))) === "1" });
  } catch (e) {
    // the session ended while the app was closed: the fingerprint key of whoever was signed in goes with it
    if (e instanceof ApiError && e.status === 401) await dropKeys(await lastUser(), false);
    if (state.phase === "signedOut") return; // signed out from elsewhere: its message stays
    // offline with a session we can't check: still offer sign-in; the error shows when they try
    set({ phase: "signedOut", notice: e instanceof ApiError && e.status === 0 ? e.message : undefined });
  }
}

/** Checks that the address answers like a Cipherfilm before remembering it. */
export async function chooseServer(input: string) {
  let origin = input.trim();
  if (!/^https?:\/\//i.test(origin)) origin = "https://" + origin;
  let url: URL;
  try { url = new URL(origin); } catch { throw new Error(t("That isn't a web address.")); }
  if (url.protocol !== "https:") throw new Error(t("Cipherfilm needs an https address."));
  try {
    await api("GET", "/api/setup/status", undefined, remote(url.origin)); // the app's server stays until this one answers
  } catch (e) {
    throw e instanceof ApiError && e.status === 0 ? e : new Error(t("That address isn't a Cipherfilm server."));
  }
  // another server: what the phone keeps for the account on the old one (backup, background search) ends too
  if (url.origin !== (await savedServer())) { await forgetAccount(); ownSignOut(); }
  handedOver();
  setServer(url.origin);
  await SecureStore.setItemAsync(SERVER, url.origin);
  wipe("ended");
  setCsrf("");
  set({ server: url.origin, phase: "signedOut", me: null, masterKey: null, notice: undefined });
}

export async function forgetServer() {
  wipe("ended");
  await forgetAccount();
  ownSignOut();
  handedOver();
  setServer("");
  setCsrf("");
  await SecureStore.deleteItemAsync(SERVER);
  set({ phase: "noServer", server: "", me: null, masterKey: null });
}

/** The second step of a sign-in to an account with two-step sign-in: the password was right, the server now wants a
 *  code (from the authenticator app, or a recovery code). It holds the key derived from the password until the code
 *  is accepted or the person starts over; nothing of the account (session, keys) is on the phone before that. */
export interface CodeStep {
  /** Which second steps the account has: an authenticator app, a passkey for this server (an older server: the app). */
  totp: boolean;
  passkey: boolean;
  /** Sends the code; signs in when it is right. Throws CodeExpired when the password is needed again. */
  finish(code: string): Promise<void>;
  /** The same with a passkey: Android asks for it, the server checks its answer to this sign-in's challenge. */
  usePasskey(): Promise<void>;
  /** Starting over: the key derived from the password is overwritten. */
  cancel(): void;
}

/** The sign-in waiting for a code ended (too old, too many wrong codes, the password changed): sign in again. */
export class CodeExpired extends Error {}

/** The sign-in's answer opens the master key; a raise of the password settings the server left open for this session
 *  (kdf_upgrade) is finished right after. The keys derived from the password are zeroed either way. */
async function signedIn(s: Awaited<ReturnType<typeof getSodium>>, e: string, kek: Uint8Array, me: Me & { kdf_upgrade?: boolean }, raise: Raise | null = null) {
  handedOver(); // the cookie is this account's now
  try {
    const key = unlockMasterKey(s, e, kek, me.wrapped_master_pw);
    if (raise && me.kdf_upgrade === true) me = await raised(s, e, me, key, raise);
    adopt(me, key);
  } finally {
    s.memzero(kek);
    if (raise) s.memzero(raise.kek);
  }
  set({ biometric: (await SecureStore.getItemAsync(bioName(me.user.id))) === "1" });
}

/** Finishes a raise of the password settings (server/kdfupgrade.go): the master key wrapped under the stronger ones,
 *  with the new proof the sign-in sent. Never fails the sign-in: if it doesn't go through, the next sign-in tries
 *  again; if only its answer was lost, the settings are fetched again so later proofs use the ones the server has. */
async function raised(s: Awaited<ReturnType<typeof getSodium>>, e: string, me: Me, key: Uint8Array, raise: Raise): Promise<Me> {
  setCsrf(me.csrf); // the request is the new session's
  try {
    const r = await api<{ kdf: KdfParams; wrapped_master_pw: string }>("POST", "/api/auth/kdf-upgrade",
      { new_auth: raise.body.new_auth, new_wrapped_master_pw: wrapForRaise(s, e, key, raise.kek) });
    return { ...me, kdf: r.kdf, wrapped_master_pw: r.wrapped_master_pw };
  } catch {
    const fresh = await api<Me>("GET", "/api/me").catch(() => null);
    return fresh && fresh.user?.id === me.user.id ? { ...me, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw } : me;
  }
}

function codeStep(s: Awaited<ReturnType<typeof getSodium>>, e: string, kek: Uint8Array, pending: string, has: { totp: boolean; passkey: boolean }, raise: Raise | null = null): CodeStep {
  let open = true;
  const cancel = () => { if (open) { open = false; s.memzero(kek); if (raise) s.memzero(raise.kek); } };
  const expired = () => new CodeExpired(t("This sign-in expired. Enter your password again."));
  const send = (second: { code: string } | { passkey: Record<string, unknown> }, wrong: string) => unlocking(async () => {
    let me: Me;
    try {
      me = await api<Me>("POST", "/api/auth/login/2fa", { pending, ...second });
    } catch (err) {
      const why = codeProblem(err);
      if (why === "expired") { cancel(); throw expired(); }
      if (why === "wrong") throw new Error(wrong);
      // a single sign-on that ended meanwhile (or whose link can't be made): its token is used up, start over
      const p = ssoProblem(err);
      if (p instanceof SsoEnded) { cancel(); throw new CodeExpired(p.message); }
      throw err;
    }
    open = false;
    await signedIn(s, e, kek, me, raise);
  });
  return {
    ...has,
    cancel,
    async finish(code: string) {
      if (!open) throw expired();
      await send({ code }, t("That code isn't right. Try again."));
    },
    async usePasskey() {
      if (!open) throw expired();
      let options: Record<string, unknown>;
      try {
        ({ options } = await api<{ options: Record<string, unknown> }>("POST", "/api/auth/login/2fa/passkey", { pending }));
      } catch (err) {
        if (codeProblem(err) === "expired") { cancel(); throw expired(); }
        throw err;
      }
      const passkey = await ownPrompt(() => getPasskey(options));
      if (!open) throw expired();
      await send({ passkey }, t("That passkey wasn't accepted. Try again, or use a code."));
    },
  };
}

/** The sign-in request, with the raise when there is one. A server of 2.15.0 or before refuses fields it doesn't know
 *  (400, before it counts the attempt): then the same sign-in once more without them, and the settings stay. */
async function postLogin(email: string, auth: string, raise: Raise | null, sso?: string): Promise<Me> {
  const withSso = sso ? { sso } : {};
  try {
    return await api<Me>("POST", "/api/auth/login", { email, auth, ...withSso, ...raise?.body });
  } catch (err) {
    if (!raise || !(err instanceof ApiError) || err.status !== 400) throw err;
    return api<Me>("POST", "/api/auth/login", { email, auth, ...withSso });
  }
}

/** Signs in; returns a code step when the account has two-step sign-in (null when already signed in). An account whose
 *  password settings are below the default sends the proof made with stronger ones too, so the sign-in raises them. */
/** sso: the token of a single sign-on round trip (sso.ts claim): the same sign-in, with it. A wrong password leaves
 *  the token usable for another try; one that ended throws SsoEnded. */
export const login = (email: string, password: string, sso?: string): Promise<CodeStep | null> => unlocking(() => loginNow(email, password, sso));
async function loginNow(email: string, password: string, sso?: string): Promise<CodeStep | null> {
  const s = await getSodium();
  const e = normEmail(email);
  setServer(state.server); // the server shown on the sign-in screen, always
  const kdf = await api<KdfParams>("GET", `/api/auth/params?email=${encodeURIComponent(e)}`);
  assertSaneKdf(kdf);
  const { auth, kek, raise } = await loginProofs(s, password, kdf);
  let me: Me;
  try {
    me = await postLogin(e, auth, raise, sso);
  } catch (err) {
    const pending = pendingToken(err);
    if (!pending) { s.memzero(kek); if (raise) s.memzero(raise.kek); throw sso ? ssoProblem(err) : err; }
    return codeStep(s, e, kek, pending, methods(err), raise);
  }
  await signedIn(s, e, kek, me, raise);
  return null;
}

const sameKdf = (a: KdfParams, b: KdfParams) => a?.salt === b?.salt && a?.ops === b?.ops && a?.mem === b?.mem;

/** The proof of the signed-in account's password, checked here first (a typo shows at once). The password settings
 *  are fetched again then: another device's sign-in may have raised them since this phone got them
 *  (server/kdfupgrade.go), and the proof is made again with the new ones. */
async function proofFor(s: Awaited<ReturnType<typeof getSodium>>, me: Me, password: string): Promise<string> {
  assertSaneKdf(me.kdf);
  const auth = await checkedHere(me.user.id, async () => {
    const { auth, kek } = await loginProof(s, password, me.kdf);
    try {
      s.memzero(unlockMasterKey(s, me.user.email, kek, me.wrapped_master_pw));
    } catch {
      throw new Error(t("That password isn't right."));
    } finally {
      s.memzero(kek);
    }
    return auth;
  });
  const fresh = await api<Me>("GET", "/api/me").catch(() => null);
  if (!fresh || fresh.user?.id !== me.user.id || !fresh.kdf || sameKdf(fresh.kdf, me.kdf) || state.me?.user.id !== me.user.id) return auth;
  assertSaneKdf(fresh.kdf);
  set({ me: { ...state.me!, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw } });
  const again = await loginProof(s, password, fresh.kdf);
  s.memzero(again.kek);
  return again.auth;
}

/** The sign-in proof for the signed-in account, after checking the password here first (a typo shows at once):
 *  what changing two-step sign-in sends to the server. */
export async function passwordProof(password: string): Promise<string> {
  const me = state.me;
  if (!me) throw new Error(t("Sign in first."));
  return proofFor(await getSodium(), me, password);
}

/** After a reload the session cookie is still valid; only the password (or a fingerprint) is needed for the keys. */
export const unlockWithPassword = (password: string) => unlocking(() => unlockWithPasswordNow(password));
async function unlockWithPasswordNow(password: string) {
  const s = await getSodium();
  const me = state.me!;
  assertSaneKdf(me.kdf);
  const key = await checkedHere(me.user.id, async () => {
    const { kek } = await loginProof(s, password, me.kdf);
    try {
      return unlockMasterKey(s, me.user.email, kek, me.wrapped_master_pw);
    } catch {
      throw new Error(t("That password isn't right."));
    } finally {
      s.memzero(kek);
    }
  });
  adopt(me, key);
}

export const biometricPossible = () => SecureStore.canUseBiometricAuthentication();

/** After a password: offer fingerprint unlock, unless it is on, not possible, or the person said "Not now" before. */
export async function offerBiometric() {
  const { me, biometric } = state;
  if (!me || biometric || !biometricPossible()) return false;
  return (await SecureStore.getItemAsync(bioNoName(me.user.id))) !== "1";
}
export async function declineBiometric() {
  if (state.me) await SecureStore.setItemAsync(bioNoName(state.me.user.id), "1");
}

/** Stores the master key in the hardware keystore, readable only after a fingerprint or face check. */
export async function enableBiometric() {
  const s = await getSodium();
  const { me, masterKey } = state;
  if (!me || !masterKey) throw new Error(t("Unlock your library first."));
  await SecureStore.setItemAsync(keyName(me.user.id), b64(s, masterKey), { requireAuthentication: true, authenticationPrompt: prompt() });
  await SecureStore.setItemAsync(bioName(me.user.id), "1");
  set({ biometric: true });
}

export async function disableBiometric() {
  const me = state.me;
  if (!me) return;
  await SecureStore.deleteItemAsync(keyName(me.user.id));
  await SecureStore.deleteItemAsync(bioName(me.user.id));
  set({ biometric: false });
}

/** Returns false when the person cancelled; throws when the stored key no longer works (new fingerprint added). */
export const unlockWithBiometric = (): Promise<boolean> => unlocking(unlockWithBiometricNow);
async function unlockWithBiometricNow(): Promise<boolean> {
  const s = await getSodium();
  const me = state.me!;
  let stored: string | null;
  try {
    stored = await ownPrompt(() => SecureStore.getItemAsync(keyName(me.user.id), { requireAuthentication: true, authenticationPrompt: prompt() }));
  } catch (e) {
    if (/cancel/i.test(String((e as Error).message))) return false;
    await disableBiometric(); // the system invalidated the key, e.g. after a new fingerprint was added
    throw new Error(t("The phone reset fingerprint unlock. Unlock with your password, then turn it on again."));
  }
  if (!stored) { await disableBiometric(); throw new Error(t("Unlock with your password.")); }
  const key = unb64(s, stored);
  if (!(await checkKey(me, key))) {
    s.memzero(key);
    await disableBiometric();
    throw new Error(t("The saved key no longer fits this account. Unlock with your password."));
  }
  adopt(me, key);
  return true;
}

/** Locks the library: the key leaves memory; the session stays. byHand: "Lock now" or shaking, see State. */
export function lock(byHand = false) {
  wipe("locked");
  if (state.masterKey) state.masterKey.fill(0);
  if (state.me) set({ masterKey: null, phase: "locked", byHand });
}

export async function signOut() {
  const me = state.me;
  try { await api("POST", "/api/auth/logout"); } catch { /* signed out locally either way */ }
  if (me) await dropKeys(me.user.id, true);
  wipe("ended");
  await forgetAccount();
  ownSignOut();
  if (state.masterKey) state.masterKey.fill(0);
  setCsrf("");
  set({ phase: "signedOut", me: null, masterKey: null, biometric: false, notice: undefined });
}

/** Deletes the account and everything in it from the server, permanently (Account › Delete account), after checking the
 *  password here first. Then the phone forgets everything, as at sign-out. The server refuses for its only admin.
 *  While two-step sign-in is on, `second` gives the second step, asked for only once the password is right. */
export async function deleteAccount(password: string, second?: () => Promise<Step>) {
  const me = state.me;
  if (!me) throw new Error(t("Sign in first."));
  const auth = await proofFor(await getSodium(), me, password);
  await api("DELETE", "/api/me", withStep({ current_auth: auth }, second ? await second() : null));
  await dropKeys(me.user.id, true);
  wipe("ended");
  await forgetAccount();
  ownSignOut();
  handedOver();
  if (state.masterKey) state.masterKey.fill(0);
  setCsrf("");
  set({ phase: "signedOut", me: null, masterKey: null, biometric: false, notice: t("Your account and everything in it were deleted from the server.") });
}

/** A password change waiting for its new recovery key to be saved (passwordChange.ts): `words` to show, `commit` to
 *  store the password and the key together. */
export interface PasswordChange { words: string[]; email: string; commit: (second?: Step | null) => Promise<void> }

/** Account › Change password: checks the current password here first (a typo shows at once), then makes the new
 *  password's wrap and a new recovery key. Nothing is sent until commit(); the other devices are signed out then and
 *  this phone stays signed in and unlocked (the master key, and with it what fingerprint unlock keeps, stays the same). */
export async function changePassword(current: string, next: string): Promise<PasswordChange> {
  const s = await getSodium();
  const { me, masterKey } = state;
  if (!me || !masterKey) throw new Error(t("Unlock your library first."));
  const auth = await proofFor(s, me, current);
  const ch = await rewrapForPassword(s, me.user.email, masterKey, next);
  const kit = await newRecoveryKit(s, me.user.email, masterKey);
  const settled = (kdf: KdfParams, wrapped: string) => { if (state.me?.user.id === me.user.id) set({ me: { ...state.me, kdf, wrapped_master_pw: wrapped } }); };
  const commit = passwordCommit({
    post: (body) => api("POST", "/api/auth/password", body),
    current: async () => {
      const f = await api<Me>("GET", "/api/me");
      return f.user?.id === me.user.id && f.kdf ? { kdf: f.kdf, wrapped_master_pw: f.wrapped_master_pw } : null;
    },
    settled,
  }, { current_auth: auth, ...ch, new_wrapped_master_recovery: kit.wrapped_master_recovery, new_recovery_verifier: kit.recovery_verifier });
  return { words: kit.words, email: me.user.email, commit };
}

/** Removes the account's link to single sign-on (Account), after checking the password here first; while two-step
 *  sign-in is on, `second` gives the second step. Refused when single sign-on is required on the server. */
export async function unlinkSso(password: string, second?: () => Promise<Step>) {
  const me = state.me;
  if (!me) throw new Error(t("Sign in first."));
  const auth = await proofFor(await getSodium(), me, password);
  await api("POST", "/api/me/sso/unlink", withStep({ current_auth: auth }, second ? await second() : null)).catch((e) => { throw unlinkProblem(e); });
}

// ---- sign-in passkeys (server/signinpasskeys.go, docs/CRYPTO.md §5) ----

type PasskeyCopy = { wrapped_master_prf: string; cred_id: string; prf_salt_v?: number };

function passkeyProblem(e: unknown): Error {
  const code = e instanceof ApiError ? (e.body as { code?: string } | null)?.code : undefined;
  if (code === "passkey_no_unlock") return new Error(t("This passkey is for two-step sign-in only. Sign in with your password, or add a passkey under Account, Sign in with passkey."));
  if (code === "passkey_refused") return new Error(t("This passkey couldn't be added. Try again, or use another one."));
  if (code === "wrong_passkey") return new Error(t("That passkey wasn't accepted. Try again, or sign in with your password."));
  if (code === "passkey_expired") return new Error(t("That took too long. Try again."));
  return e instanceof Error ? e : new Error(String(e));
}

/** Signs in and unlocks with a passkey alone: no e-mail, no password (one of the account's sign-in passkeys). */
export const loginWithPasskey = (): Promise<void> => unlocking(loginWithPasskeyNow);
async function loginWithPasskeyNow(): Promise<void> {
  const s = await getSodium();
  setServer(state.server);
  const { options, token } = await api<{ options: Record<string, unknown>; token: string }>("POST", "/api/auth/passkey/begin", {}).catch((e) => { throw passkeyProblem(e); });
  const { answer, secret } = await ownPrompt(() => passkeyWithSecret(options));
  if (!secret) throw new Error(noSecret());
  try {
    const me = await api<Me & PasskeyCopy>("POST", "/api/auth/passkey", { token, credential: answer }).catch((e) => { throw passkeyProblem(e); });
    const { wrapped_master_prf, cred_id, prf_salt_v: _, ...rest } = me;
    let key: Uint8Array | null = null;
    try { key = openWithPasskey(s, rest.user.email, cred_id, secret, wrapped_master_prf); } catch { key = null; }
    if (!key || !(await checkKey(rest, key))) {
      if (key) s.memzero(key);
      // a session this phone can't use: end it
      setCsrf(rest.csrf);
      await api("POST", "/api/auth/logout", {}).catch(() => {});
      setCsrf("");
      throw new Error(t("This passkey's copy of your key couldn't be opened. Sign in with your password."));
    }
    handedOver(); // the cookie is this account's now
    adopt(rest, key);
    set({ biometric: (await SecureStore.getItemAsync(bioName(rest.user.id))) === "1" });
  } finally {
    s.memzero(secret);
  }
}

// ---- connecting with the web's QR code (pair.ts, server/pair.go) ----

/** The pairing's requests go to the server the QR code names; the app's own server stays until it went through. */
export function pairIO(origin: string): PairIO {
  const to = remote(origin);
  return {
    call: (method, path, body) => api(method, path, body, to), name: deviceName(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    // another server (or none before): what the phone kept for that one goes, as when the address is changed, before
    // the claim sets this session's cookie (signing out clears the phone's cookies, the new one too if done after)
    // another account on the same server (its session ended, its data stayed): its keys and what the phone kept go
    beforeClaim: async (userId) => {
      const last = await lastUser();
      if (origin !== (await savedServer())) { await forgetAccount(); ownSignOut(); }
      else if (last && last !== userId) { await dropKeys(last, true); wipe("ended"); await forgetAccount(); }
    },
  };
}

/** Whether a pairing onto this server and account replaces what the phone kept for another one: another server than
 *  the saved one, or another account than the last one signed in here (its session ended, its data stayed). The
 *  question before signing in says so; signInPaired then deletes it. */
export async function pairReplaces(origin: string, userId: string): Promise<boolean> {
  const saved = await savedServer().catch(() => "");
  if (saved && origin !== saved) return true;
  const last = await lastUser();
  return !!last && last !== userId;
}

/** Takes the session a pairing started, with the master key the web sealed to this phone: as after a sign-in with the
 *  password, on the QR code's server. Another server than before, or another account than the last one here: what the
 *  phone kept for that one went before the claim (pairIO), so nothing of the two mixes. The key is accepted only if it
 *  opens the account's private key; otherwise the session ends. */
export const signInPaired = (origin: string, me: Me, key: Uint8Array): Promise<void> => unlocking(async () => {
  const s = await getSodium();
  if (!(await checkKey(me, key))) {
    s.memzero(key);
    await api("POST", "/api/auth/logout", {}, { ...remote(origin), csrf: me.csrf }).catch(() => {});
    throw new PairFailed("account");
  }
  handedOver(); // the cookie is this account's now
  wipe("ended");
  setServer(origin);
  await SecureStore.setItemAsync(SERVER, origin);
  set({ server: origin });
  adopt(me, key);
  set({ biometric: (await SecureStore.getItemAsync(bioName(me.user.id))) === "1" });
});

/** Added, but no secret came: the passkey may still be in the password manager, where it can be deleted. */
const madeNoSecret = () => noSecret() + " " + t("Your password manager may have saved the passkey anyway: you can delete it there.");

/** Adds a sign-in passkey: the password (and while two-step sign-in is on, a second step) in `proof`; the passkey is
 *  made on this phone, then answers with the secret for this app's own PRF salt; the master key is wrapped here with
 *  that secret, bound to the e-mail and the passkey's id, and only that copy goes to the server, which stores the
 *  passkey only now. Call it inside away(): the passkey prompts are no leave that locks. */
/** secondStep: the same passkey is stored as a second step of two-step sign-in too; then the recovery codes come back
 *  when it is the account's first second step (else null). */
export async function addSigninPasskey(proof: Proof, name: string, secondStep = false): Promise<string[] | null> {
  const s = await getSodium();
  const me = state.me;
  if (!me || !state.masterKey) throw new Error(t("Sign in first."));
  // a copy: locking during the passkey prompt zeroes the live key in place, and a copy of zeros must never be stored
  const master = new Uint8Array(state.masterKey);
  try {
    const options = await signinBegin(proof);
    const made = await createSigninPasskey(options);
    if (made.prf === false) throw new Error(madeNoSecret());
    const { options: check, cred_id: credId } = await signinCheck(made.answer, name).catch((e) => { throw passkeyProblem(e); });
    const { answer, secret } = await passkeyWithSecret(check);
    if (!secret) throw new Error(madeNoSecret());
    try {
      if (typeof credId !== "string" || !sameCredId(String(answer.rawId ?? ""), credId)) throw new Error(t("Use the passkey you just made."));
      if (state.phase !== "unlocked" || state.me?.user.id !== me.user.id || !(await checkKey(me, master))) throw new Error(t("The app locked while the passkey was asked for. Unlock it and try again."));
      const wrapped = wrapForPasskey(s, me.user.email, credId, master, secret);
      const r = await signinAdd(answer, wrapped, secondStep).catch((e) => { throw passkeyProblem(e); });
      return r.recovery_codes ?? null;
    } finally {
      s.memzero(secret);
    }
  } finally {
    s.memzero(master);
  }
}
