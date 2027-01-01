// Shared albums on the phone (docs/SHARING.md sections 2 and 3): the shares this account owns or is a member of, as
// GET /api/shares lists them, checked here before anything of them is shown, and the owner's and members' changes.
//
// Every load checks, per share (section 2.7): the owner's identity statement and the key pinned for them (contacts.ts;
// a changed key stops the share until the two verified it again), the roster the owner signed (the pinned
// key, no rollback below the seq this phone saw, ids, kind, epoch, this account's own entry with its fingerprint and
// the hash of the grant the server handed over, the name's hash), then opens the key: the owner's copy under the
// master key, a member's grant with the X-Wing key computed from it. Members shown are exactly the signed ones.
//
// Only the owner signs. Each change of theirs (invite, role, removal, rename, link, new epoch) is a new roster with
// seq above the roster's and every mark kept (seqAbove), built from the roster as checked here, with what the server
// still lists.
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import {
  checkRoster, decryptShareName, encodeRoster, encryptShareName, hash32, newShareKey, openGrant, openOwnShareKey, RosterError, ROLE,
  sealGrant, wrapOwnShareKey, type MemberStatus, type Role, type Roster, type RosterLink, type RosterMember, type ShareKind,
} from "@crypto/share";
import { sign, SIGN_LABEL } from "@crypto/sign";
import { kemKeyPair } from "@crypto/sealed";
import { accountKeyPair } from "@crypto/item";
import { versionStoreId } from "@crypto/metaVersion";
import { normEmail } from "@crypto/account";
import { Directory, File, Paths } from "expo-file-system";
import { api, ApiError } from "./api";
import { onOwnSignOut, onWipe } from "./session";
import { currentUnlock, type Unlock } from "./unlock";
import { ownSigning } from "./sigkey";
import { rosterSeqOf } from "@crypto/contacts";
import { anyLost, dropPassed, lostAccess, markedDue, parseDueMarks, type DueMarks } from "@crypto/rotationDue";
import { ensureContacts, loadContacts, notedRosterSeq, noteRosterSeqsInContacts, personOf, pinNew, type Identity, type Person, type PublicKeys } from "./contacts";
import type { ContactsDoc } from "@crypto/contacts";
import { t } from "./i18n";
import { sharePart } from "./motionParts";

// ---- what the server lists ----

export interface RawMember extends PublicKeys { state: "invited" | "joined"; role: "view" | "add" }
export interface RawLink { id: string; expires_at: number; has_password: boolean; created_at: number; last_used_at: number; opens: number; wrong_recent: number; owner_copy: string }
export interface RawShare {
  id: string; kind: ShareKind; owner: PublicKeys; state: "owner" | "invited" | "joined"; role: "view" | "add"; can_add: boolean; frozen?: boolean;
  epoch: number; next_epoch: number | null; needs_rotation?: boolean; seq: number; rev: number; name_enc: string; key: string;
  roster: string; roster_sig: string; members: RawMember[]; links?: RawLink[]; item_count: number; created_at: number;
}

// ---- what the phone shows ----

/** owner_changed: the owner's key isn't the one pinned (compare first); unverified: the share didn't check out */
export type ShareProblem = "owner_changed" | "unverified";

export interface MemberView {
  userId: string;
  email: string;
  /** "left": still in the signed roster, but the server no longer lists them (until the owner's next roster) */
  state: "invited" | "joined" | "left";
  role: "view" | "add";
  /** ok; left; unverified (their current key isn't the one the owner signed, or not the one pinned here) */
  status: MemberStatus;
  person: Person | null;
}

export interface LinkView { id: string; expiresAt: number; hasPassword: boolean; createdAt: number; lastUsedAt: number; opens: number; wrongRecent: number; ownerCopy: string }

export interface Share {
  id: string;
  kind: ShareKind;
  state: "owner" | "invited" | "joined";
  /** this account's part: "owner", or the role the owner signed for it */
  role: "owner" | "view" | "add";
  /** may add photos now (role, sharing on, the share may grow) */
  canAdd: boolean;
  /** the administrator turned sharing off for the server or the owner: readable, but it can't grow */
  frozen: boolean;
  epoch: number;
  /** the server's hint that a new key is due (needs_rotation) */
  needsRotation: boolean;
  /** the owner's album needs a new key (section 3.8), decided here: this phone removed or revoked someone, the signed
   *  roster names someone the server no longer lists, or a signed link expired (@crypto/rotationDue); or the hint */
  keyDue: boolean;
  name: string;
  ownerId: string;
  ownerEmail: string;
  owner: Person;
  members: MemberView[];
  links: LinkView[];
  itemCount: number;
  createdAt: number;
  problem?: ShareProblem;
  /** K_S, in memory while unlocked; absent when the share didn't check out */
  key?: Uint8Array;
  roster?: Roster;
  raw: RawShare;
}

const roleName = (r: Role): "view" | "add" => (r === ROLE.view ? "view" : "add");
export const roleOf = (n: "view" | "add"): Role => (n === "view" ? ROLE.view : ROLE.add);

/** Everything a load needs of this account, computed from the master key. */
export interface Ctx {
  s: Sodium;
  me: { id: string; email: string };
  master: Uint8Array;
  sigPk: Uint8Array;
  fp: Uint8Array;
  kemSk: () => Uint8Array;
  doc: ContactsDoc;
  seen: (shareId: string) => number;
  /** this phone's notes of a new key due (keyDueMarks) */
  due?: DueMarks;
}

/** One share as the server lists it, checked (section 2.7) and opened. Never throws: a share that doesn't check out
 *  comes back with its problem, without a key and without pins. `pins`: identities seen for the first time, to pin
 *  (TOFU), only once everything checked out: the owner, and each member the owner signed whose current key is the one
 *  signed (as the web's openShare). */
export function openShare(c: Ctx, raw: RawShare): { share: Share; pins: Identity[]; lost?: boolean } {
  const { s } = c;
  const mine = raw.state === "owner";
  const owner: Person = mine
    ? { identity: { userId: c.me.id, email: c.me.email, sigPubkey: c.sigPk, kemPubkey: new Uint8Array(0), fp: c.fp }, pin: "same", compared: true }
    : personOf(s, c.doc, raw.owner);
  const listed = new Map(raw.members.map((m) => [m.user_id, m]));
  const people = new Map(raw.members.map((m) => [m.user_id, personOf(s, c.doc, m)]));
  const hint = !!raw.needs_rotation || raw.next_epoch != null;
  const base: Share = {
    id: raw.id, kind: raw.kind, state: raw.state, role: mine ? "owner" : raw.role, canAdd: false, frozen: !!raw.frozen, epoch: raw.epoch,
    needsRotation: !!raw.needs_rotation, keyDue: mine && (hint || markedDue(c.due ?? {}, raw.id, raw.epoch)), name: "", ownerId: raw.owner.user_id, ownerEmail: mine ? c.me.email : owner.identity?.email ?? normEmail(raw.owner.email),
    owner, members: [], links: (raw.links ?? []).map(linkView), itemCount: raw.item_count, createdAt: raw.created_at, raw,
  };
  if (!mine && owner.pin === "changed") return { share: { ...base, problem: "owner_changed" }, pins: [] };
  if (!owner.identity || owner.pin === "bad") return { share: { ...base, problem: "unverified" }, pins: [] };
  try {
    const grant = mine ? undefined : unb64(s, raw.key);
    // the members' current, verified keys; one not the pinned key counts as unverified (an all-zero fingerprint)
    const fps = new Map<string, Uint8Array>();
    for (const [id, p] of people) fps.set(id, p.identity && p.pin !== "changed" ? p.identity.fp : new Uint8Array(32));
    const view = checkRoster(s, {
      roster: unb64(s, raw.roster), sig: unb64(s, raw.roster_sig), shareId: raw.id, ownerId: raw.owner.user_id, kind: raw.kind, epoch: raw.epoch,
      nameEnc: unb64(s, raw.name_enc), ownerSigPubkey: owner.identity.sigPubkey, seenSeq: c.seen(raw.id),
      self: { userId: c.me.id, fp: c.fp, grant }, memberFps: fps,
    });
    const key = mine ? openOwnShareKey(s, unb64(s, raw.key), c.master, raw.id, raw.epoch) : openGrant(s, grant!, c.kemSk(), raw.id, c.me.id, raw.epoch);
    let name: string;
    try { name = decryptShareName(s, unb64(s, raw.name_enc), key, raw.id, raw.epoch); } catch (e) { s.memzero(key); throw e; }
    const members: MemberView[] = view.members.map((m) => {
      const l = listed.get(m.userId);
      const p = people.get(m.userId) ?? null;
      const known = c.doc.c[m.userId]?.e;
      return {
        userId: m.userId, email: p?.identity?.email ?? (l ? normEmail(l.email) : known ?? ""),
        state: l ? l.state : "left", role: roleName(m.role), status: m.status, person: p,
      };
    });
    const role = view.role === "owner" ? "owner" : roleName(view.role);
    // a member's own role is the signed one (the server's word only narrows it); not before joining, and never to a
    // shared library, which the owner's devices fill (partnerSync.ts): the same rule as the web app's
    const canAdd = !!raw.can_add && (role === "owner" || role === "add") && raw.state !== "invited" && raw.kind !== "partner";
    // everything checked out: the people seen for the first time are pinned now, the owner and the signed members
    // whose key is the one the owner signed (never someone only the server lists, nor a key the roster doesn't name)
    const pins: Identity[] = [];
    if (!mine && owner.pin === "new") pins.push(owner.identity);
    for (const m of view.members) {
      const p = people.get(m.userId);
      if (m.userId !== c.me.id && m.status === "ok" && listed.has(m.userId) && p?.pin === "new" && p.identity) pins.push(p.identity);
    }
    // a new key due, decided here: the notes, and the roster this account signed against what the server lists (the
    // server's flag only adds to it); what is found is noted by the caller (loadShares), so the next roster at this
    // epoch can't erase it
    const lost = mine && (raw.kind === "album" || raw.kind === "partner") && anyLost(lostAccess(view.roster, { members: raw.members.map((m) => m.user_id), links: (raw.links ?? []).map((l) => l.id) }, Math.floor(Date.now() / 1000)));
    return { share: { ...base, keyDue: base.keyDue || lost, role, canAdd, name, members, key, roster: view.roster }, pins, lost };
  } catch (e) {
    if (!(e instanceof RosterError)) console.warn(`Cipherfilm: shared album ${raw.id} couldn't be opened`);
    return { share: { ...base, problem: "unverified" }, pins: [] };
  }
}

const linkView = (l: RawLink): LinkView => ({
  id: l.id, expiresAt: l.expires_at, hasPassword: !!l.has_password, createdAt: l.created_at, lastUsedAt: l.last_used_at,
  opens: l.opens, wrongRecent: l.wrong_recent, ownerCopy: l.owner_copy,
});

// ---- the highest roster seq this phone saw per share (no rollback) ----

const SEEN_DIR = () => new Directory(Paths.document, "cf-shares");
let seen: { owner: string; seqs: Record<string, number> } | null = null;

/** This account's name for what the phone keeps of it (computed from its keys here, never the server's word). */
export function storeId(s: Sodium, u: Unlock): string {
  const pair = accountKeyPair(s, unb64(s, u.me.wrapped_privkey), u.masterKey, normEmail(u.me.user.email));
  s.memzero(pair.sk);
  return versionStoreId(pair.pk);
}
function seenFor(s: Sodium, u: Unlock) {
  const owner = storeId(s, u);
  if (seen?.owner === owner) { dueFor(owner); return seen; }
  let seqs: Record<string, number> = {};
  try {
    const f = new File(SEEN_DIR(), `${owner}.json`);
    if (f.exists) {
      const x = JSON.parse(f.textSync());
      for (const [k, v] of Object.entries(x ?? {})) if (/^[0-9a-f]{32}$/.test(k) && typeof v === "number" && Number.isSafeInteger(v)) seqs[k] = v;
    }
  } catch { seqs = {}; }
  seen = { owner, seqs };
  dueFor(owner);
  return seen;
}
function noteSeen(list: { id: string; roster?: { seq: number } }[]) {
  // the account's own mark, in its contacts document: a new phone, or this one after sign-out, refuses an older roster
  const marks: Record<string, number> = {};
  for (const sh of list) { const q = sh.roster?.seq; if (q && q > notedRosterSeq(sh.id)) marks[sh.id] = q; }
  if (Object.keys(marks).length) noteRosterSeqsInContacts(marks).catch(() => { /* noted again at the next load */ });
  if (!seen) return;
  let changed = false;
  for (const sh of list) {
    const q = sh.roster?.seq;
    if (q && q > (seen.seqs[sh.id] ?? 0)) { seen.seqs[sh.id] = q; changed = true; }
  }
  if (!changed) return;
  try {
    SEEN_DIR().create({ intermediates: true, idempotent: true });
    new File(SEEN_DIR(), `${seen.owner}.json`).write(JSON.stringify(seen.seqs)).catch(() => {});
  } catch { /* this run only */ }
}
// ---- a new key due, noted on this phone (section 3.8, @crypto/rotationDue) ----

let due: { owner: string | null; m: DueMarks } = { owner: null, m: {} };
const dueFile = (owner: string) => new File(SEEN_DIR(), `${owner}.due.json`);
function dueFor(owner: string) {
  if (due.owner === owner) return;
  let m: DueMarks = {};
  try { const f = dueFile(owner); if (f.exists) m = parseDueMarks(f.textSync()); } catch { m = {}; }
  // notes made before this run's first list load (none normally) are kept with this account's
  const early = due.owner === null ? due.m : {};
  for (const [k, v] of Object.entries(early)) if ((m[k] ?? 0) < v) m[k] = v;
  due = { owner, m };
  if (Object.keys(early).length) writeDue();
}
function writeDue() {
  if (!due.owner) return;
  try {
    SEEN_DIR().create({ intermediates: true, idempotent: true });
    dueFile(due.owner).write(JSON.stringify(due.m)).catch(() => {});
  } catch { /* this run only */ }
}
/** This phone's notes: share id → the epoch whose key someone lost. */
export const keyDueMarks = (): DueMarks => due.m;
/** Notes that the album needs a new key after its epoch (the owner removes a member or revokes a link here, or a load
 *  found someone who lost access): noted before the request goes, kept until a list shows a higher epoch, so neither
 *  a server that keeps quiet about it nor an interrupted rotation leaves the album on the key someone still holds. */
export function markKeyDue(id: string, epoch: number) {
  if (markedDue(due.m, id, epoch)) return;
  due = { ...due, m: { ...due.m, [id]: epoch } };
  writeDue();
}
/** Drops the notes a checked owner's share is now above: only shares that checked out count (no problem, the roster
 *  verified at that epoch), never the epoch of one that didn't, which is the server's unchecked word. */
function dropOldDue(list: Pick<Share, "id" | "epoch" | "state" | "problem" | "roster">[]) {
  const d = dropPassed(due.m, list.filter((sh) => sh.state === "owner" && !sh.problem && !!sh.roster));
  if (d.changed) { due = { ...due, m: d.marks }; writeDue(); }
}

/** The seq the owner signs next: one above the roster's and above every mark this phone or the account keeps for the
 *  share (section 2.7), so no device of the account takes the new roster for a rollback, also after a restore put an
 *  older roster on the server. */
export function seqAbove(id: string, seq: number): number {
  return Math.max(seq, seen?.seqs[id] ?? 0, notedRosterSeq(id)) + 1;
}
/** The next seq for a change to a checked share of this owner. */
export const nextSeq = (sh: Pick<Share, "id" | "roster">): number => seqAbove(sh.id, sh.roster!.seq);
/** The owner's own change went through with this seq: an older roster from the server is a rollback from now on (the
 *  list loaded next could already be one). */
export function noteSigned(shareId: string, seq: number) { noteSeen([{ id: shareId, roster: { seq } }]); }
onOwnSignOut(() => { seen = null; due = { owner: null, m: {} }; try { const d = SEEN_DIR(); if (d.exists) d.delete(); } catch { /* best effort */ } });

// ---- loading ----

/** The server has no sharing (an older one): nothing is shown. */
const noSharing = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405);

/** Every share this account owns or is a member of, checked and opened. */
export async function loadShares(): Promise<Share[]> {
  const u = currentUnlock();
  const s = await getSodium();
  let raw: RawShare[];
  try {
    raw = (await api<{ shares?: RawShare[] }>("GET", "/api/shares")).shares ?? [];
  } catch (e) {
    if (noSharing(e)) return [];
    throw e;
  }
  u.check();
  const doc = await loadContacts();
  const { keys, fp } = ownSigning(s, u.masterKey);
  const st = seenFor(s, u);
  const kem: { sk: Uint8Array | null } = { sk: null };
  const c: Ctx = {
    s, me: { id: u.me.user.id, email: normEmail(u.me.user.email) }, master: u.masterKey, sigPk: keys.pk, fp,
    kemSk: () => (kem.sk ??= kemKeyPair(s, u.masterKey).sk), doc, seen: (id) => Math.max(st.seqs[id] ?? 0, rosterSeqOf(doc, id)), due: keyDueMarks(),
  };
  const pins: Identity[] = [];
  const list: Share[] = [];
  try {
    for (const r of raw) {
      const o = openShare(c, r);
      list.push(o.share);
      pins.push(...o.pins);
      if (o.lost) markKeyDue(r.id, r.epoch);
    }
  } finally {
    if (kem.sk) s.memzero(kem.sk);
  }
  u.check();
  noteSeen(list);
  dropOldDue(list);
  // the people seen for the first time are pinned (TOFU); a share they are in is shown as checked from now on
  if (pins.length) await pinNew(pins).catch(() => { /* pinned again at the next load */ });
  return list;
}

// share keys go at every lock: the lists that hold them are dropped with them (sharesStore.ts)
const held = new Set<Uint8Array>();
export function holdKey(k: Uint8Array) { held.add(k); }
onWipe(() => { for (const k of held) k.fill(0); held.clear(); });

// ---- the roster of a change ----

export class ShareNeedsCheck extends Error {
  constructor(public person: Person, public email: string) { super(t("{email}'s sharing key has changed. Verify encryption with {email} before you go on.", { email })); }
}

const sortById = <T>(a: T[], id: (x: T) => string) => [...a].sort((x, y) => (id(x) < id(y) ? -1 : id(x) > id(y) ? 1 : 0));

/** The members and links a new roster starts from: those of the checked roster that the server still lists. */
export function baseOf(sh: Share): { members: RosterMember[]; links: RosterLink[] } {
  if (!sh.roster) throw new Error(t("This shared album couldn't be verified."));
  const listed = new Set(sh.raw.members.map((m) => m.user_id));
  const links = new Set((sh.raw.links ?? []).map((l) => l.id));
  return { members: sh.roster.members.filter((m) => listed.has(m.userId)), links: sh.roster.links.filter((l) => links.has(l.linkId)) };
}

/** Signs a roster at the seq given (nextSeq: above the share's and every mark kept), with what the change gives. */
export function signRoster(s: Sodium, u: Unlock, sh: Pick<Share, "id" | "kind">, r: { seq: number; epoch: number; nameEnc: Uint8Array; members: RosterMember[]; links: RosterLink[] }): { roster: string; roster_sig: string } {
  u.check();
  const p = encodeRoster({ shareId: sh.id, ownerId: u.me.user.id, kind: sh.kind, seq: r.seq, epoch: r.epoch, nameHash: hash32(s, r.nameEnc), members: sortById(r.members, (m) => m.userId), links: sortById(r.links, (l) => l.linkId) });
  const { keys } = ownSigning(s, u.masterKey);
  return { roster: b64(s, p), roster_sig: b64(s, sign(s, keys, SIGN_LABEL.roster, p)) };
}

function owned(sh: Share): Uint8Array {
  if (sh.state !== "owner" || !sh.key || !sh.roster || sh.problem) throw new Error(t("This shared album couldn't be verified."));
  return sh.key;
}

/** The share as the server has it now (a change starts from the newest roster). */
export async function freshShare(id: string): Promise<Share> {
  const sh = (await loadShares()).find((x) => x.id === id);
  if (!sh) throw new Error(t("This shared album isn't there anymore."));
  return sh;
}

// ---- the owner's changes ----

/** Makes the share of an album (epoch 1, no members, no links), section 3.1. The album's photos are added after. */
export async function createShare(id: string, kind: ShareKind, name: string): Promise<void> {
  const u = currentUnlock();
  await ensureContacts(); // an owner has a contacts document from now on (where the roster seqs are noted too)
  const s = await getSodium();
  const key = newShareKey(s);
  try {
    const nameEnc = encryptShareName(s, name, key, id, 1);
    const r = signRoster(s, u, { id, kind }, { seq: seqAbove(id, 0), epoch: 1, nameEnc, members: [], links: [] });
    await api("POST", "/api/shares", { id, kind, name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, key, u.masterKey, id, 1)), ...r });
  } finally {
    s.memzero(key);
  }
}

export interface Found { keys: PublicKeys; person: Person }

/** Someone to invite, by e-mail (section 3.1): their keys and how this phone knows them. */
export async function lookupPerson(email: string): Promise<Found> {
  const e = normEmail(email);
  if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw new Error(t("Enter an e-mail address."));
  let keys: PublicKeys;
  try {
    keys = await api<PublicKeys>("GET", `/api/users/lookup?email=${encodeURIComponent(e)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) throw new Error(t("There's no account for this e-mail on this server, or that person needs to open Cipherfilm once on an updated app first."));
    throw err;
  }
  const s = await getSodium();
  const person = personOf(s, await loadContacts(), keys);
  if (!person.identity) throw new Error(t("This person's keys couldn't be verified."));
  return { keys, person };
}

/** Invites a person whose key is pinned (or seen for the first time: pinned now). A changed key stops here. */
export async function invite(shareId: string, f: Found, role: "view" | "add"): Promise<void> {
  const id = f.person.identity;
  if (!id) throw new Error(t("This person's keys couldn't be verified."));
  if (f.person.pin === "changed") throw new ShareNeedsCheck(f.person, id.email);
  const { pinPerson } = await import("./contacts");
  if (f.person.pin === "new") await pinPerson(id);
  const sh = await freshShare(shareId);
  if (sh.keyDue) throw new Error(t("The album's key is being renewed. Try again in a moment."));
  const key = owned(sh);
  const u = currentUnlock();
  const s = await getSodium();
  if (sh.raw.members.some((m) => m.user_id === id.userId)) throw new Error(t("{email} is already in this album.", { email: id.email }));
  const grant = sealGrant(s, key, id.kemPubkey, sh.id, id.userId, sh.epoch);
  const b = baseOf(sh);
  const members = [...b.members, { userId: id.userId, fp: id.fp, grantHash: hash32(s, grant), role: roleOf(role) }];
  const seq = nextSeq(sh);
  const r = signRoster(s, u, sh, { seq, epoch: sh.epoch, nameEnc: unb64(s, sh.raw.name_enc), members, links: b.links });
  try {
    await api("POST", `/api/shares/${sh.id}/members`, { user_id: id.userId, grant: b64(s, grant), ...r });
  } catch (e) {
    // someone this account blocked (server/safety.go): unblocked in Account › Sharing first
    if (e instanceof ApiError && e.status === 409 && e.code === "blocked") throw new Error(t("You blocked this person. Unblock them in Account › Sharing first."));
    throw e;
  }
  noteSigned(sh.id, seq);
}

/** A new roster with the same members and links, changed by f (a role, the name). */
async function patchRoster(shareId: string, f: (b: { members: RosterMember[]; links: RosterLink[] }) => void, newName?: string): Promise<void> {
  const sh = await freshShare(shareId);
  const key = owned(sh);
  const u = currentUnlock();
  const s = await getSodium();
  const b = baseOf(sh);
  f(b);
  const nameEnc = newName === undefined ? unb64(s, sh.raw.name_enc) : encryptShareName(s, newName, key, sh.id, sh.epoch);
  const seq = nextSeq(sh);
  const r = signRoster(s, u, sh, { seq, epoch: sh.epoch, nameEnc, members: b.members, links: b.links });
  await api("PATCH", `/api/shares/${sh.id}`, newName === undefined ? r : { name_enc: b64(s, nameEnc), ...r });
  noteSigned(sh.id, seq);
}

export const setRole = (shareId: string, userId: string, role: "view" | "add") =>
  patchRoster(shareId, (b) => { b.members = b.members.map((m) => (m.userId === userId ? { ...m, role: roleOf(role) } : m)); });

/** The share's own name copy (members see it); the private album is renamed by the caller (albums.ts). */
export const renameShare = (shareId: string, name: string) => patchRoster(shareId, () => {}, name.trim().slice(0, 100));

/** Removes a member, with the new roster (their photos leave with them); the new key follows (sharesUpkeep.ts rotate),
 *  noted as due before the removal goes: made whatever the server says, and at the next unlock if not now. */
export async function removeMember(shareId: string, userId: string): Promise<void> {
  const sh = await freshShare(shareId);
  owned(sh);
  const u = currentUnlock();
  const s = await getSodium();
  const b = baseOf(sh);
  const seq = nextSeq(sh);
  markKeyDue(sh.id, sh.epoch);
  const r = signRoster(s, u, sh, { seq, epoch: sh.epoch, nameEnc: unb64(s, sh.raw.name_enc), members: b.members.filter((m) => m.userId !== userId), links: b.links });
  await api("DELETE", `/api/shares/${sh.id}/members/${checkedId(userId)}`, r);
  noteSigned(sh.id, seq);
}

/** Stop sharing: members, their photos in it and the links go; the album stays the owner's, private. */
export const stopSharing = (shareId: string) => api("DELETE", `/api/shares/${checkedId(shareId)}`);

// ---- a member's changes ----

/** Accepts an invitation that checked out (only then does the server list its photos to this account). */
export async function accept(sh: Share): Promise<void> {
  if (sh.state !== "invited" || sh.problem || !sh.key) throw new Error(t("This invitation couldn't be verified."));
  await ensureContacts(); // a member has a contacts document from now on (the owner's pin is in it)
  await api("POST", `/api/shares/${checkedId(sh.id)}/accept`);
}

/** Declines an invitation, or leaves a shared album (this account's photos leave it too). */
export const leave = (sh: Pick<Share, "id">, myId: string) => api("DELETE", `/api/shares/${checkedId(sh.id)}/members/${checkedId(myId)}`);

// ---- photos ----

/** Takes a photo out of the share: the owner any, a member only their own (the server checks). Never deletes it. A
 *  motion photo's linked video in the share goes with it (docs/MOTION.md). */
export async function takeOut(shareId: string, itemId: string): Promise<void> {
  const part = sharePart(shareId, itemId);
  await api("DELETE", `/api/shares/${checkedId(shareId)}/items/${checkedId(itemId)}`);
  if (part) await api("DELETE", `/api/shares/${checkedId(shareId)}/items/${checkedId(part.id)}`).catch(() => {});
}

export function checkedId(id: string): string {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(t("This shared album couldn't be found."));
  return id;
}
