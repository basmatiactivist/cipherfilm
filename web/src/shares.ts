// Shared albums on the web (docs/SHARING.md §3, §7.2): the list of shares this account owns or is invited to or a
// member of (GET /api/shares), each checked as §2.7 says before anything of it is shown, the photos of each (a
// ListSync per share, kept current with ?since, whole again at a new epoch), and what the owner and the members do:
// invite, accept, decline, leave, remove, change a role, rename, stop sharing, add and take out photos, and the new
// epoch (key rotation) after someone lost access. Shared by the album screens (share/ui.tsx), the library and the link
// management of WP5 (the roster helpers at the end).
//
// Everything here holds keys (each share's K_S, the photos' keys): it goes at every lock and sign-out (forgetShares).
// What this browser keeps over locks: the highest roster seq it saw per share (ids and numbers only, under a name from
// the account's own fingerprint), so a server can't roll a roster back on it; deleted at sign-out (forgetShareDevice).
import { api, ApiError } from "./api";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import {
  checkRoster, decryptShareName, decryptSharedMeta, encodeRoster, encryptShareName, encryptSharedMeta, hash32,
  MAX_EPOCH, newShareKey, openGrant, openOwnShareKey, origFor, ROLE, RosterError, sealGrant, sharedMetaOf, sharedNarrowed, sharedRewrite, unwrapShareItemKey,
  wrapOwnShareKey, wrapShareItemKey, type Role, type Roster, type RosterLink, type RosterMember, type ShareKind,
} from "./crypto/share";
import { FP_LEN, sign, SIGN_LABEL } from "./crypto/sign";
import { commentKey, wrapPrevCommentKey } from "./crypto/comment";
import { kemKeyPair } from "./crypto/sealed";
import { segmentCount } from "./crypto/file";
import { metaDigest, metaVersion } from "./crypto/metaVersion";
import { LINK_OWNER_COPY_LEN, wrapLinkKey } from "./crypto/link";
import { expired, keyDue, markedDue, parseDueMarks, type DueMarks } from "./crypto/rotationDue";
import type { Identity, PublicKeys } from "./crypto/contacts";
import { checkIdentityNow, deviceName, ensureContacts, forgetDeviceContacts, loadContacts, noteRosterSeqsInContacts, notedRosterSeq, pinContact } from "./contacts";
import { ownSigning } from "./sigkey";
import { byCapture, inBatches, isItemId, linkParts, metaWritten, motionPart, wellFormed, writable, type Item } from "./items";
import { linkMotion, motionGoesAlong } from "./motion/link";
import { editedInFile } from "./crypto/share";
import { kindOfMeta, type ItemMeta } from "./media";
import { mem } from "./state";
import { ListSync, type Page } from "./sync";
import { shareSource } from "./source";

// ---- what the server says ----

export interface RawMember extends PublicKeys { state: "invited" | "joined"; role: "view" | "add" }
export interface RawLink { id: string; expires_at: number; has_password: boolean; created_at: number; last_used_at: number; opens: number; wrong_recent: number; owner_copy: string }
export interface RawShare {
  id: string; kind: ShareKind; owner: PublicKeys; state: "owner" | "invited" | "joined"; role: "view" | "add"; can_add: boolean; frozen?: boolean;
  epoch: number; next_epoch: number | null; needs_rotation?: boolean; seq: number; rev: number; name_enc: string; key: string;
  roster: string; roster_sig: string; members: RawMember[]; links?: RawLink[]; item_count: number; created_at: number;
}
interface RawRow { id: string; kind: Item["kind"]; size: number; segment_count: number; has_thumb: boolean; has_preview: boolean; created_at: number; added_by: string; added_at: number; key_wrap: string; meta_enc: string; orig: boolean }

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

const need = () => {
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
function dueStore(s: Sodium): { name: string; m: DueMarks } {
  const name = DUE + deviceName(s);
  if (dues?.name === name) return dues;
  let text: string | null = null;
  try { text = localStorage.getItem(name); } catch { /* storage off */ }
  dues = { name, m: parseDueMarks(text) };
  return dues;
}
function saveDue(st: { name: string; m: DueMarks }, m: DueMarks) {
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
const nowSec = () => Math.floor(Date.now() / 1000);

// ---- loading and checking ----

let list: Share[] | null = null;
let listMaster: Uint8Array | null = null;
let supported: boolean | null = null;
/** each share's K_S of the epoch loaded, by share id; wiped at lock */
const keys = new Map<string, { epoch: number; key: Uint8Array }>();
let loadingList: Promise<Share[]> | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const f of listeners) f(); };
export function onShares(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }
/** The shares as last loaded (null before the first load). */
export const sharesNow = (): Share[] | null => list;
/** false: the server has no sharing (an older one); null: not known yet */
export const sharingSupported = (): boolean | null => supported;

const roleName = (r: Role | "owner"): Share["role"] => (r === "owner" ? "owner" : r === ROLE.add ? "add" : "view");

/** Opens one share as §2.7 says: the owner's key pinned (or this account's own), the roster's signature, seq, ids,
 *  epoch, own entry and grant, the name's hash; then K_S and the name. Throws for anything that fails. */
export function openShare(s: Sodium, raw: RawShare, ctx: { master: Uint8Array; self: string; selfEmail: string; kemSk: () => Uint8Array }): { share: Share; key: Uint8Array; pins: Identity[] } {
  const own = ownSigning(s);
  const pins: Identity[] = [];
  let ownerSig: Uint8Array;
  let ownerId: Identity | null = null, ownerCompared = false;
  if (raw.kind !== "album" && raw.kind !== "selection" && raw.kind !== "partner") throw new RosterError("format");
  if (raw.state === "owner") {
    if (raw.owner.user_id !== ctx.self) throw new RosterError("mismatch");
    ownerSig = own.keys.pk; // never the server's copy of it
  } else {
    const c = checkIdentityNow(s, raw.owner);
    if (!c) throw new RosterError("signature");
    if (c.state === "changed") throw new ChangedKey(c.id);
    if (c.state === "new") pins.push(c.id);
    ownerId = c.id; ownerCompared = c.compared;
    ownerSig = c.id.sigPubkey;
  }
  const checks = new Map(raw.members.filter((m) => m.user_id !== ctx.self).map((m) => [m.user_id, checkIdentityNow(s, m)]));
  const memberFps = new Map([...checks].map(([id, c]) => [id, c?.id.fp ?? new Uint8Array(FP_LEN)]));
  const grant = raw.state === "owner" ? undefined : unb64(s, raw.key);
  const nameEnc = unb64(s, raw.name_enc);
  const view = checkRoster(s, {
    roster: unb64(s, raw.roster), sig: unb64(s, raw.roster_sig), shareId: raw.id, ownerId: raw.owner.user_id, kind: raw.kind,
    epoch: raw.epoch, nameEnc, ownerSigPubkey: ownerSig, seenSeq: seenSeq(s, raw.id), self: { userId: ctx.self, fp: own.fp, grant }, memberFps,
  });
  const key = raw.state === "owner" ? openOwnShareKey(s, unb64(s, raw.key), ctx.master, raw.id, raw.epoch) : openGrant(s, grant!, ctx.kemSk(), raw.id, ctx.self, raw.epoch);
  let name: string;
  try { name = decryptShareName(s, nameEnc, key, raw.id, raw.epoch); } catch (e) { s.memzero(key); throw e; }
  noteSeq(s, raw.id, view.roster.seq);
  const members: Member[] = view.members.map((m) => {
    const self = m.userId === ctx.self;
    const srv = raw.members.find((x) => x.user_id === m.userId);
    const c = checks.get(m.userId) ?? null;
    let status: MemberStatus = m.status;
    if (!self && c?.state === "changed") status = "changed";
    // a person seen for the first time whose key is the one the owner signed: pinned now (§2.6)
    if (!self && c?.state === "new" && status === "ok") pins.push(c.id);
    return {
      userId: m.userId, role: m.role, status, self, id: self ? null : c?.id ?? null, compared: !!c?.compared,
      email: self ? ctx.selfEmail : c?.id.email ?? srv?.email ?? "a former member", state: srv ? srv.state : "left",
    };
  });
  const hint = !!raw.needs_rotation || !!raw.next_epoch;
  let due = false;
  if (raw.state === "owner") {
    // decided here, from this device's notes and the roster it signed against what the server lists (the server's
    // flag only adds to it); what it finds is noted, so the next roster at this epoch can't erase it
    const st = dueStore(s);
    const d = keyDue(st.m, { id: raw.id, kind: raw.kind, epoch: raw.epoch, hint, roster: view.roster, listedMembers: raw.members.map((m) => m.user_id), listedLinks: (raw.links ?? []).map((l) => l.id) }, nowSec());
    if (d.changed) saveDue(st, d.marks);
    due = d.due;
  }
  const share: Share = {
    id: raw.id, kind: raw.kind, state: raw.state, role: roleName(view.role), canAdd: mayAdd(raw, view.role !== ROLE.view),
    frozen: !!raw.frozen, epoch: raw.epoch, nextEpoch: raw.next_epoch ?? null, needsRotation: !!raw.needs_rotation, keyDue: due, seq: raw.seq,
    itemCount: raw.item_count, createdAt: raw.created_at, name, members, links: raw.links ?? [], unsigned: view.unsigned, raw, roster: view.roster,
    owner: { userId: raw.owner.user_id, email: raw.state === "owner" ? ctx.selfEmail : ownerId?.email ?? raw.owner.email, id: ownerId, compared: ownerCompared },
  };
  return { share, key, pins };
}

/** The owner's key isn't the one pinned: nothing with them until the two compare their safety code again. */
export class ChangedKey extends Error {
  constructor(public readonly id: Identity) { super(`${id.email}'s sharing key has changed. Compare your safety code with ${id.email} before you go on.`); }
}

/** Whether this account adds photos here: the server allows it, the signed role does, it is joined (or the owner's),
 *  and it isn't a shared library, which the owner's devices fill (partner.ts). The same rule as the phone's. */
export const mayAdd = (raw: Pick<RawShare, "can_add" | "state" | "kind">, signedMayAdd: boolean): boolean =>
  !!raw.can_add && signedMayAdd && raw.state !== "invited" && raw.kind !== "partner";

/** A share that failed its checks: only its plain facts, so it can be declined or left. */
function refused(s: Sodium, raw: RawShare, problem: Share["problem"], owner: Identity | null): Share {
  const keyDue = raw.state === "owner" && (!!raw.needs_rotation || !!raw.next_epoch || markedDue(dueStore(s).m, raw.id, raw.epoch));
  return {
    id: raw.id, kind: raw.kind, state: raw.state, role: raw.state === "owner" ? "owner" : "view", canAdd: false, frozen: !!raw.frozen,
    epoch: raw.epoch, nextEpoch: raw.next_epoch ?? null, needsRotation: !!raw.needs_rotation, keyDue, seq: raw.seq, itemCount: raw.item_count,
    createdAt: raw.created_at, name: "", members: [], links: raw.links ?? [], unsigned: [], problem, raw,
    owner: { userId: raw.owner.user_id, email: owner?.email ?? raw.owner.email, id: owner, compared: false },
  };
}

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
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) { supported = false; list = []; changed(); return []; }
      throw e;
    }
    supported = true;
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
    listMaster = master;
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

function keyOf(share: Share): Uint8Array {
  const k = keys.get(share.id);
  if (!k || k.epoch !== share.epoch || share.problem) throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
  return k.key;
}

// ---- the photos of a share ----

const items = new Map<string, { epoch: number; sync: ListSync<Item>; known: Map<string, { wrap: string; meta: string; item: Item }> }>();

function decryptRows(s: Sodium, share: Share, key: Uint8Array, known: Map<string, { wrap: string; meta: string; item: Item }>, raw: RawRow[]): Item[] {
  const self = mem.me!.user.id;
  const src = shareSource(share.id);
  return raw.map((x): Item => {
    const k = known.get(x.id);
    if (k && k.wrap === x.key_wrap && k.meta === x.meta_enc && k.item.has_thumb === x.has_thumb && k.item.has_preview === x.has_preview && k.item.size === x.size) return k.item;
    const it: Item = {
      id: x.id, kind: x.kind, size: x.size, segment_count: x.segment_count, created_at: x.created_at, has_thumb: !!x.has_thumb, has_preview: !!x.has_preview,
      src, addedBy: x.added_by, addedAt: x.added_at, noOriginal: !x.orig && x.added_by !== self, sharedOrig: !!x.orig,
    };
    try {
      if (!isItemId(x.id)) throw new Error("bad item id");
      it.base = metaDigest(x.meta_enc);
      it.itemKey = unwrapShareItemKey(s, unb64(s, x.key_wrap), key, share.id, share.epoch, x.id);
      it.meta = wellFormed(decryptSharedMeta(s, unb64(s, x.meta_enc), it.itemKey, share.id, x.id) as unknown as ItemMeta, x.created_at);
      if (it.meta.size !== it.size || it.segment_count !== segmentCount(it.meta.size)) throw new Error("size mismatch");
      it.kind = kindOfMeta(it.meta);
      known.set(x.id, { wrap: x.key_wrap, meta: x.meta_enc, item: it });
    } catch {
      it.broken = true;
    }
    return it;
  });
}

/** The share's photos as shown (owner and joined members), newest capture first: a motion photo's linked video is
 *  left out and kept for its photo (docs/MOTION.md). */
export async function loadShareItems(share: Share): Promise<Item[]> {
  return linkParts(await loadShareRows(share)).shown;
}

/** Every row of the share, linked videos too; only what changed is fetched after the first load. */
async function loadShareRows(share: Share): Promise<Item[]> {
  if (share.state === "invited" || share.problem) return [];
  const s = await getSodium();
  keyOf(share);
  let e = items.get(share.id);
  if (!e || e.epoch !== share.epoch) {
    e?.sync.forget();
    const known = new Map<string, { wrap: string; meta: string; item: Item }>();
    const epoch = share.epoch;
    // the key is looked up at each page, not kept: every load of the list opens K_S again and wipes the copy before
    const keyNow = () => {
      const k = keys.get(share.id);
      if (!k || k.epoch !== epoch) throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
      return k.key;
    };
    const sync = new ListSync<Item>({ path: `/api/shares/${share.id}/items`, get: (p) => api<Page>("GET", p), decrypt: (raw) => decryptRows(s, share, keyNow(), known, raw as RawRow[]), order: byCapture });
    e = { epoch: share.epoch, sync, known };
    items.set(share.id, e);
  }
  return [...(await e.sync.load()).items];
}

/** The photos as last loaded (no request). */
export const shareItemsNow = (id: string): Item[] | null => items.get(id)?.sync.current ?? null;

// ---- the roster the owner signs at every change ----

/** The roster after a change, from the one signed last: seq one up from the signed roster's and every mark kept
 *  (seqAbove; never the server's word for it), the members and links the server lists now (a member who left is in the last one until the next is
 *  signed), the change applied. Used by WP5 for links. */
export function nextRoster(share: Share, change: { members?: RosterMember[]; links?: RosterLink[]; nameEnc?: Uint8Array; epoch?: number } = {}, s?: Sodium): Roster {
  if (!share.roster || share.state !== "owner") throw new ShareError("Only the album's owner can change it.");
  const listed = new Set(share.raw.members.map((m) => m.user_id));
  const linked = new Set(share.links.map((l) => l.id));
  if (change.nameEnc && !s) throw new Error("sodium needed");
  return {
    ...share.roster,
    seq: seqAbove(share.id, share.roster.seq),
    epoch: change.epoch ?? share.epoch,
    nameHash: change.nameEnc ? hash32(s!, change.nameEnc) : share.roster.nameHash,
    members: change.members ?? share.roster.members.filter((m) => listed.has(m.userId)),
    links: change.links ?? share.roster.links.filter((l) => linked.has(l.linkId)),
  };
}

/** The roster's bytes and the owner's signature, as the requests carry them. */
export function signedRoster(s: Sodium, r: Roster): { roster: string; roster_sig: string } {
  const p = encodeRoster(r);
  return { roster: b64(s, p), roster_sig: b64(s, sign(s, ownSigning(s).keys, SIGN_LABEL.roster, p)) };
}

/** The share's K_S of its current epoch, for the owner's link management (WP5: wrapping it for a new link). */
export const shareKeyOf = (share: Share): Uint8Array => keyOf(share);

// ---- the owner ----

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Shares an album (the share's id is the album's): epoch 1, the name, no members, no links. Photos are added and
 *  people invited next. */
export async function createShare(album: { id: string; name: string }): Promise<Share> {
  const { master, self } = need();
  await ensureContacts(); // an owner has a contacts document from now on (where the roster seqs are noted too)
  const s = await getSodium();
  const k = newShareKey(s);
  try {
    const nameEnc = encryptShareName(s, album.name, k, album.id, 1);
    const roster: Roster = { shareId: album.id, ownerId: self, kind: "album", seq: seqAbove(album.id, 0), epoch: 1, nameHash: hash32(s, nameEnc), members: [], links: [] };
    await api("POST", "/api/shares", { id: album.id, kind: "album", name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, k, master, album.id, 1)), ...signedRoster(s, roster) });
  } finally {
    s.memzero(k);
  }
  const got = (await loadShares()).find((x) => x.id === album.id);
  if (!got || got.problem) throw new ShareError("The album was shared but couldn't be opened again. Reload the page.");
  return got;
}

/** Invites a person whose identity was checked and pinned (the UI showed the safety code first), with a role. */
export async function invite(share: Share, id: Identity, role: Role): Promise<void> {
  const s = await getSodium();
  if (share.raw.members.some((m) => m.user_id === id.userId)) throw new ShareError(`${id.email} is already in this album.`);
  const grant = sealGrant(s, keyOf(share), id.kemPubkey, share.id, id.userId, share.epoch);
  const r = nextRoster(share);
  const roster = { ...r, members: [...r.members, { userId: id.userId, fp: id.fp, grantHash: hash32(s, grant), role }] };
  await api("POST", `/api/shares/${share.id}/members`, { user_id: id.userId, grant: b64(s, grant), ...signedRoster(s, roster) });
  noteSeq(s, share.id, roster.seq);
  await loadShares();
}

/** The owner changes a member's role: a new roster, nothing else. */
export async function setRole(share: Share, userId: string, role: Role): Promise<void> {
  const s = await getSodium();
  const r = nextRoster(share);
  if (!r.members.some((m) => m.userId === userId)) throw new ShareError("This person is no longer in the album.");
  await api("PATCH", `/api/shares/${share.id}`, signedRoster(s, { ...r, members: r.members.map((m) => (m.userId === userId ? { ...m, role } : m)) }));
  noteSeq(s, share.id, r.seq);
  await loadShares();
}

/** The owner renames the album: the share's own name copy (the private album is renamed by the caller). */
export async function renameShare(share: Share, name: string): Promise<void> {
  const s = await getSodium();
  const nameEnc = encryptShareName(s, name, keyOf(share), share.id, share.epoch);
  const r = nextRoster(share, { nameEnc }, s);
  await api("PATCH", `/api/shares/${share.id}`, { name_enc: b64(s, nameEnc), ...signedRoster(s, r) });
  noteSeq(s, share.id, r.seq);
  await loadShares();
}

/** The owner removes a member (their photos leave the album with them), then makes the new key at once. The new key
 *  is noted as due before the removal goes (markKeyDue): it is made whatever the server says, and at the next unlock
 *  if it can't be made now. */
export async function removeMember(share: Share, userId: string, onProgress?: (done: number, total: number) => void): Promise<void> {
  const s = await getSodium();
  const r = nextRoster(share);
  markKeyDue(s, share.id, share.epoch);
  await api("DELETE", `/api/shares/${share.id}/members/${userId}`, signedRoster(s, { ...r, members: r.members.filter((m) => m.userId !== userId) }));
  noteSeq(s, share.id, r.seq);
  const now = (await loadShares()).find((x) => x.id === share.id);
  if (now && now.state === "owner" && !now.problem && now.keyDue) await rotate(now, onProgress);
}

/** Stops sharing: members lose the album, their photos stay in their libraries; the album stays private. */
export async function stopSharing(share: Share): Promise<void> {
  await api("DELETE", `/api/shares/${share.id}`);
  items.get(share.id)?.sync.forget();
  items.delete(share.id);
  await loadShares();
}

// ---- the members ----

/** Accepts an invitation that passed its checks: from now on the album's photos are listed for this account. */
export async function accept(share: Share): Promise<void> {
  if (share.problem || share.state !== "invited") throw new ShareError("This invitation couldn't be verified.");
  await ensureContacts(); // a member has a contacts document from now on (the owner's pin is in it)
  await api("POST", `/api/shares/${share.id}/accept`);
  await loadShares();
}

/** Declines an invitation or leaves the album (own photos leave it too); the owner's device makes the new key. */
export async function leave(share: Share): Promise<void> {
  await api("DELETE", `/api/shares/${share.id}/members/${need().self}`);
  items.get(share.id)?.sync.forget();
  items.delete(share.id);
  await loadShares();
}

// ---- a new epoch (§3.8) ----

/** The key a link's holders open K_S with, for a new epoch: from the owner's copy of the link (a password link's holds
 *  f ‖ K_L, so it comes along too; one without a password holds f, which K_L comes from). linkowner.ts's ownerLinkKey;
 *  a test can set another. */
export let linkKeyForEpoch: (s: Sodium, link: RawLink) => Promise<Uint8Array> = (s, link) => import("./share/linkowner").then((m) => m.ownerLinkKey(s, link));
export function setLinkKeyForEpoch(f: typeof linkKeyForEpoch) { linkKeyForEpoch = f; }

const ROTATE_BATCH = 2000;
const ADD_BATCH = 500;

/** Every row of the share with its wrap, for the new epoch: the owner's rotation list, which has the photos in the
 *  trash too (the album's list leaves them out, but they need the new key for a restore). */
async function rotationRows(shareId: string): Promise<{ id: string; key_wrap: string }[]> {
  const out: { id: string; key_wrap: string }[] = [];
  let after = "";
  for (let pages = 0; ; pages++) {
    if (pages > 10_000) throw new Error("The server's list doesn't end.");
    const r = await api<{ items: { id: string; key_wrap: string }[]; next: string }>("GET", `/api/shares/${shareId}/rotate/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    out.push(...r.items);
    if (!r.next || r.next <= after) return out;
    after = r.next;
  }
}

/** A link with a password whose owner copy holds f alone (73 bytes, made before the copy held K_L): it can't get the
 *  new key. */
const oldPasswordLink = (s: Sodium, l: RawLink): boolean => {
  if (!l.has_password) return false;
  try { return unb64(s, l.owner_copy).length !== LINK_OWNER_COPY_LEN; } catch { return true; }
};

/** The share changed under a rotation (a roster, the members or the epoch): it starts over from the share loaded again. */
const changedMeanwhile = (e: unknown) => e instanceof ApiError && e.status === 409 && (e.code === "roster_seq" || e.code === "members_changed" || e.code === "epoch_changed");
/** Another of the owner's devices started the new key after this one: it carries on, this one stops. */
const replaced = (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === "rotation_replaced";

/** What a rotation did besides the new key: older password links revoked, rows whose key couldn't be opened taken out. */
export interface Rotated { droppedLinks: number; droppedRows: number; replaced?: boolean }

/**
 * The new epoch, after someone lost access: a new random K_S, every photo's key wrapped under it (photos in the trash
 * too), a new grant for every remaining member (sealed to the key this account pinned for them, which must be the one
 * the owner signed), every link's key under its K_L from the owner's copy (with a password too), the name, the owner's
 * copy and a new roster, all swapped by the server in one transaction. Photos added under the old key meanwhile come
 * back as missing and are wrapped too. Members whose key isn't the one the owner signed stop it: remove them first.
 * A link with a password whose owner copy holds f alone (an older one, no K_L) is revoked first: droppedLinks counts them.
 * A row whose key doesn't open under the old K_S (a member's bad wrap) is taken out of the share, so it can't hold up
 * the new key: droppedRows counts them. Another of the owner's devices starting the new key meanwhile replaces this
 * rotation: the list is loaded again and this one stops (replaced), without an error.
 * The one rotation driver: removals (here), revoked album links (linkowner.ts) and pending ones at unlock use it.
 */
export async function rotate(share: Share, onProgress?: (done: number, total: number) => void): Promise<Rotated> {
  const done: Rotated = { droppedLinks: 0, droppedRows: 0 };
  let sh = share;
  for (let tries = 0; ; tries++) {
    try {
      await rotateOnce(sh, done, onProgress);
      break;
    } catch (e) {
      if (replaced(e)) { done.replaced = true; break; }
      if (!changedMeanwhile(e) || tries >= 2) throw e;
      const again = (await loadShares()).find((x) => x.id === share.id);
      if (!again || again.problem || again.state !== "owner") throw e;
      if (!again.keyDue) break; // another of the owner's devices made it meanwhile (the epoch went up)
      sh = again;
    }
  }
  await loadShares();
  if (done.droppedRows) console.warn(`Cipherfilm: ${done.droppedRows} photo(s) whose key couldn't be opened were taken out of a shared album at its new key.`);
  return done;
}

/** The new key for a share by its id, if one is due as this device decides (keyDue: a revoked album link, linkowner.ts). */
export async function rotateShareById(id: string, onProgress?: (done: number, total: number) => void): Promise<Rotated> {
  const sh = (await loadShares()).find((x) => x.id === id);
  if (!sh) throw new ShareError("This album isn't shared any more.");
  if (sh.problem || sh.state !== "owner") throw new ShareError("Only the album's owner can make its new key.");
  if (!sh.keyDue) return { droppedLinks: 0, droppedRows: 0 };
  return rotate(sh, onProgress);
}

async function rotateOnce(share: Share, done: Rotated, onProgress?: (done: number, total: number) => void): Promise<void> {
  const { master } = need();
  const s = await getSodium();
  if (share.state !== "owner" || !share.roster) throw new ShareError("Only the album's owner can make its new key.");
  // links with a password in the first owner-copy form go first, each with its own roster; so do links whose signed
  // expiry has passed that the server still lists (their holders lost access: they never get the new key)
  const signedExpired = (l: RawLink) => { const e = share.roster!.links.find((x) => x.linkId === l.id); return !!e && expired(e.expiresAt, nowSec()); };
  for (const l of share.links.filter((x) => oldPasswordLink(s, x) || signedExpired(x))) {
    const r = nextRoster(share);
    const olderForm = oldPasswordLink(s, l) && !signedExpired(l);
    await api("DELETE", `/api/shares/${share.id}/links/${l.id}`, signedRoster(s, { ...r, links: r.links.filter((x) => x.linkId !== l.id) }));
    noteSeq(s, share.id, r.seq);
    if (olderForm) done.droppedLinks++;
    const again = (await loadShares()).find((x) => x.id === share.id);
    if (!again || again.problem || again.state !== "owner") throw new ShareError("This album isn't shared any more.");
    share = again;
  }
  keyOf(share);
  const next = share.epoch + 1;
  if (next > MAX_EPOCH) throw new ShareError("This album can't get a new key any more.");
  // every member the server lists now gets a grant, sealed to the key the owner signed for them before
  const grantees = share.raw.members.map((m) => {
    const c = checkIdentityNow(s, m);
    const rm = share.roster!.members.find((x) => x.userId === m.user_id);
    if (!rm) throw new ShareError("The server lists someone in this album you didn't add. Nothing was changed.");
    if (!c || c.state === "changed" || !s.memcmp(rm.fp, c.id.fp)) {
      throw new ShareError(`${c?.id.email ?? m.email}'s sharing key isn't the one you shared with. Remove them from the album, then invite them again.`);
    }
    return { id: c.id, rm };
  });
  // every link the server lists must be one the owner signed, as signed (expiry, password)
  const signedLinks = share.links.map((l) => {
    const entry = share.roster!.links.find((x) => x.linkId === l.id);
    if (!entry || entry.hasPassword !== l.has_password || entry.expiresAt !== l.expires_at) throw new ShareError("The links of this album aren't the ones you made. Nothing was changed.");
    // an expired link never gets the new key (revoked above; one that expired just now: next time)
    if (expired(entry.expiresAt, nowSec())) throw new ShareError("A link of this album expired just now. Try again.");
    return { l, entry };
  });
  // the links' keys first: one that can't be opened stops the rotation before anything is sent
  const linkKeys = new Map<string, Uint8Array>();
  // a copy: a list load meanwhile (live updates) wipes the stored key, and this one is needed until the commit
  const old = keyOf(share).slice();
  const k2 = newShareKey(s);
  try {
    for (const { l } of signedLinks) {
      try { linkKeys.set(l.id, await linkKeyForEpoch(s, l)); } catch (e) {
        throw e instanceof Error && e.message ? e : new ShareError("A link of this album couldn't be opened with your key. Revoke it, then try again.");
      }
    }
    const started = await api<{ rotation?: string }>("POST", `/api/shares/${share.id}/rotate`, { epoch: next });
    const rotation = started?.rotation;
    if (!rotation || !isItemId(rotation)) throw new ShareError("The server didn't start the album's new key. Try again in a moment.");
    // a row whose key doesn't open under the old K_S (the server only checks a wrap's length, so a member with "add"
    // can send a bad one) would stop every new key: it is taken out of the share (the owner may take out any row)
    const rewrap = async (rows: { id: string; key_wrap: string }[]) => {
      const out: { id: string; key_wrap: string }[] = [];
      for (const x of rows) {
        let ik: Uint8Array;
        try { ik = unwrapShareItemKey(s, unb64(s, x.key_wrap), old, share.id, share.epoch, x.id); } catch {
          if (!isItemId(x.id)) throw new ShareError("The server's list of this album's photos isn't valid. Nothing was changed.");
          await api("DELETE", `/api/shares/${share.id}/items/${x.id}`).catch((e) => { if (!(e instanceof ApiError && e.status === 404)) throw e; });
          done.droppedRows++;
          continue;
        }
        try { out.push({ id: x.id, key_wrap: b64(s, wrapShareItemKey(s, ik, k2, share.id, next, x.id)) }); } finally { s.memzero(ik); }
      }
      return out;
    };
    const send = async (rows: { id: string; key_wrap: string }[], sent: number, total: number) => {
      for (let i = 0; i < rows.length; i += ROTATE_BATCH) {
        const items = await rewrap(rows.slice(i, i + ROTATE_BATCH));
        if (items.length) await api("PUT", `/api/shares/${share.id}/rotate/items`, { epoch: next, rotation, items });
        onProgress?.(Math.min(total, sent + i + ROTATE_BATCH), total);
      }
    };
    const rows = await rotationRows(share.id);
    onProgress?.(0, rows.length);
    await send(rows, 0, rows.length);
    const nameEnc = encryptShareName(s, share.name, k2, share.id, next);
    const grants: Record<string, string> = {};
    const members: RosterMember[] = grantees.map(({ id, rm }) => {
      const g = sealGrant(s, k2, id.kemPubkey, share.id, id.userId, next);
      grants[id.userId] = b64(s, g);
      return { ...rm, grantHash: hash32(s, g) };
    });
    const links: Record<string, string> = {};
    const rlinks: RosterLink[] = signedLinks.map(({ l, entry }) => {
      const w = wrapLinkKey(s, k2, linkKeys.get(l.id)!, l.id, next);
      links[l.id] = b64(s, w);
      return { ...entry, keyHash: hash32(s, w) };
    });
    const roster = nextRoster(share, { epoch: next, nameEnc, members, links: rlinks }, s);
    // the comments written so far stay readable: the old epoch's comment key goes along under the new one (§18)
    const oldCk = commentKey(s, old, share.epoch), newCk = commentKey(s, k2, next);
    let prevWrap: string;
    try { prevWrap = b64(s, wrapPrevCommentKey(s, oldCk, newCk, share.id, share.epoch)); } finally { s.memzero(oldCk); s.memzero(newCk); }
    const body = {
      epoch: next, rotation, name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, k2, master, share.id, next)), grants, links,
      prev_wrap: prevWrap, ...signedRoster(s, roster),
    };
    let total = rows.length;
    for (let tries = 0; ; tries++) {
      try {
        await api("POST", `/api/shares/${share.id}/rotate/commit`, body);
        noteSeq(s, share.id, roster.seq);
        return;
      } catch (e) {
        // photos added under the old key while this ran: wrapped too, then the commit again
        const missing = e instanceof ApiError && e.status === 409 && Array.isArray(e.body?.missing) ? (e.body.missing as string[]) : null;
        if (!missing?.length || tries >= 5) throw e;
        const want = new Set(missing);
        const late = (await rotationRows(share.id)).filter((x) => want.has(x.id));
        if (!late.length) throw new ShareError("Some photos of this album couldn't get the new key. Try again in a moment.");
        await send(late, total, total + late.length);
        total += late.length;
      }
    }
  } finally {
    s.memzero(k2);
    s.memzero(old);
    for (const k of linkKeys.values()) s.memzero(k);
  }
}

/** The new epochs this account's shares wait for (a member left or was removed while this device was away, or an
 *  earlier one was interrupted), run one after another. Returns the albums it couldn't finish, with why. */
export async function runRotations(onProgress?: (share: Share, done: number, total: number) => void): Promise<{ share: Share; error: string }[]> {
  const failed: { share: Share; error: string }[] = [];
  for (const sh of (list ?? []).filter((x) => x.state === "owner" && !x.problem && x.keyDue)) {
    try { await rotate(sh, (d, t) => onProgress?.(sh, d, t)); } catch (e) { failed.push({ share: sh, error: e instanceof Error ? e.message : "Couldn't make the album's new key." }); }
  }
  return failed;
}

// ---- adding photos (§3.4, §3.6) ----

/** What happens to the photos picked for a shared album: each own, readable photo goes in with or without its
 *  original; a video whose file holds a place, without places, is the person's choice ("share" anyway or "leave" it
 *  out; "preview" shares only its still, for the repair that can't ask). Locked, stale, unreadable and other people's
 *  photos are skipped. */
export interface AddPlan { add: { it: Item; orig: 0 | 1 }[]; withoutOriginal: number; videosWithPlace: number; leftOut: Item[]; skipped: number;
  /** the linked videos of motion photos among `add` that go along (docs/MOTION.md, motion/link.ts motionGoesAlong):
   *  always with their original; one that would need asking or holds a place not included stays out, unasked */
  parts: { it: Item; orig: 1 }[] }

export function planAdd(list: Item[], places: boolean, videos: "share" | "leave" | "preview" = "leave"): AddPlan {
  const plan: AddPlan = { add: [], withoutOriginal: 0, videosWithPlace: 0, leftOut: [], skipped: 0, parts: [] };
  for (const it of list) {
    if (it.src || !writable(it) || it.trashed_at || it.meta!.locked === true) { plan.skipped++; continue; }
    const part = it.kind === "image" ? motionPart(it) : undefined;
    // never a video in the locked folder (linkMotion doesn't link one to an open photo; checked here once more)
    if (part && writable(part) && !part.src && !part.trashed_at && part.meta!.locked !== true && motionGoesAlong(it.meta, part.meta, places)) plan.parts.push({ it: part, orig: 1 });
    const o = origFor(it.meta!, places, it.kind);
    if (o === "ask") {
      plan.videosWithPlace++;
      if (videos === "leave") { plan.leftOut.push(it); continue; }
      plan.add.push({ it, orig: videos === "share" ? 1 : 0 });
      continue;
    }
    plan.add.push({ it, orig: o });
    if (o === 0) plan.withoutOriginal++;
  }
  return plan;
}

/** "Include places", remembered in this browser (off by default, §3.6). */
const PLACES = "cf-share-places";
export const placesDefault = (): boolean => { try { return localStorage.getItem(PLACES) === "1"; } catch { return false; } };
export const rememberPlaces = (on: boolean) => { try { on ? localStorage.setItem(PLACES, "1") : localStorage.removeItem(PLACES); } catch { /* storage off */ } };

/** Adds the account's own photos to a share as planned: each key wrapped under K_S, the shared copy of its metadata,
 *  whether members get the original. A new epoch meanwhile (409 epoch_changed): the share loads again, once more.
 *  A new key due (409 needs_rotation: someone lost access and still holds this one): the owner makes it first and
 *  goes on; a member is asked to try again once the owner's device has made it. */
export async function addPlanned(share: Share, plan: AddPlan, places: boolean): Promise<number> {
  if (!plan.add.length) return 0;
  if (!share.canAdd) throw new ShareError(share.frozen ? "Sharing is turned off on this server, so nothing can be added." : "You can view this album but not add to it.");
  const s = await getSodium();
  let sh = share;
  // the owner's album waits for its new key (someone lost access, decided here): it is made first, so nothing new
  // goes in under the key they still hold
  if (sh.state === "owner" && sh.keyDue) {
    await rotate(sh);
    const again = shareById(sh.id);
    if (!again || again.problem) throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
    if (again.keyDue) throw new KeyRenewing();
    sh = again;
  }
  for (let tries = 0; ; tries++) {
    const key = keyOf(sh);
    const rows = [...plan.add, ...(plan.parts ?? [])].map(({ it, orig }) => ({
      id: it.id, orig,
      key_wrap: b64(s, wrapShareItemKey(s, it.itemKey!, key, sh.id, sh.epoch, it.id)),
      meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(it.meta as unknown as Record<string, unknown>, places), it.itemKey!, sh.id, it.id)),
    }));
    try {
      for (let i = 0; i < rows.length; i += ADD_BATCH) await api("PUT", `/api/shares/${sh.id}/items`, { epoch: sh.epoch, items: rows.slice(i, i + ADD_BATCH) });
      break;
    } catch (e) {
      const due = e instanceof ApiError && e.status === 409 && e.code === "needs_rotation";
      if (due && (sh.state !== "owner" || tries >= 1)) throw new KeyRenewing();
      if (!due && !(e instanceof ApiError && e.status === 409 && e.code === "epoch_changed")) throw e;
      if (tries >= 1) throw e;
      let again = (await loadShares()).find((x) => x.id === sh.id);
      if (!again || again.problem) throw e;
      if (due && again.state === "owner" && again.keyDue) {
        await rotate(again);
        again = shareById(sh.id);
        if (!again || again.problem) throw e;
      }
      sh = again;
    }
  }
  return plan.add.length;
}

/** Photos can't go in while the album waits for its new key (someone lost access): not an error, a wait. */
export class KeyRenewing extends ShareError {
  constructor() { super("The album's key is being renewed after someone left. Try adding these photos again in a moment."); }
}

/** Takes a photo out of the share (never deletes it): the owner any, a member only their own. A motion photo's
 *  linked video in the share goes with it (docs/MOTION.md). */
export async function removeFromShare(share: Share, itemId: string): Promise<void> {
  const rows = shareItemsNow(share.id);
  const part = rows ? linkMotion(rows).parts.get(itemId) : undefined;
  await api("DELETE", `/api/shares/${share.id}/items/${itemId}`);
  if (part) await api("DELETE", `/api/shares/${share.id}/items/${part.id}`).catch(() => {});
}

// ---- keeping the shared copies of the metadata in step (§3.6, §9) ----

/** Writes the shared copy again from the item's (new) metadata (crypto/share.ts sharedRewrite). Only for a row that is
 *  this photo's own: the key the row's wrap opens to must be the photo's own item key. The server's `added_by` and its
 *  list of rows prove nothing: without this check a row it made up with an own photo's id would get that photo's
 *  private details sealed under a key the server chose (§3.6). Returns whether it wrote. */
async function rewriteShared(s: Sodium, share: Share, shared: Item, own: Item, prev: ItemMeta | undefined, meta: ItemMeta): Promise<boolean> {
  if (!own.itemKey || !shared.itemKey || shared.broken || own.src || !s.memcmp(shared.itemKey, own.itemKey)) return false;
  const r = sharedRewrite(meta as unknown as Record<string, unknown>, prev, shared.meta, !!shared.sharedOrig, kindOfMeta(meta));
  const enc = b64(s, encryptSharedMeta(s, r.meta, own.itemKey, share.id, shared.id));
  await api("PUT", `/api/shares/${share.id}/items/${shared.id}/meta`, { meta_enc: enc, base: shared.base, ...(r.lowerOrig ? { orig: 0 } : {}) });
  return true;
}

/** The shares whose photos this account can see. */
const open = () => (list ?? []).filter((x) => !x.problem && (x.state === "owner" || x.state === "joined"));
/** The account's own and joined shares that didn't pass their checks: no key here, but members there may still fetch
 *  the copies of this account's photos. */
const refusedOpen = () => (list ?? []).filter((x) => !!x.problem && (x.state === "owner" || x.state === "joined"));

/**
 * For a share that didn't pass its checks: the shared copies of own photos get only what takes something away
 * (crypto/share.ts sharedNarrowed: a place removed or moved leaves, a changed place or date takes the original away),
 * so an edit made while the share waits for a safety code comparison doesn't leave the old place or original with its
 * members. Without the share's key, a row counts as this photo's own only when its shared copy opens under the
 * photo's own item key (as on Android). `pick`: the own photo, its details before and now, for a row id.
 */
async function narrowRefused(s: Sodium, sh: Share, pick: (id: string) => { own: Item; prev: ItemMeta | undefined; meta: ItemMeta } | null): Promise<void> {
  const self = need().self;
  let after = "";
  for (let pages = 0; pages < 1000; pages++) {
    const r = await api<{ items?: RawRow[]; next?: string }>("GET", `/api/shares/${sh.id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    for (const x of r.items ?? []) {
      if (x.added_by !== self || !isItemId(x.id)) continue;
      const p = pick(x.id);
      if (!p?.own.itemKey || p.own.src) continue;
      try {
        const cur = decryptSharedMeta(s, unb64(s, x.meta_enc), p.own.itemKey, sh.id, x.id) as unknown as Record<string, unknown>;
        const n = sharedNarrowed(p.meta as unknown as Record<string, unknown>, p.prev, cur, !!x.orig, kindOfMeta(p.meta));
        if (!n) continue;
        await api("PUT", `/api/shares/${sh.id}/items/${x.id}/meta`, {
          meta_enc: b64(s, encryptSharedMeta(s, n.meta, p.own.itemKey, sh.id, x.id)), base: metaDigest(x.meta_enc), ...(n.lowerOrig ? { orig: 0 } : {}),
        });
      } catch { /* not this photo's own copy, or changed meanwhile: the next unlock */ }
    }
    if (!r.next || r.next === after) return;
    after = r.next;
  }
}

/** After an own photo's metadata was written here: every share holding it gets the new shared copy. */
export async function updateSharedCopies(it: Item, meta: ItemMeta): Promise<void> {
  if (it.src || !mem.me) return;
  const prev = it.meta; // the photo's details before this change (taken before any wait)
  const s = await getSodium();
  const self = mem.me.user.id;
  for (const sh of open()) {
    try {
      const rows = await loadShareRows(sh);
      const shared = rows.find((x) => x.id === it.id && x.addedBy === self && !x.broken);
      if (shared) await rewriteShared(s, sh, shared, it, prev, meta);
      // a changed date or place: the photo's video (its file still holds the old values) leaves the share
      const part = shared ? linkMotion(rows).parts.get(it.id) : undefined;
      if (part && part.addedBy === self && editedInFile(meta)) await api("DELETE", `/api/shares/${sh.id}/items/${part.id}`);
    } catch (e) { console.warn("Cipherfilm: a shared album's copy of a photo's details couldn't be updated:", e); }
  }
  for (const sh of refusedOpen()) {
    try { await narrowRefused(s, sh, (id) => (id === it.id ? { own: it, prev, meta } : null)); } catch (e) { console.warn("Cipherfilm: a shared album's copy of a photo's details couldn't be updated:", e); }
    // without the share's key, the photo's video is taken out by its id (a row that isn't there: nothing happens)
    const part = editedInFile(meta) ? motionPart(it) : undefined;
    if (part) await api("DELETE", `/api/shares/${sh.id}/items/${part.id}`).catch(() => {});
  }
}
let hooked = false;
const hookEdits = () => { if (!hooked) { hooked = true; metaWritten.add((it, meta) => { void updateSharedCopies(it, meta); }); } };

/**
 * Upkeep at unlock, in the background: the new epochs waiting; and the shared copies of own photos whose metadata is
 * behind the item's (an edit from an app of 2.15.0 or before, or one whose update didn't get through), each only for
 * a row whose key is the photo's own (rewriteShared).
 * Photos of an own shared album that aren't in the share (added by an app of 2.15.0 or before, §9) are never added
 * here: the album's list of photos comes from the server unauthenticated, so a server could name any photo of the
 * library. missingFromShare finds them, and the album screen offers to add them with the usual question.
 */
export async function upkeep(library: Item[], _albums: { id: string; itemIds: string[] }[] = [], onRotate?: (share: Share, done: number, total: number) => void): Promise<{ rotations: { share: Share; error: string }[] }> {
  const rotations = await runRotations(onRotate);
  const s = await getSodium();
  const self = need().self;
  const lib = new Map(library.map((i) => [i.id, i]));
  for (const sh of open()) {
    try {
      const shared = await loadShareRows(sh);
      for (const x of shared) {
        const own = x.addedBy === self ? lib.get(x.id) : undefined;
        if (own && writable(own) && !x.broken && metaVersion(own.meta) > metaVersion(x.meta)) await rewriteShared(s, sh, x, own, own.meta, own.meta!);
      }
    } catch (e) { console.warn("Cipherfilm: a shared album's upkeep didn't finish:", e); }
  }
  for (const sh of refusedOpen()) {
    try {
      await narrowRefused(s, sh, (id) => { const own = lib.get(id); return own && writable(own) ? { own, prev: own.meta, meta: own.meta! } : null; });
    } catch (e) { console.warn("Cipherfilm: a shared album's upkeep didn't finish:", e); }
  }
  return { rotations };
}

/** The own photos of an own shared album that aren't in the share (put in the album by an app of 2.15.0 or before):
 *  offered on the album screen, added only when the person says so (AddDialog). Archived ones are left out. */
/** A shared album's photos as this account sees them: without its own photos it moved into the locked folder (`locked`:
 *  the library's locked items, edit/folders.ts splitLocked), which show only in that folder (docs/EDITING.md). The
 *  move doesn't take them out of the share, so members still see them; this account just doesn't, outside the folder
 *  (as the Android app's withoutLocked). */
export function withoutLocked<T extends { id: string }>(shared: readonly T[], locked: readonly { id: string }[]): T[] {
  if (!locked.length) return [...shared];
  const ids = new Set(locked.map((i) => i.id));
  return shared.filter((x) => !ids.has(x.id));
}

export function missingFromShare(share: Share, album: { itemIds: string[] }, library: Item[], shared: Item[]): Item[] {
  if (share.state !== "owner" || share.problem || !share.canAdd) return [];
  const inShare = new Set(shared.map((x) => x.id));
  const lib = new Map(library.map((i) => [i.id, i]));
  return album.itemIds.filter((id) => !inShare.has(id)).map((id) => lib.get(id))
    .filter((i): i is Item => !!i && !i.src && writable(i) && !i.trashed_at && i.meta?.locked !== true && i.meta?.archived !== true);
}

// ---- lock and sign-out ----

/** Drops every share key, photo key and list (lock, sign-out). */
export function forgetShares(): void {
  for (const k of keys.values()) k.key.fill(0);
  keys.clear();
  for (const e of items.values()) { e.sync.forget(); for (const k of e.known.values()) k.item.itemKey?.fill(0); }
  items.clear();
  list = null; listMaster = null; loadingList = null; seqs = null; dues = null;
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

/** For tests and the album list: the master key the list was loaded with is still the one open. */
export const sharesCurrent = (): boolean => !!list && listMaster === mem.masterKey;
export { newId as newShareId, inBatches as shareBatches };
