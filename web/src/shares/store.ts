// Shared albums (shares.ts): what the server says and what the app shows, the list of shares with each share's K_S,
// the highest roster seq and the new keys due noted on this device, and forgetting all of it at lock and sign-out.
import { api, ApiError } from "../api";
import { getSodium, type Sodium } from "../crypto/sodium";
import { RosterError, type Role, type Roster, type ShareKind } from "../crypto/share";
import { kemKeyPair } from "../crypto/sealed";
import { markedDue, parseDueMarks, type DueMarks } from "../crypto/rotationDue";
import type { Identity, PublicKeys } from "../crypto/contacts";
import {
  deviceName, forgetDeviceContacts, loadContacts, noteRosterSeqsInContacts, notedRosterSeq, pinContact,
} from "../contacts";
import { isItemId, type Item } from "../items";
import { mem } from "../state";
import { ListSync } from "../sync";
import { ChangedKey, openShare, refused } from "./open";
import { hookEdits } from "./upkeep";

// ---- what the server says ----

export interface RawMember extends PublicKeys { state: "invited" | "joined"; role: "view" | "add" }
export interface RawLink { id: string; expires_at: number; has_password: boolean; created_at: number; last_used_at: number; opens: number; wrong_recent: number; owner_copy: string }
export interface RawShare {
  id: string; kind: ShareKind; owner: PublicKeys; state: "owner" | "invited" | "joined"; role: "view" | "add"; can_add: boolean; frozen?: boolean;
  epoch: number; next_epoch: number | null; needs_rotation?: boolean; seq: number; rev: number; name_enc: string; key: string;
  roster: string; roster_sig: string; members: RawMember[]; links?: RawLink[]; item_count: number; created_at: number;
}
export interface RawRow { id: string; kind: Item["kind"]; size: number; segment_count: number; has_thumb: boolean; has_preview: boolean; created_at: number; added_by: string; added_at: number; key_wrap: string; meta_enc: string; orig: boolean }

// ---- what the app shows ----

export type MemberStatus = "ok" | "left" | "unverified" | "changed";
export interface Member {
  userId: string;
  email: string;
  /** "left": still in the owner's last signed roster, no longer listed by the server (left, or the account went) */
  state: "invited" | "joined" | "left";
  role: Role;
  /** ok: their current key is the one the owner signed; changed: not the key this account pinned for them */
  status: MemberStatus;
  id: Identity | null;
  /** this account compared the safety code with them */
  compared: boolean;
  self: boolean;
}
export interface Share {
  id: string;
  kind: ShareKind;
  state: "owner" | "invited" | "joined";
  /** this account's role: the owner, or a member who can view, or view and add (from the signed roster) */
  role: "owner" | "view" | "add";
  canAdd: boolean;
  /** an administrator turned sharing off: the album stays readable but can't grow */
  frozen: boolean;
  epoch: number;
  nextEpoch: number | null;
  /** the server's hint that a new key is due (needs_rotation) */
  needsRotation: boolean;
  /** the owner's album needs a new key (§3.8), decided here: this device removed or revoked someone, the signed roster
   *  names someone the server no longer lists, or a signed link expired (crypto/rotationDue.ts); or the server's hint */
  keyDue: boolean;
  seq: number;
  itemCount: number;
  createdAt: number;
  owner: { userId: string; email: string; id: Identity | null; compared: boolean };
  name: string;
  members: Member[];
  links: RawLink[];
  /** someone the server lists as a member but the roster doesn't name: never shown as a member, never given a key */
  unsigned: string[];
  /** why it can't be shown: it didn't pass the checks (only Decline or Leave are offered), or the owner's key isn't
   *  the one pinned (compare the safety code first) */
  problem?: "unverified" | "changed_key";
  raw: RawShare;
  roster?: Roster;
}

export class ShareError extends Error {}

export const need = () => {
  if (!mem.masterKey || !mem.me) throw new Error("Unlock your library first.");
  return { master: mem.masterKey, self: mem.me.user.id };
};

// ---- the device's highest seq per share (§2.7 point 2) ----

const SEQ = "cf-share-seq:";
let seqs: { name: string; m: Record<string, number> } | null = null;
function seqStore(s: Sodium): { name: string; m: Record<string, number> } {
  const name = SEQ + deviceName(s);
  if (seqs?.name === name) return seqs;
  let m: Record<string, number> = {};
  try {
    const v = JSON.parse(localStorage.getItem(name) ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, n] of Object.entries(v)) if (isItemId(k) && Number.isSafeInteger(n) && (n as number) > 0) m[k] = n as number;
  } catch { m = {}; }
  seqs = { name, m };
  return seqs;
}
/** The highest roster seq this browser or the account saw for a share (0: none); a lower one is a rollback. The
 *  account's mark is in its contacts document (contacts.ts), so a new browser, or this one after sign-out, refuses
 *  an older roster too. */
export const seenSeq = (s: Sodium, id: string) => Math.max(seqStore(s).m[id] ?? 0, notedRosterSeq(id));
/** The seq the owner signs next: one above the roster's and above every mark this browser or the account keeps for
 *  the share (§2.7), so no device of the account takes the new roster for a rollback, also after a restore put an
 *  older roster on the server. The marks as loaded with the shares (seenSeq) and noted since. */
export const seqAbove = (id: string, seq: number): number => Math.max(seq, seqs?.m[id] ?? 0, pendingSeqs[id] ?? 0, notedRosterSeq(id)) + 1;
let pendingSeqs: Record<string, number> = {};
let flushingSeqs: Promise<void> | null = null;
/** Resolves once the roster seqs noted so far are in the account's document (or failed to get there). */
export const rosterSeqsNoted = (): Promise<void> => flushingSeqs ?? Promise.resolve();
/** Records a roster seq that passed its checks: in this browser at once, in the account's document soon after (one
 *  write for all noted together). */
export function noteSeq(s: Sodium, id: string, seq: number) {
  if (seq > notedRosterSeq(id) && seq > (pendingSeqs[id] ?? 0)) {
    pendingSeqs[id] = seq;
    flushingSeqs ??= Promise.resolve().then(async () => {
      const m = pendingSeqs;
      pendingSeqs = {}; flushingSeqs = null;
      await noteRosterSeqsInContacts(m).catch(() => { /* noted again at the next load */ });
    });
  }
  const st = seqStore(s);
  if ((st.m[id] ?? 0) >= seq) return;
  st.m[id] = seq;
  try { localStorage.setItem(st.name, JSON.stringify(st.m)); } catch { /* storage off: this session only */ }
}

// ---- a new key due, noted on this device (§3.8, crypto/rotationDue.ts) ----

const DUE = "cf-share-due:";
let dues: { name: string; m: DueMarks } | null = null;
export function dueStore(s: Sodium): { name: string; m: DueMarks } {
  const name = DUE + deviceName(s);
  if (dues?.name === name) return dues;
  let text: string | null = null;
  try { text = localStorage.getItem(name); } catch { /* storage off */ }
  dues = { name, m: parseDueMarks(text) };
  return dues;
}
export function saveDue(st: { name: string; m: DueMarks }, m: DueMarks) {
  st.m = m;
  try { localStorage.setItem(st.name, JSON.stringify(m)); } catch { /* storage off: this session only */ }
}
/** Notes that the album needs a new key after its epoch (the owner removes a member or revokes a link here): noted
 *  before the request goes, kept until a list shows a higher epoch, so neither a server that keeps quiet about it nor
 *  an interrupted rotation leaves the album on the key someone still holds. */
export function markKeyDue(s: Sodium, id: string, epoch: number) {
  const st = dueStore(s);
  if (!markedDue(st.m, id, epoch)) saveDue(st, { ...st.m, [id]: epoch });
}
export const nowSec = () => Math.floor(Date.now() / 1000);

// ---- loading and checking ----

let list: Share[] | null = null;
/** each share's K_S of the epoch loaded, by share id; wiped at lock */
export const keys = new Map<string, { epoch: number; key: Uint8Array }>();
let loadingList: Promise<Share[]> | null = null;
const listeners = new Set<() => void>();
export const changed = () => { for (const f of listeners) f(); };
export function onShares(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }
/** The shares as last loaded (null before the first load). */
export const sharesNow = (): Share[] | null => list;

/** Loads and checks every share; pins the people seen for the first time. */
export function loadShares(): Promise<Share[]> {
  if (loadingList) return loadingList;
  hookEdits();
  const p = (async () => {
    const { master, self } = need();
    const s = await getSodium();
    let r: { shares?: RawShare[] };
    try {
      r = await api<{ shares?: RawShare[] }>("GET", "/api/shares");
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) { list = []; changed(); return []; }
      throw e;
    }
    await loadContacts();
    if (mem.masterKey !== master) throw new Error("Unlock your library first.");
    let kem: Uint8Array | null = null;
    const ctx = { master, self, selfEmail: mem.me!.user.email, kemSk: () => (kem ??= kemKeyPair(s, master).sk) };
    const out: Share[] = [];
    const pins: Identity[] = [];
    const fresh = new Map<string, { epoch: number; key: Uint8Array }>();
    for (const raw of Array.isArray(r.shares) ? r.shares : []) {
      if (!raw || !isItemId(raw.id)) continue;
      try {
        const o = openShare(s, raw, ctx);
        out.push(o.share);
        pins.push(...o.pins);
        fresh.set(raw.id, { epoch: raw.epoch, key: o.key });
      } catch (e) {
        if (!(e instanceof ChangedKey) && !(e instanceof RosterError)) console.warn("Cipherfilm: a shared album couldn't be opened:", e);
        out.push(refused(s, raw, e instanceof ChangedKey ? "changed_key" : "unverified", e instanceof ChangedKey ? e.id : null));
      }
    }
    if (kem) s.memzero(kem);
    if (mem.masterKey !== master) { for (const k of fresh.values()) s.memzero(k.key); throw new Error("Unlock your library first."); }
    for (const [id, old] of keys) if (fresh.get(id)?.key !== old.key) old.key.fill(0);
    keys.clear();
    for (const [id, k] of fresh) keys.set(id, k);
    // a share whose epoch changed: its photos load whole again under the new key
    for (const [id, it] of items) if (fresh.get(id)?.epoch !== it.epoch) { it.sync.forget(); items.delete(id); }
    list = out.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    changed();
    for (const id of pins) await pinContact(id).catch(() => {}); // first sight; a later load finds them pinned
    return list;
  })().finally(() => { if (loadingList === p) loadingList = null; });
  loadingList = p;
  return p;
}

export function shareById(id: string): Share | undefined {
  return list?.find((x) => x.id === id);
}

/** The share's K_S of its current epoch (also the owner's link management, WP5: wrapping it for a new link). */
export function shareKeyOf(share: Share): Uint8Array {
  const k = keys.get(share.id);
  if (!k || k.epoch !== share.epoch || share.problem) throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
  return k.key;
}


export const items = new Map<string, { epoch: number; sync: ListSync<Item>; known: Map<string, { wrap: string; meta: string; item: Item }> }>();

// ---- lock and sign-out ----

/** Drops every share key, photo key and list (lock, sign-out). */
export function forgetShares(): void {
  for (const k of keys.values()) k.key.fill(0);
  keys.clear();
  for (const e of items.values()) { e.sync.forget(); for (const k of e.known.values()) k.item.itemKey?.fill(0); }
  items.clear();
  list = null; loadingList = null; seqs = null; dues = null;
  changed();
}

/** At sign-out: what this browser keeps over locks (the rosters' seq, the pinned contacts) goes too. */
export function forgetShareDevice(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(SEQ) || k?.startsWith(DUE)) localStorage.removeItem(k); }
  } catch { /* storage off */ }
  seqs = null; dues = null;
  forgetDeviceContacts();
}
