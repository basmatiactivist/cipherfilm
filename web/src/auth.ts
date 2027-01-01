import { api, ApiError, dropRequests, setCsrf } from "./api";
import { getSodium } from "./crypto/sodium";
import {
  createAccount, finishRecovery, type NewAccount, newRecoveryKit, loginProof, loginProofs, normEmail, prfSalt, type Raise, recoveryProof,
  rewrapForPassword, unlockMasterKey, unlockWithPasskey as openWithPasskey, unlockWithRecovery, wrapForPasskey, wrapForRaise,
} from "./crypto/account";
import type { KdfParams } from "./crypto/kdf";
import { dropMasterKey, mem, Me } from "./state";
import { clearCaches } from "./cache";
import { clearPeople } from "./people/people";
import { clearReviews } from "./memories/reviews";
import { clearPlayer } from "./player";
import { clearUploadMemory, forgetDecrypted, forgetVersions } from "./items";
import { forgetAlbums } from "./albums";
import { forgetKeptForGood, keepKey, keptKey, setKeepOn } from "./keep";
import { open, LABEL } from "./crypto/wrap";
import { announce, sameSession } from "./tabs";
import { forgetBrowserAlerts } from "./noticeAlerts";
import { createPasskeyPRF, getPasskey, getPasskeyWithSecret, NO_SECRET, signinAdd, signinCheck } from "./passkeys";
import { httpsMap } from "./places/mapHosts";
import { type SecondStep, stepFields } from "./twofactor";
import { forgetKemSync, syncKemPubkey } from "./kem";
import { forgetSigning, syncSigKey } from "./sigkey";
import { forgetShares, forgetShareDevice } from "./shares";
import { forgetComments, forgetCommentsDevice } from "./comments";
import { forgetPartner } from "./partner";
import { forgetStanding } from "./share/safety";
import { forgetSaved } from "./share/keep";
import { forgetContacts } from "./contacts";
import { claimProblem, signupProblem, SsoEnded, ssoRequired, TOO_MANY } from "./sso";

/** Give the browser a frame to paint a busy state before Argon2 blocks the thread. */
export const paint = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/** A server could hand out weak or absurd KDF settings; refuse anything outside the range the server itself enforces. */
function assertSaneKdf(k: KdfParams) {
  if (!(k.ops >= 2 && k.ops <= 10 && k.mem >= 32 * 1024 * 1024 && k.mem <= 1024 * 1024 * 1024)) {
    throw new Error("The server sent unexpected password settings. Sign-in stopped for your safety.");
  }
}

/** Keeping the key for a reload takes a few milliseconds (IndexedDB, WebCrypto); sign-in and unlock wait for it, so a
 *  reload right after them finds it, but never longer than this (a slow or broken IndexedDB only costs the password
 *  on the next reload). */
const KEEP_WAIT = 1500;
const kept = (userId: string, key: Uint8Array) => Promise.race([keepKey(userId, key), new Promise<void>((r) => setTimeout(r, KEEP_WAIT))]);

/** The master key is open (a sign-in, an unlock, a reload that kept it): kept for a reload, and the account's X-Wing
 *  public key set on the server if it isn't the one computed from it (kem.ts; in the background, never waited for). */
async function unlocked(me: Me, key: Uint8Array): Promise<void> {
  // the signing key's identity statement names the X-Wing key: that one goes first (sigkey.ts)
  void syncKemPubkey(mem.me ?? me, key).then(() => (mem.me ? syncSigKey(mem.me, key) : undefined));
  await kept(me.user.id, key);
}

/** "Stay unlocked when this tab reloads" switched under Account (keep.ts; this browser only). On: the master key open
 *  now is kept at once, so the next reload already finds it. Off: whatever is kept is deleted. */
export async function setStayUnlocked(on: boolean): Promise<void> {
  setKeepOn(on);
  if (on && mem.me && mem.masterKey) await kept(mem.me.user.id, mem.masterKey);
}

async function adopt(me: Me, masterKey: Uint8Array | null): Promise<void> {
  setCsrf(me.csrf);
  mem.me = { ...me, map: httpsMap(me.map) }; // only https styles, from the hosts the map question names
  mem.masterKey = masterKey;
  if (masterKey) await unlocked(me, masterKey); // kept for a reload of this tab (keep.ts)
}

/** A sign-in: the cookie is new, so the other tabs of this browser let go of the session they had (tabs.ts). */
async function signedIn(me: Me, masterKey: Uint8Array): Promise<void> {
  announce({ t: "signed-in", user: me.user.id, session: me.session_id });
  await adopt(me, masterKey);
}

/** The session the server answered for is not the one this tab holds: another account (or sign-in) took the cookie. */
const replaced = () => window.dispatchEvent(new Event("cf-session-replaced"));

/** A kept key is used only if it opens what the server keeps sealed under the account's master key. */
async function opensAccount(me: Me, key: Uint8Array): Promise<boolean> {
  const s = await getSodium();
  try { s.memzero(open(s, s.from_base64(me.wrapped_privkey, s.base64_variants.URLSAFE_NO_PADDING), key, LABEL.privkey, normEmail(me.user.email))); return true; } catch { return false; }
}

export async function loadSession(): Promise<Me | null> {
  try {
    const me = await api<Me>("GET", "/api/me");
    if (mem.me && !sameSession(mem.me, me.user.id, me.session_id)) { replaced(); return null; }
    // keep keys already in memory (e.g. after a back-button route), but only for the same account; after a reload
    // the key this tab kept (keep.ts), if it is this account's
    let key = mem.me && mem.me.user.id === me.user.id ? mem.masterKey : null;
    if (!key) { const k = await keptKey(me.user.id); if (k && (await opensAccount(me, k))) key = k; }
    await adopt(me, key);
    return me;
  } catch (e) {
    // the session ended while the page was closed (expired, or ended elsewhere): what this browser kept for it goes,
    // as at sign-out, instead of waiting for a sign-in that may never come
    if (e instanceof ApiError && e.status === 401) forgetLocal();
    return null;
  }
}

export async function needsSetup(): Promise<boolean> {
  const r = await api<{ needs_setup: boolean }>("GET", "/api/setup/status");
  return r.needs_setup;
}

/** A new recovery key to show. A replaced key (rotation, recovery) is stored only in commit(), after the person has
 *  saved the words: if commit's response is lost, nobody is left with a key that works but was never seen. A new
 *  account's key is stored with the account itself (storedKey: commit does nothing); closing the tab before saving it
 *  leaves a key never seen, which a new one under Account replaces. */
export interface PendingKey { words: string[]; email: string; commit: (second?: SecondStep) => Promise<void>; step?: StepNeeds }

/** What the second step of a change made without a session (a recovery) can be: told by the server, not read from the
 *  account (there is none signed in). challenge: a passkey's request options for this change, each answered once. */
export interface StepNeeds { on: boolean; totp: boolean; passkey: boolean; challenge: () => Promise<Record<string, any>> }

/** Runs send; if it fails, the request may still have gone through with only the response lost. verify checks that
 *  (by signing in with the new password), so a retry never fails on "already done" and a stored key is never lost. */
async function sendChecked(send: () => Promise<void>, verify?: (e: unknown) => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (e) {
    if (verify && (await verify(e).then(() => true, () => false))) return;
    throw e;
  }
}

function pendingKey(words: string[], email: string, send: (second?: SecondStep) => Promise<void>, verify?: (e: unknown) => Promise<void>): PendingKey {
  return { words, email, commit: (second) => sendChecked(() => send(second), verify) };
}

/** A key already stored: only the words are left to show. */
const storedKey = (words: string[], email: string): PendingKey => ({ words, email, commit: async () => {} });

/** The keys of the last account this tab tried to create. A retry of the same form sends the same keys again, so if
 *  an earlier attempt went through unseen, the words shown are the ones the server has. */
let lastAccount: { form: string; acc: NewAccount } | null = null;

async function accountFor(form: string, email: string, password: string): Promise<NewAccount> {
  const s = await getSodium();
  const id = s.to_hex(s.crypto_generichash(32, `${form}\0${normEmail(email)}\0${password}`, null));
  if (lastAccount?.form !== id) lastAccount = { form: id, acc: await createAccount(s, email, password) };
  return lastAccount.acc;
}

/** Creates the account with send; if the response is lost, signing in shows whether it exists. It must also hold this
 *  attempt's master key: otherwise another attempt made it, with a recovery key this one never saw. */
async function createChecked(acc: NewAccount, email: string, password: string, send: () => Promise<void>, refused?: (e: unknown) => boolean): Promise<PendingKey> {
  try {
    await send();
  } catch (e) {
    if (refused?.(e)) throw e; // the server answered no: nothing was stored, nothing to check
    let step: CodeStep | null;
    try {
      step = await login(email, password);
    } catch (le) {
      // an account that signs in through single sign-on only: the password was right, so it exists, but this tab
      // can't tell whether it holds this attempt's keys
      const req = ssoRequired(le);
      if (req) throw new Error(`Your account may have been made, but the answer was lost. Sign in with ${req.name}, then make a new recovery key under Account.`);
      throw e;
    }
    // a new account has no two-step sign-in: one that asks for a code was there before
    if (step) {
      step.cancel();
      throw new Error("This account already exists. Sign in with your password, then make a new recovery key under Account.");
    }
    const s = await getSodium();
    if (!mem.masterKey || s.memcmp(mem.masterKey, acc.masterKey) !== true) {
      await logout();
      throw new Error("This account already exists. Sign in with your password, then make a new recovery key under Account.");
    }
  }
  lastAccount = null;
  return storedKey(acc.recoveryWords, normEmail(email));
}

export async function setup(token: string, email: string, password: string): Promise<PendingKey> {
  const acc = await accountFor(`setup\0${token.trim()}`, email, password);
  // stored first, so a wrong token shows in the form; a lost response still ends with the words on screen
  return createChecked(acc, email, password, async () => {
    const me = await api<Me>("POST", "/api/setup", { setup_token: token.trim(), email: normEmail(email), ...acc.bundle });
    await signedIn(me, acc.masterKey);
  });
}

/** Creates the account a single sign-on round trip allows (kind signup): keys made here exactly as for an invite,
 *  sent with the round trip's token instead of an invite's. */
export async function ssoSignup(token: string, email: string, password: string): Promise<PendingKey> {
  const acc = await accountFor(`sso\0${normEmail(email)}`, email, password);
  return createChecked(acc, email, password, async () => {
    let me: Me;
    try {
      me = await api<Me>("POST", "/api/auth/sso/signup", { token, ...acc.bundle });
    } catch (e) {
      throw signupProblem(e);
    }
    await signedIn(me, acc.masterKey);
  }, (e) => e instanceof SsoEnded || (e instanceof Error && e.message === TOO_MANY) || (e instanceof ApiError && e.status >= 400 && e.status < 500));
}

export async function inviteEmail(token: string): Promise<string> {
  return (await api<{ email: string }>("GET", `/api/invites/${encodeURIComponent(token)}`)).email;
}

export async function acceptInvite(token: string, email: string, password: string): Promise<PendingKey> {
  const acc = await accountFor(`invite\0${token}`, email, password);
  return createChecked(acc, email, password, async () => {
    const me = await api<Me>("POST", `/api/invites/${encodeURIComponent(token)}/accept`, acc.bundle);
    await signedIn(me, acc.masterKey);
  });
}

/** The second step of a sign-in to an account with two-step sign-in: the password was right, and the server wants a
 *  code from the authenticator app (or a recovery code) before it hands out a session or any of the account's keys.
 *  It holds the key derived from the password until the code is accepted or the person starts over. */
export interface CodeStep {
  /** Which second steps the account has (the server says so after the right password): an authenticator app, and a
   *  passkey for this address. Older servers say neither: then a code is asked for. */
  totp: boolean;
  passkey: boolean;
  /** Sends the code and signs in when it is right. A wrong code throws and the step stays; CodeExpired means the
   *  password is needed again (too old, too many wrong codes, the password changed). */
  finish(code: string): Promise<void>;
  /** The same with a passkey: the browser asks for it, the server checks its answer to this sign-in's challenge. */
  usePasskey(): Promise<void>;
  /** Fetches the challenge ahead of the tap (some browsers allow the passkey dialog only right after a tap). */
  preparePasskey(): void;
  /** Starting over: the key derived from the password is overwritten. */
  cancel(): void;
}

export class CodeExpired extends Error {}

/** The pending token of a password step that needs a code, or "" (any other failure). */
export function pendingToken(e: unknown): string {
  return e instanceof ApiError && e.status === 401 && e.code === "two_factor_required" && typeof e.body?.pending === "string" ? e.body.pending : "";
}

/** What went wrong with a code or passkey: "wrong" (try again), "expired" (back to the password) or "other". */
export function codeProblem(e: unknown): "wrong" | "expired" | "other" {
  if (!(e instanceof ApiError) || e.status !== 401) return "other";
  return e.code === "wrong_code" || e.code === "wrong_passkey" ? "wrong" : e.code === "two_factor_expired" ? "expired" : "other";
}

/** Which second steps the password step said the account has; an older server says nothing (a code, then). */
export function methods(e: unknown): { totp: boolean; passkey: boolean } {
  const b = e instanceof ApiError ? e.body : null;
  if (!b || (typeof b.totp !== "boolean" && typeof b.passkey !== "boolean")) return { totp: true, passkey: false };
  return { totp: b.totp === true, passkey: b.passkey === true };
}

const EXPIRED = "This sign-in expired. Enter your password again.";

function codeStep(s: Awaited<ReturnType<typeof getSodium>>, email: string, kek: Uint8Array, pending: string, has: { totp: boolean; passkey: boolean }, raise: Raise | null): CodeStep {
  let open = true;
  const cancel = () => { if (open) { open = false; s.memzero(kek); if (raise) s.memzero(raise.kek); } };
  const send = async (second: { code: string } | { passkey: Record<string, unknown> }, wrong: string) => {
    let me: Me;
    try {
      me = await api<Me>("POST", "/api/auth/login/2fa", { pending, ...second });
    } catch (e) {
      if (codeProblem(e) === "expired") { cancel(); throw new CodeExpired(EXPIRED); }
      if (codeProblem(e) === "wrong") throw new Error(wrong);
      // a single sign-on that ended meanwhile (or whose link can't be made): its token is used up, start over
      const p = claimProblem(e);
      if (p instanceof SsoEnded) { cancel(); throw new CodeExpired(p.message); }
      throw e;
    }
    open = false;
    await finishSignIn(s, email, kek, me, raise);
  };
  // a challenge is answered once: each try fetches a new one (ahead of the tap when it can)
  let challenge: Promise<Record<string, unknown>> | null = null;
  const fetchChallenge = () => api<{ options: Record<string, unknown> }>("POST", "/api/auth/login/2fa/passkey", { pending }).then((r) => r.options);
  return {
    ...has,
    cancel,
    async finish(code: string) {
      if (!open) throw new CodeExpired(EXPIRED);
      challenge = null; // a code check uses up the passkey challenge too
      await send({ code: code.trim() }, "That code isn't right. Check the time on your phone and try the newest code.");
    },
    preparePasskey() {
      if (open && !challenge) { challenge = fetchChallenge(); challenge.catch(() => {}); }
    },
    async usePasskey() {
      if (!open) throw new CodeExpired(EXPIRED);
      const ready = challenge ?? fetchChallenge();
      challenge = null;
      let options: Record<string, unknown>;
      try {
        options = await ready;
      } catch (e) {
        if (codeProblem(e) === "expired") { cancel(); throw new CodeExpired(EXPIRED); }
        throw e;
      }
      const passkey = await getPasskey(options);
      if (!open) throw new CodeExpired(EXPIRED);
      await send({ passkey }, "That passkey wasn't accepted. Try again, or use a code.");
    },
  };
}

/** The sign-in's answer opens the master key; a raise of the password settings the server left open for this session
 *  is finished right after (kdf_upgrade). The keys derived from the password are zeroed either way. */
async function finishSignIn(s: Awaited<ReturnType<typeof getSodium>>, email: string, kek: Uint8Array, me: Me & { kdf_upgrade?: boolean }, raise: Raise | null) {
  try {
    const key = unlockMasterKey(s, email, kek, me.wrapped_master_pw);
    if (raise && me.kdf_upgrade === true) me = await raised(s, email, me, key, raise);
    await signedIn(me, key);
  } finally {
    s.memzero(kek);
    if (raise) s.memzero(raise.kek);
  }
}

/** Finishes a raise of the password settings (server/kdfupgrade.go): the master key wrapped under the stronger ones,
 *  with the new proof the sign-in sent. Never fails the sign-in: if it doesn't go through, the next sign-in tries
 *  again; if only its answer was lost, the settings are fetched again so later proofs use the ones the server has. */
async function raised(s: Awaited<ReturnType<typeof getSodium>>, email: string, me: Me, key: Uint8Array, raise: Raise): Promise<Me> {
  setCsrf(me.csrf); // the request is the new session's
  try {
    const r = await api<{ kdf: KdfParams; wrapped_master_pw: string }>("POST", "/api/auth/kdf-upgrade",
      { new_auth: raise.body.new_auth, new_wrapped_master_pw: wrapForRaise(s, email, key, raise.kek) });
    return { ...me, kdf: r.kdf, wrapped_master_pw: r.wrapped_master_pw };
  } catch {
    const fresh = await api<Me>("GET", "/api/me").catch(() => null);
    return fresh && fresh.user?.id === me.user.id ? { ...me, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw } : me;
  }
}

/** The sign-in request, with the raise when there is one. A server of 2.15.0 or before refuses fields it doesn't know
 *  (400, before it counts the attempt): then the same sign-in once more without them, and the settings stay. */
async function postLogin(email: string, auth: string, raise: Raise | null, sso?: string): Promise<Me> {
  const with_ = sso ? { sso } : {};
  try {
    return await api<Me>("POST", "/api/auth/login", { email, auth, ...with_, ...raise?.body });
  } catch (err) {
    if (!raise || !(err instanceof ApiError) || err.status !== 400) throw err;
    return api<Me>("POST", "/api/auth/login", { email, auth, ...with_ });
  }
}

/** Signs in. Returns a code step when the account has two-step sign-in (null when signed in already). An account whose
 *  password settings are below the default sends the proof made with stronger ones too, so the sign-in raises them.
 *  sso: the token of a single sign-on round trip (sso.ts claim): the same sign-in, with it. A wrong password leaves
 *  the token usable; one that ended throws SsoEnded. */
export async function login(email: string, password: string, sso?: string): Promise<CodeStep | null> {
  const s = await getSodium();
  const e = normEmail(email);
  const kdf = await api<KdfParams>("GET", `/api/auth/params?email=${encodeURIComponent(e)}`);
  assertSaneKdf(kdf);
  clearPlayer(); // a different account may sign in on this browser: drop anything the Service Worker still holds
  const { auth, kek, raise } = await loginProofs(s, password, kdf);
  let me: Me;
  try {
    me = await postLogin(e, auth, raise, sso);
  } catch (err) {
    const pending = pendingToken(err);
    if (!pending) { s.memzero(kek); if (raise) s.memzero(raise.kek); throw sso ? claimProblem(err) : err; }
    return codeStep(s, e, kek, pending, methods(err), raise);
  }
  await finishSignIn(s, e, kek, me, raise);
  return null;
}

const sameKdf = (a: KdfParams, b: KdfParams) => a?.salt === b?.salt && a?.ops === b?.ops && a?.mem === b?.mem;

/** The proof of the signed-in account's password, checked here first (a typo shows before anything is sent). The
 *  password settings are fetched again then: another device's sign-in may have raised them since this tab got them
 *  (server/kdfupgrade.go), and the proof is made again with the new ones. */
async function proofFor(s: Awaited<ReturnType<typeof getSodium>>, password: string): Promise<string> {
  const me = mem.me!;
  assertSaneKdf(me.kdf);
  const { auth, kek } = await loginProof(s, password, me.kdf);
  try {
    s.memzero(unlockMasterKey(s, me.user.email, kek, me.wrapped_master_pw));
  } catch {
    throw new Error("That password isn't right.");
  } finally {
    s.memzero(kek);
  }
  const fresh = await api<Me>("GET", "/api/me").catch(() => null);
  if (!fresh || fresh.user?.id !== me.user.id || !fresh.kdf || sameKdf(fresh.kdf, me.kdf) || mem.me?.user.id !== me.user.id) return auth;
  assertSaneKdf(fresh.kdf);
  mem.me = { ...mem.me, kdf: fresh.kdf, wrapped_master_pw: fresh.wrapped_master_pw };
  const again = await loginProof(s, password, fresh.kdf);
  s.memzero(again.kek);
  return again.auth;
}

/** The sign-in proof of the signed-in account's password, checked here first (a typo shows before anything is sent):
 *  what changing two-step sign-in sends to the server. */
export async function passwordProof(password: string): Promise<string> {
  return proofFor(await getSodium(), password);
}

/** Session cookie is still valid after a reload; only the password is needed to rebuild the keys. */
export async function unlock(password: string): Promise<void> {
  const s = await getSodium();
  const me = mem.me!;
  assertSaneKdf(me.kdf);
  const { kek } = await loginProof(s, password, me.kdf);
  try {
    mem.masterKey = unlockMasterKey(s, me.user.email, kek, me.wrapped_master_pw);
  } catch {
    throw new Error("That password isn't right.");
  }
  await unlocked(me, mem.masterKey);
}

/** Sign-out never waits for the network: everything this tab holds is forgotten before this returns. The server is
 *  told in the background (the promise), with a deadline; keepalive lets the request finish if the tab goes away. */
export function logout(): Promise<void> {
  // sent first: forgetLocal drops the CSRF token it needs
  const told = api("POST", "/api/auth/logout", undefined, { timeout: 10_000, keepalive: true }).then(() => {});
  if (mem.me) announce({ t: "signed-out", user: mem.me.user.id, session: mem.me.session_id });
  forgetLocal();
  forgetVersions(); // the person's own sign-out: not when the server ends the session (items.ts)
  forgetCommentsDevice();
  forgetPartner(true); // this browser's highest version seen of the partner settings (partner.ts)
  forgetShareDevice(); // the same for the rosters' seq and the pinned contacts this browser keeps (shares.ts, contacts.ts)
  return told;
}

/** Everything this browser keeps for the account: at sign-out, and when another device signed this one out. The keys
 *  and decrypted data go at once; deleting what is stored (Cache Storage, IndexedDB) runs on in the background. */
export function forgetLocal(): void {
  dropRequests(); // answers still on their way belong to the keys going now
  void forgetKeptForGood();
  dropMasterKey();
  leaveSession();
  forgetDecrypted();
  forgetAlbums();
  clearCaches();
  clearPeople(true);
  clearReviews();
  clearPlayer();
  clearUploadMemory();
  forgetBrowserAlerts();
  forgetKemSync();
  forgetSigning(true);
  forgetShares();
  forgetComments();
  forgetPartner();
  forgetStanding();
  forgetContacts();
  forgetSaved(); // "Save all" in a shared album: what this tab saved belongs to the account signing out
  // what was read and whether the map was agreed to, per account: their keys name the account
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("cf-notices-read:") || k.startsWith("cf-map-on:")) localStorage.removeItem(k);
  } catch { /* storage blocked: nothing kept there */ }
}

/** This tab no longer holds a session (what it stores is dropped by the caller). */
export function leaveSession(): void {
  mem.me = null;
  setCsrf("");
}

/** Before a reconnect (live.ts): the server still knows this tab's session, as the same account and session. A
 *  session that ended or was replaced takes the tab back to the sign-in screen. */
export async function checkSession(): Promise<void> {
  let me: Me;
  try {
    me = await api<Me>("GET", "/api/me");
  } catch (e) {
    // api.ts leaves a 401 for /api/me to the caller (sign-in screens ask it too)
    if (e instanceof ApiError && e.status === 401 && mem.me) window.dispatchEvent(new Event("cf-session-ended"));
    throw e;
  }
  if (!sameSession(mem.me, me.user.id, me.session_id)) { replaced(); throw new Error("Signed in elsewhere."); }
}

/** A password change whose proof no longer fits (the password, or its settings, changed on another device while the
 *  words were shown): sending it again can't help, it has to start over. */
export const PASSWORD_CHANGE_ENDED = "Your password or its settings changed on another device meanwhile, so this change can't be saved. Nothing was changed. Start the password change again.";
/** The password changed, but an older server kept the old recovery key: the words shown don't work. */
export const KEY_NOT_KEPT = "Your password was changed, but this server kept your old recovery key, so the words shown don't work. Make a new recovery key under Account.";

/** Changes the password, and makes a new recovery key with it: the key is shown first (PendingKey), and commit()
 *  stores both at once, with the second step while two-step sign-in is on. Until then the old password and the old
 *  recovery key keep working; after, the old recovery key no longer does, whoever made it. */
export async function changePassword(current: string, next: string): Promise<PendingKey> {
  const s = await getSodium();
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  const auth = await proofFor(s, current); // a typo shows here, before a code is used up
  const me = mem.me!;
  const ch = await rewrapForPassword(s, me.user.email, mem.masterKey, next);
  const kit = await newRecoveryKit(s, me.user.email, mem.masterKey);
  const settled = (kdf: KdfParams, wrapped: string) => { if (mem.me?.user.id === me.user.id) mem.me = { ...mem.me, kdf, wrapped_master_pw: wrapped }; };
  // the change may have gone through with only the response lost: then the server has this change's settings (the
  // recovery key was stored with them, in the same step), and a retry must not send the old password again
  const verify = async () => {
    const fresh = await api<Me>("GET", "/api/me");
    if (!fresh.kdf || !sameKdf(fresh.kdf, ch.new_kdf)) {
      settled(fresh.kdf, fresh.wrapped_master_pw); // so the next attempt (or an unlock) uses the current settings
      throw new Error("not changed");
    }
  };
  let done = false;
  let notKept = false; // stored, but the old recovery key kept: said again on every Continue
  return pendingKey(kit.words, me.user.email, async (second) => {
    if (done) { if (notKept) throw new Error(KEY_NOT_KEPT); return; }
    let r: { recovery_key_replaced?: boolean };
    try {
      r = await api<{ recovery_key_replaced?: boolean }>("POST", "/api/auth/password", { current_auth: auth, ...ch,
        new_wrapped_master_recovery: kit.wrapped_master_recovery, new_recovery_verifier: kit.recovery_verifier, ...stepFields(second) });
    } catch (e) {
      // changed on another device (409), or the proof no longer fits (403 without a second step's code): the current
      // settings are fetched for the next attempt, which starts over with the password
      if (e instanceof ApiError && (e.status === 409 || (e.status === 403 && !e.code && /password/i.test(e.message)))) {
        await api<Me>("GET", "/api/me").then((f) => { if (f.user?.id === me.user.id) settled(f.kdf, f.wrapped_master_pw); }, () => {});
        throw new Error(PASSWORD_CHANGE_ENDED);
      }
      throw e;
    }
    done = true;
    settled(ch.new_kdf, ch.new_wrapped_master_pw);
    if (r?.recovery_key_replaced !== true) {
      notKept = true;
      throw new Error(KEY_NOT_KEPT);
    }
  }, async (e) => {
    // refused (nothing was stored), or stored but the old recovery key kept: as it is
    if (!(e instanceof ApiError) || (e.status >= 400 && e.status < 500)) throw e;
    await verify();
    done = true;
    settled(ch.new_kdf, ch.new_wrapped_master_pw);
  });
}

/** Deletes the account permanently, after checking the password here first (a typo shows before anything is sent), then
 *  forgets everything this browser keeps. The server refuses for the only administrator. */
export async function deleteAccount(password: string, second?: SecondStep): Promise<void> {
  const me = mem.me!;
  const auth = await proofFor(await getSodium(), password);
  await api("DELETE", "/api/me", { current_auth: auth, ...stepFields(second) });
  announce({ t: "signed-out", user: me.user.id }); // every session of the account
  forgetLocal();
  forgetVersions();
}

export interface RecoveryHandle {
  email: string;
  ticket: string;
  masterKey: Uint8Array;
  /** the account has two-step sign-in: finishing needs a code (authenticator app or recovery code) or a passkey too;
   *  totp: it has an authenticator app; passkey: a two-step passkey for this address (both as the server says) */
  twoFactor: boolean;
  totp: boolean;
  passkey: boolean;
}

export async function recoverStart(email: string, words: string): Promise<RecoveryHandle> {
  const s = await getSodium();
  const e = normEmail(email);
  const p = await recoveryProof(s, words);
  const r = await api<{ ticket: string; wrapped_master_recovery: string; two_factor?: boolean; totp?: boolean; passkey?: boolean }>("POST", "/api/auth/recover/start", { email: e, recovery_auth: p.recovery_auth });
  let masterKey: Uint8Array;
  try {
    masterKey = unlockWithRecovery(s, e, p.recWrap, r.wrapped_master_recovery);
  } catch {
    throw new Error("This recovery key doesn't unlock the account.");
  } finally {
    s.memzero(p.recWrap);
  }
  return { email: e, ticket: r.ticket, masterKey, twoFactor: r.two_factor === true, totp: r.totp === true, passkey: r.passkey === true };
}

export const RECOVERY_ENDED = "This reset has ended: it was open too long, or too many wrong codes were entered. The new recovery key shown here doesn't work. Start again with your recovery key.";

/** A recovery's refusals in plain words. The second step's own ones (second_step_required, wrong_code, wrong_passkey)
 *  stay as they are, for the screen that asks for it (twofactor.ts needsStep, stepError). */
export function recoveryProblem(e: unknown): unknown {
  if (!(e instanceof ApiError)) return e;
  if (e.status === 403 && e.code === "recovery_expired") return new Error(RECOVERY_ENDED);
  if (e.status === 409 && e.code === "no_passkey") return new Error("This account has no passkey for this address. Use a code from your authenticator app or a recovery code.");
  if (e.status === 409 && e.code === "passkeys_unavailable") return new Error("Passkeys can't be used on this server. Use a code from your authenticator app or a recovery code.");
  if (e.status === 409) return new Error("A code is still being checked. Wait a moment, then try again.");
  if (e.status === 429) return new Error("Too many tries. Wait a while, then try again.");
  return e;
}

/** A passkey's request options for a recovery's second step (each answered once). */
export async function recoverChallenge(ticket: string): Promise<Record<string, any>> {
  try {
    return (await api<{ options: Record<string, any> }>("POST", "/api/auth/recover/passkey", { ticket })).options;
  } catch (e) {
    throw recoveryProblem(e);
  }
}

/** The new password and recovery key, stored by commit() once the words are saved. With two-step sign-in on, commit
 *  takes the second step (step says which ones the account has); a wrong one leaves the reset open for another try,
 *  with the same new keys. */
export async function recoverFinish(h: RecoveryHandle, newPassword: string): Promise<PendingKey> {
  const s = await getSodium();
  const fin = await finishRecovery(s, h.email, h.masterKey, newPassword);
  // the ticket is single-use, so a retry can only check: the new recovery key must open the account (the new password
  // alone could match an earlier one). Not when the server answered (a refused or missing second step, an ended
  // reset): then nothing was stored.
  const k = pendingKey(fin.recoveryWords, h.email, async (second) => { await api("POST", "/api/auth/recover/finish", { ticket: h.ticket, ...fin.body, ...stepFields(second) }); },
    async (e) => {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e;
      await recoverStart(h.email, fin.recoveryWords.join(" "));
    });
  return {
    ...k,
    commit: (second) => k.commit(second).catch((e) => { throw recoveryProblem(e); }),
    step: { on: h.twoFactor, totp: h.totp, passkey: h.passkey, challenge: () => recoverChallenge(h.ticket) },
  };
}

/** Makes a new recovery key; the old one stops working once commit() stores the new one. Needs the current password,
 *  an unlocked library and, while two-step sign-in is on, the second step given to commit(). Sending the same key again is harmless, so a retry needs no check. */
export async function rotateRecoveryKey(currentPassword: string): Promise<PendingKey> {
  const s = await getSodium();
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  const auth = await proofFor(s, currentPassword); // a typo shows here, not after the words
  const me = mem.me!;
  const kit = await newRecoveryKit(s, me.user.email, mem.masterKey);
  // the second step (while two-step sign-in is on) comes with commit, after the words are saved: a code is used up
  return pendingKey(kit.words, me.user.email, async (second) => {
    await api("POST", "/api/auth/recovery-key", { current_auth: auth, wrapped_master_recovery: kit.wrapped_master_recovery, recovery_verifier: kit.recovery_verifier, ...stepFields(second) });
  });
}

export const loadUsage = () => api<{ used_bytes: number; quota_bytes: number; unlimited: boolean }>("GET", "/api/me/usage");

// ---- sign-in passkeys (server/signinpasskeys.go, docs/CRYPTO.md §5) ----

type PasskeyCopy = { wrapped_master_prf: string; cred_id: string; prf_salt_v?: number };
type Options = Record<string, unknown>;

/** Opens a passkey's copy of the master key and checks it is the account's (it opens the private key). */
async function openCopy(me: Me, copy: PasskeyCopy, secret: Uint8Array): Promise<Uint8Array> {
  const s = await getSodium();
  let key: Uint8Array;
  try {
    key = openWithPasskey(s, me.user.email, copy.cred_id, secret, copy.wrapped_master_prf);
  } catch {
    throw new Error("This passkey's copy of your key couldn't be opened. Sign in with your password, then remove this passkey under Account, Passkeys, and add it again.");
  }
  if (!(await opensAccount(me, key))) { s.memzero(key); throw new Error("This passkey's copy of your key doesn't fit your account. Sign in with your password."); }
  return key;
}

const passkeyProblem = (e: unknown): Error => {
  if (e instanceof ApiError && e.code === "passkey_no_unlock") return new Error("This passkey is for two-step sign-in only. Sign in with your password, or add one for signing in under Account, Passkeys.");
  if (e instanceof ApiError && e.code === "wrong_passkey") return new Error("That passkey wasn't accepted. Try again, or sign in with your password.");
  if (e instanceof ApiError && e.code === "passkey_expired") return new Error("That took too long. Try again.");
  return e instanceof Error ? e : new Error(String(e));
};

/** The challenge for a sign-in with a passkey alone, fetched ahead so the browser's dialog opens right on the tap. */
export const preparePasskeySignIn = () => api<{ options: Options; token: string }>("POST", "/api/auth/passkey/begin", {});

/** Signs in and unlocks with a passkey alone: no e-mail, no password. */
export async function loginWithPasskey(prepared?: Promise<{ options: Options; token: string }>): Promise<void> {
  const s = await getSodium();
  const { options, token } = await (prepared ?? preparePasskeySignIn());
  clearPlayer();
  const { answer, secret } = await getPasskeyWithSecret(options, prfSalt(s));
  if (!secret) throw new Error(NO_SECRET);
  try {
    let me: Me & PasskeyCopy;
    try {
      me = await api<Me & PasskeyCopy>("POST", "/api/auth/passkey", { token, credential: answer });
    } catch (e) {
      throw passkeyProblem(e);
    }
    const { wrapped_master_prf, cred_id, prf_salt_v: _, ...rest } = me;
    let key: Uint8Array;
    try {
      key = await openCopy(rest, { wrapped_master_prf, cred_id }, secret);
    } catch (e) {
      // the server started a session this browser can't use: end it
      setCsrf(me.csrf);
      await api("POST", "/api/auth/logout", undefined, { timeout: 10_000 }).catch(() => {});
      setCsrf("");
      throw e;
    }
    await signedIn(rest, key);
  } finally {
    s.memzero(secret);
  }
}

/** The challenge for unlocking this signed-in browser with a passkey (fetched ahead, as above). */
export const preparePasskeyUnlock = () => api<{ options: Options }>("POST", "/api/me/unlock/passkey/begin", {});

/** Unlocks the signed-in library with one of the account's unlocking passkeys; the session stays the same. */
export async function unlockWithPasskey(prepared?: Promise<{ options: Options }>): Promise<void> {
  const s = await getSodium();
  const me = mem.me!;
  const { options } = await (prepared ?? preparePasskeyUnlock()).catch((e) => { throw passkeyProblem(e); });
  const { answer, secret } = await getPasskeyWithSecret(options, prfSalt(s));
  if (!secret) throw new Error(NO_SECRET);
  try {
    const copy = await api<PasskeyCopy>("POST", "/api/me/unlock/passkey", { credential: answer }).catch((e) => { throw passkeyProblem(e); });
    mem.masterKey = await openCopy(me, copy, secret);
  } finally {
    s.memzero(secret);
  }
  await unlocked(me, mem.masterKey);
}

/** Adding a sign-in passkey, after the password (signinBegin): the browser makes the passkey, the server checks it and
 *  gives the challenge it answers next. That answer (finishSigninPasskey) gets a tap of its own: some browsers open a
 *  passkey dialog only right after one. */
export async function makeSigninPasskey(options: Options, name: string): Promise<{ options: Options; credId: string }> {
  const { answer, prf } = await createPasskeyPRF(options);
  if (prf === false) throw new Error(NO_SECRET + " Your password manager may have saved the passkey anyway: you can delete it there.");
  const r = await signinCheck(answer, name).catch((e) => { throw passkeyProblem(e); });
  return { options: r.options, credId: r.cred_id };
}

/** The new passkey answers with its secret; the master key is wrapped with it here, and only that copy is sent.
 *  secondStep: stored as a second step of two-step sign-in too. The answer: whether it is one now (false from a server
 *  before 2.18, which stores only the sign-in use), and the recovery codes when it turned two-step sign-in on. */
export async function finishSigninPasskey(made: { options: Options; credId: string }, secondStep = false): Promise<{ secondStep: boolean; codes: string[] | null }> {
  const s = await getSodium();
  const me = mem.me!;
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  const { answer, secret } = await getPasskeyWithSecret(made.options, prfSalt(s));
  if (!secret) throw new Error(NO_SECRET + " Your password manager may have saved the passkey anyway: you can delete it there.");
  try {
    if (String(answer.rawId) !== made.credId) throw new Error("Use the passkey you just made.");
    const wrapped = wrapForPasskey(s, me.user.email, made.credId, mem.masterKey, secret);
    const r = await signinAdd(answer, wrapped, secondStep).catch((e) => { throw passkeyProblem(e); });
    return { secondStep: !!r?.second_step, codes: r?.recovery_codes ?? null };
  } finally {
    s.memzero(secret);
  }
}
