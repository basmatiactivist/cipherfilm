// Partner sharing on the web (docs/SHARING.md §19): the owner shares their library (from a date, only photos of
// chosen people, places or not) with one or a few accounts, view only, through a share of kind "partner" that the
// owner's unlocked devices keep filled. The plan of what to add and take out is shared code (crypto/partner.ts, also
// Android's); this file holds the settings document, makes the partner share, and runs the catch-up pass.
//
// The phone's background backup has no master key, so it can't wrap a new photo's key for the share: the owner's next
// unlocked session (here or on the phone) adds it. A pass recomputes the whole difference (idempotent, resumable after
// an interruption), does at most CATCH_UP_ADD adds and CATCH_UP_REMOVE removals, and runs again while more is left
// (a few times per trigger). Nothing is added without settings that open here, aren't older than ones this browser
// saw, and name this very share; then only what may never be shared leaves (rows that aren't the photo's own, photos
// gone, in the locked folder or the archive). A photo moved into the locked folder or the archive here leaves the
// share at once (metaWritten), not only at the next pass.
import { api, ApiError } from "./api";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import {
  decryptSharedMeta, encryptShareName, encryptSharedMeta, hash32, newShareKey, origFor, sharedMetaOf, unwrapShareItemKey, wrapOwnShareKey, wrapShareItemKey, type Roster,
} from "./crypto/share";
import {
  CATCH_UP_ADD, CATCH_UP_REMOVE, decryptPartnerSettings, encryptPartnerSettings, newPartnerSettings, PartnerRollback, planCatchUp,
  type PartnerCandidate, type PartnerRow, type PartnerSettings,
} from "./crypto/partner";
import { metaDigest } from "./crypto/metaVersion";
import { deviceName, ensureContacts } from "./contacts";
import { metaWritten, motionPart, ownedHere, writable, type Item } from "./items";
import { motionGoesAlong } from "./motion/link";
import { mem } from "./state";
import { loadShares, rotate, seqAbove, shareKeyOf, sharesNow, signedRoster, type Share } from "./shares";

export const PARTNER_NAME = "Library";
/** people one library can be shared with (the server's maxPartnerMembers) */
export const MAX_PARTNER_MEMBERS = 5;
const BATCH = 500;
/** passes one trigger runs at most while more is left; the rest waits for the next unlock or change */
const PASSES = 5;

const need = () => {
  if (!mem.masterKey || !mem.me) throw new Error("Unlock your library first.");
  return { master: mem.masterKey, self: mem.me.user.id };
};

/** The account's own partner share (at most one), as loaded. */
export const ownPartnerShare = (list: Share[] | null = sharesNow()): Share | undefined => list?.find((x) => x.kind === "partner" && x.state === "owner");
/** Partner shares of other people this account joined or is invited to. */
export const partnerSharesWithMe = (list: Share[] | null = sharesNow()): Share[] => (list ?? []).filter((x) => x.kind === "partner" && x.state !== "owner");

// ---- the settings document (crypto/partner.ts), with this browser's highest version seen ----

const SEEN = "cf-partner-v:";
const seenKey = (s: Sodium) => SEEN + deviceName(s);
/** the highest version this tab saw, also where the browser keeps no storage */
let seenHere = 0;
const seenV = (s: Sodium): number => {
  let n = 0;
  try { n = Number(localStorage.getItem(seenKey(s))); } catch { /* storage off */ }
  return Math.max(seenHere, Number.isSafeInteger(n) && n > 0 ? n : 0);
};
const noteV = (s: Sodium, v: number) => {
  if (v <= seenV(s)) return;
  seenHere = v;
  try { localStorage.setItem(seenKey(s), String(v)); } catch { /* storage off: this tab only */ }
};

export type SettingsState =
  | { state: "none" }
  | { state: "ok"; settings: PartnerSettings }
  /** the server's copy is older than one this browser saw, or doesn't open: nothing is added until it is saved again */
  | { state: "rolled_back" | "unreadable" };

let serverVersion = 0;
let current: SettingsState | null = null;

/** Loads the owner's settings document. */
export async function loadPartnerSettings(): Promise<SettingsState> {
  const { master, self } = need();
  const s = await getSodium();
  let r: { data_enc: string; version: number };
  try {
    r = await api<{ data_enc: string; version: number }>("GET", "/api/me/blobs/partner");
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) { serverVersion = 0; return (current = { state: seenV(s) > 0 ? "rolled_back" : "none" }); }
    throw e;
  }
  serverVersion = r.version;
  try {
    const d = decryptPartnerSettings(s, unb64(s, r.data_enc), master, self, seenV(s));
    noteV(s, d.v);
    return (current = { state: "ok", settings: d });
  } catch (e) {
    return (current = { state: e instanceof PartnerRollback ? "rolled_back" : "unreadable" });
  }
}

/** Writes the settings (a new version above every one seen); another device's write meanwhile: read again, once. */
export async function savePartnerSettings(next: Omit<PartnerSettings, "v">): Promise<PartnerSettings> {
  const { master, self } = need();
  const s = await getSodium();
  for (let tries = 0; ; tries++) {
    const prev = current?.state === "ok" ? current.settings.v : 0;
    const d: PartnerSettings = { ...next, v: Math.max(prev, seenV(s)) + 1 };
    try {
      const r = await api<{ version: number }>("PUT", "/api/me/blobs/partner", { data_enc: b64(s, encryptPartnerSettings(s, d, master, self)), version: serverVersion });
      serverVersion = r.version;
      noteV(s, d.v);
      current = { state: "ok", settings: d };
      changed();
      for (const f of saved) f();
      return d;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409) || tries >= 1) throw e;
      await loadPartnerSettings();
    }
  }
}

/** The settings, only when they can be used for this share. */
const usable = (st: SettingsState | null, shareId: string): PartnerSettings | null => (st?.state === "ok" && st.settings.s === shareId ? st.settings : null);

// ---- making the partner share ----

/** Makes the account's partner share (a new id, the name "Library", epoch 1, no members) and its settings. People are
 *  invited next (shares.ts invite, always "can view"). */
export async function createPartnerShare(choice: { since: number; people: string[]; places: boolean }): Promise<Share> {
  const { master, self } = need();
  if (ownPartnerShare()) throw new Error("Your library is already shared.");
  await ensureContacts();
  const s = await getSodium();
  const id = s.to_hex(s.randombytes_buf(16));
  const k = newShareKey(s);
  try {
    const nameEnc = encryptShareName(s, PARTNER_NAME, k, id, 1);
    const roster: Roster = { shareId: id, ownerId: self, kind: "partner", seq: seqAbove(id, 0), epoch: 1, nameHash: hash32(s, nameEnc), members: [], links: [] };
    await api("POST", "/api/shares", { id, kind: "partner", name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, k, master, id, 1)), ...signedRoster(s, roster) });
  } finally {
    s.memzero(k);
  }
  const { v: _v, ...first } = newPartnerSettings(id, choice.since, choice.people, choice.places);
  await savePartnerSettings(first);
  const got = (await loadShares()).find((x) => x.id === id);
  if (!got || got.problem) throw new Error("Your library was shared but couldn't be opened again. Reload the page.");
  return got;
}

// ---- the catch-up pass ----

interface RawRow { id: string; key_wrap: string; meta_enc: string; orig: boolean }

async function partnerRows(id: string): Promise<RawRow[]> {
  const out: RawRow[] = [];
  let after = "";
  for (let pages = 0; pages < 2000; pages++) {
    const r = await api<{ items?: RawRow[]; next?: string }>("GET", `/api/shares/${id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    out.push(...(r.items ?? []));
    if (!r.next || r.next <= after) break;
    after = r.next;
  }
  return out;
}

/** A row is the photo's own only when its wrap opens, under the share's key, to exactly the photo's own item key and
 *  its shared copy opens under that key: the server's list and its added_by prove nothing. */
export function judgeRow(s: Sodium, share: { id: string; epoch: number }, key: Uint8Array, r: RawRow, own: Item | undefined): PartnerRow {
  const no: PartnerRow = { id: r.id, own: false, place: false };
  if (!own?.itemKey || own.src) return no;
  let ik: Uint8Array;
  try { ik = unwrapShareItemKey(s, unb64(s, r.key_wrap), key, share.id, share.epoch, r.id); } catch { return no; }
  try { if (!s.memcmp(ik, own.itemKey)) return no; } finally { s.memzero(ik); }
  try {
    const m = decryptSharedMeta(s, unb64(s, r.meta_enc), own.itemKey, share.id, r.id) as { gps?: unknown };
    return { id: r.id, own: true, place: !!m.gps };
  } catch { return no; }
}

/** The plan's view of a library photo. `hasOwnRow`: a row of it the share holds is its own, made by one of the owner's
 *  devices that could vouch for it: kept, also where this browser can't vouch for it (a phone backup whose key is
 *  only sealed to the public key until the phone wraps it again), so two devices don't take turns adding and taking
 *  it out. Adding needs a key wrapped with the master key here (ownedHere). */
export function candidateOf(it: Item, hasOwnRow = false): PartnerCandidate {
  const m = it.meta;
  return {
    id: it.id,
    ready: !it.src && writable(it) && (ownedHere(it) || hasOwnRow),
    trashed: !!it.trashed_at,
    locked: m?.locked === true || !!it.stale,
    archived: m?.archived === true,
    capture: m?.capture_ts && Number.isFinite(m.capture_ts) ? m.capture_ts : it.created_at * 1000,
  };
}

/** The library with the motion photos' linked videos (docs/MOTION.md; the lists leave them out, items.ts motionPart),
 *  each as a candidate that follows its photo: in only where it may go along under these places (motionGoesAlong). */
export function withMotionParts(library: Item[], places: boolean, ownRows: ReadonlySet<string>): { items: Item[]; candidates: PartnerCandidate[] } {
  const items: Item[] = [], candidates: PartnerCandidate[] = [];
  const seen = new Set(library.map((it) => it.id));
  for (const it of library) {
    items.push(it);
    candidates.push(candidateOf(it, ownRows.has(it.id)));
  }
  for (const it of library) {
    const v = it.kind === "image" && !it.src ? motionPart(it) : undefined;
    if (!v || v.src || seen.has(v.id)) continue;
    seen.add(v.id);
    items.push(v);
    candidates.push({ ...candidateOf(v, ownRows.has(v.id)), motionOf: it.id, goesAlong: !!it.meta && !!v.meta && motionGoesAlong(it.meta, v.meta, places) });
  }
  return { items, candidates };
}

/** A new row: the key under K_S, the shared copy (a place only with places), the original only where origFor allows it
 *  without asking (a video that may hold a place, places off: its still). */
function newRow(s: Sodium, share: { id: string; epoch: number }, key: Uint8Array, it: Item, places: boolean) {
  const meta = it.meta as unknown as Record<string, unknown>;
  return {
    id: it.id, orig: origFor(meta, places, it.kind) === 1 ? 1 : 0,
    key_wrap: b64(s, wrapShareItemKey(s, it.itemKey!, key, share.id, share.epoch, it.id)),
    meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, places), it.itemKey!, share.id, it.id)),
  };
}

export interface PassResult { added: number; removed: number; narrowed: number; more: boolean }

const code = (e: unknown) => (e instanceof ApiError ? e.code : undefined);

/** The face groups as this browser has them (people/people.ts usePeople): which photos show whom. */
export interface PeopleNow { all: { person?: { id: string }; items: string[] }[]; ready: boolean }

/** One pass over the owner's partner share with the library as loaded now (the locked folder's items included). */
export async function partnerPass(library: Item[], people: PeopleNow, limits = { add: CATCH_UP_ADD, remove: CATCH_UP_REMOVE }): Promise<PassResult> {
  const master = need().master;
  const s = await getSodium();
  let share = ownPartnerShare();
  const none: PassResult = { added: 0, removed: 0, narrowed: 0, more: false };
  if (!share || share.problem) return none;
  const st0 = current ?? await loadPartnerSettings();
  const settings = usable(st0, share.id);
  const personItems = personItemsOf(st0, people.all, people.ready);
  // a new key due (someone lost access): made first, so nothing new goes in under the key they still hold
  if (share.keyDue && settings && !share.frozen) {
    await rotate(share).catch(() => {});
    share = ownPartnerShare();
    if (!share || share.problem) return none;
  }
  const check = () => { if (mem.masterKey !== master) throw new Error("Unlock your library first."); };
  // without usable settings, or while the share can't grow: only what must leave
  const adding = !!settings && !share.frozen && !share.keyDue;
  const st = settings ?? { v: 1, s: share.id, since: 0, people: [], places: true };
  // the motion photos' videos too, each following its photo (withMotionParts)
  const libAll = withMotionParts(library, st.places, new Set()).items;
  const byId = new Map(libAll.map((it) => [it.id, it]));
  const raw = await partnerRows(share.id);
  check();
  let key = shareKeyOf(share);
  const rows = raw.map((r) => judgeRow(s, share!, key, r, byId.get(r.id)));
  const rawById = new Map(raw.map((r) => [r.id, r]));
  const ownRows = new Set(rows.filter((r) => r.own).map((r) => r.id));
  const { candidates } = withMotionParts(library, st.places, ownRows);
  let plan = adding ? planCatchUp(candidates, rows, st, personItems, limits) : null;
  if (!plan) {
    const only = planCatchUp(candidates, rows, { ...st, since: 0, people: [], places: true }, null, { add: 0, remove: limits.remove });
    plan = { add: [], narrow: [], remove: only.remove, more: only.remove.length >= limits.remove && only.more };
  }
  const done: PassResult = { added: 0, removed: 0, narrowed: 0, more: plan.more };
  for (const id of plan.remove) {
    check();
    try { await api("DELETE", `/api/shares/${share.id}/items/${id}`); done.removed++; } catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; }
  }
  for (const id of plan.narrow) {
    const it = byId.get(id), r = rawById.get(id);
    if (!it?.meta || !it.itemKey || !r) continue;
    check();
    const meta = it.meta as unknown as Record<string, unknown>;
    try {
      await api("PUT", `/api/shares/${share.id}/items/${id}/meta`, {
        meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, false), it.itemKey, share.id, id)), base: metaDigest(r.meta_enc),
        ...(origFor(meta, false, it.kind) !== 1 ? { orig: 0 } : {}),
      });
      done.narrowed++;
    } catch (e) { if (!(e instanceof ApiError && (e.status === 409 || e.status === 404))) throw e; }
  }
  const want = plan.add.map((id) => byId.get(id)).filter((it): it is Item => !!it?.meta && !!it.itemKey);
  let reloaded = false, renewed = false;
  for (let i = 0; i < want.length;) {
    check();
    const part = want.slice(i, i + BATCH);
    try {
      await api("PUT", `/api/shares/${share.id}/items`, { epoch: share.epoch, items: part.map((it) => newRow(s, share!, key, it, st.places)) });
    } catch (e) {
      const c = code(e);
      if ((c === "epoch_changed" && !reloaded) || (c === "needs_rotation" && !renewed)) {
        if (c === "epoch_changed") reloaded = true; else renewed = true;
        await loadShares();
        let again = ownPartnerShare();
        if (c === "needs_rotation" && again?.keyDue) { await rotate(again); again = ownPartnerShare(); }
        if (!again || again.problem || again.keyDue) throw e;
        share = again;
        key = shareKeyOf(share);
        continue;
      }
      throw e;
    }
    done.added += part.length;
    i += part.length;
  }
  return done;
}

// ---- the driver: when passes run, and what the owner's screen shows ----

export interface CatchUpStatus { running: boolean; added: number; removed: number; error: string; at: number }
let status: CatchUpStatus = { running: false, added: 0, removed: 0, error: "", at: 0 };
const listeners = new Set<() => void>();
const changed = () => { for (const f of listeners) f(); };
export const onPartner = (f: () => void): (() => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
/** Told after the settings were saved here: a pass runs with them (library.tsx). */
const saved = new Set<() => void>();
export const onPartnerSaved = (f: () => void): (() => void) => { saved.add(f); return () => { saved.delete(f); }; };
export const partnerStatus = (): CatchUpStatus => status;
export const partnerSettingsNow = (): SettingsState | null => current;

let running: Promise<void> | null = null;
let again: { library: Item[]; people: PeopleNow } | null = null;

/** Runs passes until the share is in step (at most PASSES per call); a call while one runs queues one more after it
 *  with the newer library. Errors are kept for the owner's screen; the next trigger tries again. */
export function catchUpPartner(library: Item[], peopleNow: PeopleNow): Promise<void> {
  if (!ownPartnerShare()) return Promise.resolve();
  if (running) { again = { library, people: peopleNow }; return running; }
  running = (async () => {
    let lib = library, people = peopleNow;
    for (;;) {
      status = { ...status, running: true, error: "" };
      changed();
      try {
        for (let i = 0; i < PASSES; i++) {
          const r = await partnerPass(lib, people);
          status = { ...status, added: status.added + r.added, removed: status.removed + r.removed };
          changed();
          if (!r.more) break;
        }
        if (status.added || status.removed) await loadShares().catch(() => {});
      } catch (e) {
        status = { ...status, error: e instanceof Error ? e.message : "Couldn't update your shared library." };
      }
      status = { ...status, running: false, at: Date.now() };
      changed();
      if (!again) break;
      ({ library: lib, people } = again);
      again = null;
    }
  })().finally(() => { running = null; });
  return running;
}

/** The photos showing one of the chosen people, from the face groups (people/people.ts Group), or null while they
 *  aren't ready on this device. */
export function personItemsOf(st: SettingsState | null, groups: { person?: { id: string }; items: string[] }[], ready: boolean): ReadonlySet<string> | null {
  if (st?.state !== "ok" || !st.settings.people.length) return new Set();
  if (!ready) return null;
  const want = new Set(st.settings.people);
  const out = new Set<string>();
  for (const g of groups) if (g.person && want.has(g.person.id)) for (const id of g.items) out.add(id);
  return out;
}

/** A photo moved into the locked folder or the archive here leaves the partner share at once (the next pass would
 *  too). */
async function leaveAtOnce(it: Item, meta: { locked?: unknown; archived?: unknown }): Promise<void> {
  if (it.src || (meta.locked !== true && meta.archived !== true)) return;
  const sh = ownPartnerShare();
  if (!sh || sh.problem) return;
  await api("DELETE", `/api/shares/${sh.id}/items/${it.id}`).catch(() => { /* not in it, or offline: the next pass */ });
}
let hooked = false;
export function hookPartner() {
  if (hooked) return;
  hooked = true;
  metaWritten.add((it, meta) => { void leaveAtOnce(it, meta as { locked?: unknown; archived?: unknown }); });
}

/** Stops sharing the library: the share goes (its people lose it at once); the settings stay, naming a share that's
 *  gone, so they're never used for a new one. */
export async function stopPartner(share: Share): Promise<void> {
  await api("DELETE", `/api/shares/${share.id}`);
  status = { running: false, added: 0, removed: 0, error: "", at: 0 };
  await loadShares();
  changed();
}

/** At lock and sign-out. */
export function forgetPartner(signOut = false) {
  current = null; serverVersion = 0; again = null;
  status = { running: false, added: 0, removed: 0, error: "", at: 0 };
  if (signOut) seenHere = 0;
  if (signOut) try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(SEEN)) localStorage.removeItem(k); } } catch { /* storage off */ }
  changed();
}

