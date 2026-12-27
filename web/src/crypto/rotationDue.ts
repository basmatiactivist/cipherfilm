// When an album needs a new key (docs/SHARING.md section 3.8), decided by the owner's device from what it did and from
// the roster it signed, never from the server's word alone. Shared by the web (shares.ts) and Android
// (mobile/src/shares.ts).
//
// A new key is due for an album, at its epoch E, when someone who held E's key lost access:
//  - the owner removed a member or revoked an album link on this device: noted at once, before the request goes
//    (markDue), so a server that drops the request's effect on the new key, or an answer lost on the way, changes
//    nothing;
//  - an entry of the signed roster the server no longer lists (a member who left or was removed elsewhere, a link
//    revoked elsewhere or deleted when it expired): the server can stop listing them while it still serves them;
//  - a link the roster signed whose expiry has passed, also while the server still lists it.
// The last two are noted too when a load finds them, so the next roster the owner signs at the same epoch (which no
// longer names them) doesn't erase the reason. A note holds until the album's epoch is above it: an answer that says
// the new key went in doesn't clear it, only a list with the higher epoch does. The server's needs_rotation and
// next_epoch stay a hint on top (the honest server sets them for the same events, and for another device's removal).
import type { Roster } from "./share";

/** What of the signed roster has lost access, for a share as the server lists it now. */
export interface LostAccess {
  /** members the roster signed that the server no longer lists */
  members: string[];
  /** links the roster signed that the server no longer lists */
  links: string[];
  /** links the roster signed whose expiry has passed (listed or not) */
  expired: string[];
}

/** A link's expiry has passed (0: no expiry). `now` in seconds. */
export const expired = (expiresAt: number, now: number): boolean => expiresAt !== 0 && expiresAt <= now;

export function lostAccess(roster: Pick<Roster, "members" | "links">, listed: { members: Iterable<string>; links: Iterable<string> }, now: number): LostAccess {
  const m = new Set(listed.members), l = new Set(listed.links);
  return {
    members: roster.members.filter((x) => !m.has(x.userId)).map((x) => x.userId),
    links: roster.links.filter((x) => !l.has(x.linkId)).map((x) => x.linkId),
    expired: roster.links.filter((x) => expired(x.expiresAt, now)).map((x) => x.linkId),
  };
}

export const anyLost = (x: LostAccess): boolean => x.members.length + x.links.length + x.expired.length > 0;

/** The device's notes: share id → the epoch whose key someone lost. */
export type DueMarks = Record<string, number>;

/** A note is due while the share's epoch isn't above it. */
export const markedDue = (marks: DueMarks, id: string, epoch: number): boolean => (marks[id] ?? 0) >= epoch && epoch > 0;

/**
 * The notes with every one dropped that a checked share's epoch is above. Only shares whose roster, owner copy or
 * grant and name checked out at that epoch may be passed: the epoch of a share that failed its checks is the server's
 * unchecked word, and a made-up higher one must not erase the reason for a new key.
 */
export function dropPassed(marks: DueMarks, checked: Iterable<{ id: string; epoch: number }>): { marks: DueMarks; changed: boolean } {
  let next = marks, changed = false;
  for (const sh of checked) {
    if ((next[sh.id] ?? 0) > 0 && next[sh.id] < sh.epoch) {
      if (!changed) next = { ...next };
      delete next[sh.id];
      changed = true;
    }
  }
  return { marks: next, changed };
}

/** The notes as stored (JSON), only well-formed entries kept. */
export function parseDueMarks(text: string | null | undefined): DueMarks {
  const out: DueMarks = {};
  try {
    const v = JSON.parse(text ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k, n] of Object.entries(v)) if (/^[0-9a-f]{32}$/.test(k) && Number.isSafeInteger(n) && (n as number) > 0) out[k] = n as number;
    }
  } catch { /* none */ }
  return out;
}

/**
 * Whether the owner's album needs a new key now, and the notes after this look (a note made for what the load found,
 * an old one dropped once the epoch is above it). `hint`: the server's needs_rotation or next_epoch. Only for a share
 * that checked out at `sh.epoch` (see dropPassed).
 */
export function keyDue(
  marks: DueMarks, sh: { id: string; kind: string; epoch: number; hint: boolean; roster?: Pick<Roster, "members" | "links"> | null; listedMembers: Iterable<string>; listedLinks: Iterable<string> }, now: number,
): { due: boolean; marks: DueMarks; changed: boolean } {
  let { marks: next, changed } = dropPassed(marks, [sh]);
  // an album or a partner share (section 19) has members; a selection only links, whose holders the server cuts off
  if ((sh.kind !== "album" && sh.kind !== "partner") || !sh.roster) return { due: sh.hint, marks: next, changed };
  if (anyLost(lostAccess(sh.roster, { members: sh.listedMembers, links: sh.listedLinks }, now)) && !markedDue(next, sh.id, sh.epoch)) {
    next = { ...next, [sh.id]: sh.epoch };
    changed = true;
  }
  return { due: sh.hint || markedDue(next, sh.id, sh.epoch), marks: next, changed };
}
