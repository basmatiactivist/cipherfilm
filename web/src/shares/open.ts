// Shared albums (shares.ts): opening one share as docs/SHARING.md §2.7 says, before anything of it is shown.
import { unb64, type Sodium } from "../crypto/sodium";
import {
  checkRoster, decryptShareName, openGrant, openOwnShareKey, ROLE, RosterError, type Role,
} from "../crypto/share";
import { FP_LEN } from "../crypto/sign";
import { keyDue, markedDue } from "../crypto/rotationDue";
import type { Identity } from "../crypto/contacts";
import { checkIdentityNow } from "../contacts";
import { ownSigning } from "../sigkey";
import {
  dueStore, type Member, type MemberStatus, noteSeq, nowSec, type RawShare, saveDue, seenSeq, type Share,
} from "./store";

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
export function refused(s: Sodium, raw: RawShare, problem: Share["problem"], owner: Identity | null): Share {
  const keyDue = raw.state === "owner" && (!!raw.needs_rotation || !!raw.next_epoch || markedDue(dueStore(s).m, raw.id, raw.epoch));
  return {
    id: raw.id, kind: raw.kind, state: raw.state, role: raw.state === "owner" ? "owner" : "view", canAdd: false, frozen: !!raw.frozen,
    epoch: raw.epoch, nextEpoch: raw.next_epoch ?? null, needsRotation: !!raw.needs_rotation, keyDue, seq: raw.seq, itemCount: raw.item_count,
    createdAt: raw.created_at, name: "", members: [], links: raw.links ?? [], unsigned: [], problem, raw,
    owner: { userId: raw.owner.user_id, email: owner?.email ?? raw.owner.email, id: owner, compared: false },
  };
}
