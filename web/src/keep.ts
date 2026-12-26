// Staying unlocked across a reload of the tab. The master key lives in memory; a reload would lose it and ask for the
// password again although the session is still valid. So at unlock it is encrypted with a random AES key that the
// browser creates as non-extractable (WebCrypto) and keeps in IndexedDB, one per tab and unlock. The ciphertext stays
// in this page's memory and goes into sessionStorage (which belongs to this tab: a reload finds it, a new tab doesn't)
// only when the page goes away (pagehide); the page that comes next takes it out again at once. A closed tab the
// browser reopens (or a whole session it restores) gets its sessionStorage back too, so the key counts only for a
// reload of a tab that was left moments before (freshReload); anything else asks for the password.
// What reaches the disk: while a tab is unlocked only its AES key (useless without the ciphertext); from leaving the
// page until the next page of this app takes it out, also the ciphertext. Each AES key is used for one page only and
// deleted when it was used, when the tab locks, and at sign-out (all of them). A tab closed without locking can't
// delete its own: the next page of this app in this browser does (a tab's key is in use while the tab holds a Web Lock
// named after it, which the browser lets go when the page goes away; a key found without its lock is deleted only
// when it is still without one RELOAD_MS later, so the page a reload is bringing up can take it first). Non-extractable stops this origin's scripts from
// reading the AES key out; it doesn't stop the browser from writing it into the profile on disk.
// All of this only when "Stay unlocked when this tab reloads" is on under Account (off unless chosen, for this browser
// only, nothing about it reaches the server). Off: nothing is kept, a reload asks for the password, and whatever an
// earlier page or version kept is deleted at once.
const DB = "cf-keep", STORE = "k", SLOT = "cf.mk", LOCK = "cf-keep:", SETTING = "cf-keep-reload";

// ---- the setting ----

const subs = new Set<() => void>();
/** Whether this browser keeps the master key for a reload (localStorage, every account in it; off unless chosen). */
export function keepOn(): boolean {
  try { return localStorage.getItem(SETTING) === "1"; } catch { return false; }
}
/** Switches staying unlocked across a reload on or off for this browser. Off deletes what is kept, in every tab. The
 *  caller keeps the open master key again when switched on (auth.setStayUnlocked). */
export function setKeepOn(on: boolean): void {
  try { if (on) localStorage.setItem(SETTING, "1"); else localStorage.removeItem(SETTING); } catch { /* storage off: stays off */ }
  if (!on) void forgetKeptForGood();
  subs.forEach((f) => f());
}
/** Called when the setting changes, here or in another tab. */
export function onKeepChange(f: () => void): () => void {
  subs.add(f);
  return () => { subs.delete(f); };
}

/** One tab's AES key, the account whose master key it encrypts, and since when no open page has held it (sweep). */
export interface KeptRecord { k: CryptoKey; u: string; gone?: number }
/** Where the AES keys are kept, by a random id per tab and unlock (IndexedDB; the tests use their own). */
export interface KeyStore {
  get(id: string): Promise<KeptRecord | undefined>;
  put(id: string, r: KeptRecord): Promise<void>;
  del(id: string): Promise<void>;
  clear(): Promise<void>;
  ids(): Promise<string[]>;
}

function db(): Promise<IDBDatabase> {
  return new Promise((ok, bad) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
}

async function idb<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((ok, bad) => {
      const q = f(d.transaction(STORE, mode).objectStore(STORE));
      q.onsuccess = () => ok(q.result as T);
      q.onerror = () => bad(q.error);
    });
  } finally {
    d.close();
  }
}

const indexedStore: KeyStore = {
  get: async (id) => {
    const r = await idb<unknown>("readonly", (s) => s.get(id));
    return r && typeof r === "object" && "k" in r && "u" in r ? (r as KeptRecord) : undefined;
  },
  put: (id, r) => idb("readwrite", (s) => s.put(r, id)),
  del: (id) => idb("readwrite", (s) => s.delete(id)),
  clear: () => idb("readwrite", (s) => s.clear()),
  ids: async () => (await idb<IDBValidKey[]>("readonly", (s) => s.getAllKeys())).map(String),
};
let store: KeyStore = indexedStore;
/** For the tests: another place for the AES keys. */
export function useStore(s: KeyStore): void { store = s; }

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const newId = () => b64(crypto.getRandomValues(new Uint8Array(16))).replace(/[+/=]/g, (c) => (c === "+" ? "-" : c === "/" ? "_" : ""));
const ID = /^[A-Za-z0-9_-]{22}$/;
const ad = (userId: string) => new TextEncoder().encode(userId);

/** A real reload: the browser says so, and the page was left (pagehide) less than RELOAD_MS before. */
export const RELOAD_MS = 30_000;
export function freshReload(navType: string | undefined, leftAt: number | undefined, now: number): boolean {
  return navType === "reload" && typeof leftAt === "number" && now - leftAt >= 0 && now - leftAt < RELOAD_MS;
}
const navType = () => {
  try { return (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type; } catch { return undefined; }
};

// ---- which tabs' keys are in use: a Web Lock per key, held as long as the page that made it ----

type Locks = { request(name: string, f: () => Promise<void>): Promise<void>; query(): Promise<{ held?: { name?: string }[] }> };
const locks = (): Locks | undefined => (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks;

/** Holds the lock of key id until the returned function is called (or the page goes away). Without Web Locks: a no-op. */
async function hold(id: string): Promise<() => void> {
  const l = locks();
  if (!l) return () => {};
  let release = () => {};
  const done = new Promise<void>((r) => { release = r; });
  await new Promise<void>((granted) => { void l.request(LOCK + id, () => { granted(); return done; }).catch(() => granted()); });
  return release;
}

/** Deletes the keys no open page holds: those of tabs closed without locking (and of older versions, kept by account).
 *  A key between the page that made it and the reload that takes it holds no lock either, so the first sweep that finds
 *  a key without its lock only notes the time, and the key goes at a sweep RELOAD_MS later (this page runs one then).
 *  Without Web Locks nothing is known about the other tabs, so their keys stay until sign-out. */
export async function sweep(now = Date.now()): Promise<void> {
  const l = locks();
  if (!l) return;
  try {
    const live = new Set(((await l.query()).held ?? []).map((h) => h.name));
    let noted = false;
    for (const id of await store.ids()) {
      if (live.has(LOCK + id)) continue;
      const r = await store.get(id);
      if (!r) await store.del(id); // not a key of this version
      else if (typeof r.gone !== "number" || r.gone > now) { await store.put(id, { ...r, gone: now }); noted = true; }
      else if (now - r.gone >= RELOAD_MS) await store.del(id);
      else noted = true;
    }
    if (noted && !later) later = setTimeout(() => { later = undefined; void sweep(); }, RELOAD_MS + 1_000);
  } catch { /* tried again at the next page */ }
}
let later: ReturnType<typeof setTimeout> | undefined;

// ---- this page's kept key ----

interface Kept { id: string; u: string; iv: string; ct: string; release: () => void }
let kept: Kept | null = null;
// counts every forget: a keepKey still running when the tab locks or signs out must not keep the key afterwards
let generation = 0;

function drop(k: Kept): void {
  k.release();
  void store.del(k.id).catch(() => {});
}

/** The page goes away: only now does the ciphertext go into sessionStorage, with the time, for a reload right after.
 *  A page that keeps nothing (yet) leaves the slot alone: it may be the one the page before wrote, not yet taken by a
 *  page still starting (keptKey waits for the server), and lock and keptKey remove it themselves. */
export function onPageHide(): void {
  if (!keepOn()) { try { sessionStorage.removeItem(SLOT); } catch { /* nothing kept */ } return; }
  if (!kept) return;
  try {
    sessionStorage.setItem(SLOT, JSON.stringify({ u: kept.u, id: kept.id, iv: kept.iv, ct: kept.ct, t: Date.now() }));
  } catch { /* nothing kept */ }
}
/** The page came back from the back-forward cache with its memory: what pagehide wrote isn't needed. */
export function onPageShow(persisted: boolean): void {
  if (!persisted) return;
  try { sessionStorage.removeItem(SLOT); } catch { /* nothing kept */ }
}
if (typeof addEventListener === "function") {
  addEventListener("pagehide", () => onPageHide());
  addEventListener("pageshow", (e) => onPageShow((e as PageTransitionEvent).persisted));
  // switched off in another tab: this one forgets its key too (the other tab already deleted every AES key)
  addEventListener("storage", (e) => {
    const k = (e as StorageEvent).key;
    if (k !== SETTING && k !== null) return;
    if (!keepOn()) forgetKept();
    subs.forEach((f) => f());
  });
  dropIfOff();
}
/** A page starting with the setting off deletes what an earlier page or version of the app kept (an update from a
 *  version that kept it without asking, or a switch-off while another tab was reloading). */
export function dropIfOff(): void {
  if (keepOn()) return;
  try { sessionStorage.removeItem(SLOT); } catch { /* nothing kept */ }
  void store.clear().catch(() => {});
}

/** Remembers the master key for a reload of this tab (best effort: without IndexedDB the password is asked again). */
export async function keepKey(userId: string, master: Uint8Array): Promise<void> {
  if (!keepOn()) return;
  const started = generation;
  let id = "", release = () => {};
  try {
    id = newId();
    release = await hold(id); // first: another tab's sweep must not take the key between put and lock
    if (generation !== started) { release(); return; }
    const k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await store.put(id, { k, u: userId });
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: ad(userId) }, k, new Uint8Array(master)));
    if (generation !== started || !keepOn()) { drop({ id, u: userId, iv: "", ct: "", release }); return; }
    const prev = kept;
    kept = { id, u: userId, iv: b64(iv), ct: b64(ct), release };
    if (prev) drop(prev);
  } catch {
    // not kept: a reload asks for the password
    if (id) drop({ id, u: userId, iv: "", ct: "", release });
  }
  void sweep();
}

/** The master key this tab kept before a reload, or null. The caller checks it opens the account's keys. Whatever was
 *  kept is used up here: the AES key is deleted, and a key kept again comes from keepKey after the unlock. */
export async function keptKey(userId: string): Promise<Uint8Array | null> {
  let v: { u?: unknown; id?: unknown; iv?: unknown; ct?: unknown; t?: unknown } | null = null;
  try {
    const raw = sessionStorage.getItem(SLOT);
    sessionStorage.removeItem(SLOT);
    v = raw ? JSON.parse(raw) : null;
  } catch { v = null; }
  const id = v && typeof v.id === "string" && ID.test(v.id) ? v.id : "";
  try {
    if (!keepOn()) return null;
    if (!v || !id || v.u !== userId || typeof v.iv !== "string" || typeof v.ct !== "string") return null;
    if (!freshReload(navType(), typeof v.t === "number" ? v.t : undefined, Date.now())) return null;
    const r = await store.get(id);
    if (!r || r.u !== userId) return null;
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(v.iv), additionalData: ad(userId) }, r.k, unb64(v.ct)));
  } catch {
    return null;
  } finally {
    if (id) await store.del(id).catch(() => {});
    void sweep();
  }
}

/** Lock: this tab forgets the kept key and deletes its AES key (the password is needed again). */
export function forgetKept(): void {
  generation++;
  try { sessionStorage.removeItem(SLOT); } catch { /* nothing kept */ }
  if (kept) { drop(kept); kept = null; }
}

/** Sign-out: also the browser's AES keys of every tab and account, so nothing kept earlier can be opened again. */
export async function forgetKeptForGood(): Promise<void> {
  forgetKept();
  try { await store.clear(); } catch { /* nothing kept */ }
}
