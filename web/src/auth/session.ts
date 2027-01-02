// The session on this browser: loading it, the master key opened and kept for a reload, unlocking, signing out and
// forgetting everything this browser holds for the account.
import { api, ApiError, dropRequests, setCsrf } from "../api";
import { getSodium } from "../crypto/sodium";
import { loginProof, normEmail, unlockMasterKey } from "../crypto/account";
import type { KdfParams } from "../crypto/kdf";
import { saneKdf } from "../shared/signin";
import { dropMasterKey, mem, Me } from "../state";
import { clearCaches } from "../cache";
import { clearPeople } from "../people/people";
import { clearReviews } from "../memories/reviews";
import { clearPlayer } from "../player";
import { clearUploadMemory, forgetDecrypted, forgetVersions } from "../items";
import { forgetAlbums } from "../albums";
import { forgetKeptForGood, keepKey, keptKey, setKeepOn } from "../keep";
import { open, LABEL } from "../crypto/wrap";
import { announce, sameSession } from "../tabs";
import { forgetBrowserAlerts } from "../noticeAlerts";
import { httpsMap } from "../places/mapHosts";
import { forgetKemSync, syncKemPubkey } from "../kem";
import { forgetSigning, syncSigKey } from "../sigkey";
import { forgetShares, forgetShareDevice } from "../shares";
import { forgetComments, forgetCommentsDevice } from "../comments";
import { forgetPartner } from "../partner";
import { forgetStanding } from "../share/safety";
import { forgetSaved } from "../share/keep";
import { forgetContacts } from "../contacts";

/** A server could hand out weak or absurd KDF settings; refuse anything else than the algorithm, the range the server
 *  itself enforces and a salt of the right length (@shared/signin saneKdf, as on the phone). */
export function assertSaneKdf(k: KdfParams) {
  if (!saneKdf(k)) {
    throw new Error("The server sent unexpected password settings. Sign-in stopped for your safety.");
  }
}

/** Keeping the key for a reload takes a few milliseconds (IndexedDB, WebCrypto); sign-in and unlock wait for it, so a
 *  reload right after them finds it, but never longer than this (a slow or broken IndexedDB only costs the password
 *  on the next reload). */
const KEEP_WAIT = 1500;
export const kept = (userId: string, key: Uint8Array) => Promise.race([keepKey(userId, key), new Promise<void>((r) => setTimeout(r, KEEP_WAIT))]);

/** The master key is open (a sign-in, an unlock, a reload that kept it): kept for a reload, and the account's X-Wing
 *  public key set on the server if it isn't the one computed from it (kem.ts; in the background, never waited for). */
export async function unlocked(me: Me, key: Uint8Array): Promise<void> {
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
export async function signedIn(me: Me, masterKey: Uint8Array): Promise<void> {
  announce({ t: "signed-in", user: me.user.id, session: me.session_id });
  await adopt(me, masterKey);
}

/** The session the server answered for is not the one this tab holds: another account (or sign-in) took the cookie. */
const replaced = () => window.dispatchEvent(new Event("cf-session-replaced"));

/** A kept key is used only if it opens what the server keeps sealed under the account's master key. */
export async function opensAccount(me: Me, key: Uint8Array): Promise<boolean> {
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
