// Partner sharing (docs/SHARING.md section 19): the owner's library, or the part chosen (from a date, only photos of
// chosen people), shared view only with one or a few accounts of the server, through a share of kind "partner" that
// the owner's devices keep filled. Shared with Android through @crypto/partner.
//
// Two things live here, both without any I/O:
// - The settings document: from which capture date, which people, whether places go along, and which share it is
//   for. Sealed under a subkey of the master key (only the owner's devices read it; the partner never sees which people
//   were chosen), stored as the per-account blob "partner", versioned like the contacts document so a server can't
//   roll it back on a device that saw a newer one.
// - The catch-up plan: what the owner's next unlocked session adds to the share and takes out of it, from the
//   library it holds and the rows the share has. It is the same answer every time for the same input (so running it
//   again changes nothing once the share is in step), bounded per run (the rest comes next time), and never shares
//   a photo in the locked folder, in the trash, archived, unfinished, unreadable or not the account's own.
import type { Sodium } from "./sodium";
import { CTX, subkey } from "./kdf";
import { open, seal } from "./wrap";
import { id16 } from "./sign";

export const PARTNER_LABEL = "blob/partner";
const PAD = 256;
/** People one partner share can be limited to (the people document's ids). */
export const MAX_PARTNER_PEOPLE = 50;
/** What one catch-up run adds and takes out at most; the rest follows at the next run. */
export const CATCH_UP_ADD = 2000;
export const CATCH_UP_REMOVE = 2000;

export interface PartnerSettings {
  /** goes up by one at every write; a device refuses a document older than one it saw */
  v: number;
  /** the partner share these settings are for: settings of another (an earlier partner share) are never used */
  s: string;
  /** photos taken from this moment on (ms since 1970, as capture_ts); 0: the whole library */
  since: number;
  /** only photos showing one of these people (ids from the people document); empty: everyone */
  people: string[];
  /** where each photo was taken goes along (otherwise as "Include places" off: no place, and no original that may
   *  hold one) */
  places: boolean;
}

const ID = /^[0-9a-f]{32}$/;
const PERSON = /^[A-Za-z0-9_-]{1,64}$/;

/** Checks a settings document strictly; anything else is refused as a whole. */
export function checkPartnerSettings(x: unknown): PartnerSettings {
  const d = x as Record<string, unknown>;
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("bad partner settings");
  const keys = Object.keys(d).sort().join(",");
  if (keys !== "people,places,s,since,v") throw new Error("bad partner settings");
  if (!Number.isSafeInteger(d.v) || (d.v as number) < 1) throw new Error("bad partner settings");
  if (typeof d.s !== "string" || !ID.test(d.s)) throw new Error("bad partner settings");
  if (!Number.isSafeInteger(d.since) || (d.since as number) < 0) throw new Error("bad partner settings");
  if (typeof d.places !== "boolean") throw new Error("bad partner settings");
  if (!Array.isArray(d.people) || d.people.length > MAX_PARTNER_PEOPLE || d.people.some((p) => typeof p !== "string" || !PERSON.test(p))) throw new Error("bad partner settings");
  if (new Set(d.people).size !== d.people.length) throw new Error("bad partner settings");
  return { v: d.v as number, s: d.s, since: d.since as number, people: [...(d.people as string[])], places: d.places };
}

const docKey = (s: Sodium, masterKey: Uint8Array) => subkey(s, masterKey, CTX.partner, 0);

/** wrap(sodium_pad(JSON, 256), KDF(masterKey, "PARTNERS", 0), "blob/partner", user_id) */
export function encryptPartnerSettings(s: Sodium, d: PartnerSettings, masterKey: Uint8Array, userId: string, nonce?: Uint8Array): Uint8Array {
  id16(userId);
  const doc = checkPartnerSettings(d);
  const k = docKey(s, masterKey);
  try {
    return seal(s, s.pad(s.from_string(JSON.stringify(doc)), PAD), k, PARTNER_LABEL, userId, nonce);
  } finally {
    s.memzero(k);
  }
}

/** Thrown for a document older than one this device saw: the server rolled it back. */
export class PartnerRollback extends Error {
  constructor(public readonly v: number, public readonly seen: number) { super(`partner settings ${v} older than ${seen}`); }
}

export function decryptPartnerSettings(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, userId: string, seenV: number): PartnerSettings {
  id16(userId);
  const k = docKey(s, masterKey);
  let d: PartnerSettings;
  try {
    d = checkPartnerSettings(JSON.parse(s.to_string(s.unpad(open(s, blob, k, PARTNER_LABEL, userId), PAD))));
  } finally {
    s.memzero(k);
  }
  if (d.v < seenV) throw new PartnerRollback(d.v, seenV);
  return d;
}

// ---- the catch-up plan ----

/** A photo of the owner's library as the plan needs it (web Item, Android library item). */
export interface PartnerCandidate {
  id: string;
  /** finished, readable, with its key wrapped by the owner's master key (one this device can vouch for) */
  ready: boolean;
  trashed: boolean;
  locked: boolean;
  archived: boolean;
  /** capture time, ms (capture_ts; the upload time where there is none) */
  capture: number;
  /** a motion photo's linked video (docs/MOTION.md): its photo's id. It follows that photo in and out of the share. */
  motionOf?: string;
  /** for such a video: it may go along with its photo under these settings (motion/link.ts motionGoesAlong: never
   *  when the photo's date or place was changed, only with its original, no place that isn't included) */
  goesAlong?: boolean;
}

/** A row of the partner share as the owner's device sees it. */
export interface PartnerRow {
  id: string;
  /** the row is this photo's own: its wrap opens to the photo's own item key. A row that isn't is taken out. */
  own: boolean;
  /** its shared copy of the metadata carries a place */
  place: boolean;
}

/** Whether a photo belongs in the partner share under these settings. `personItems`: the photos showing one of the
 *  chosen people, or null when they aren't known on this device yet (then nothing is wanted while people are chosen:
 *  never more than asked for). */
export function partnerWants(c: PartnerCandidate, st: Pick<PartnerSettings, "since" | "people">, personItems: ReadonlySet<string> | null): boolean {
  if (!c.ready || c.trashed || c.locked || c.archived) return false;
  if (st.since > 0 && !(c.capture >= st.since)) return false;
  if (st.people.length > 0 && !personItems?.has(c.id)) return false;
  return true;
}

export interface CatchUpPlan {
  /** to add, newest first, at most `limits.add` */
  add: string[];
  /** to take out (no longer wanted, gone from the library, or not the photo's own row), at most `limits.remove` */
  remove: string[];
  /** rows whose shared copy carries a place while places are off: written again without it (and without the
   *  original, as an add would decide) */
  narrow: string[];
  /** more is left than this run does: run again */
  more: boolean;
}

/**
 * What one run does. `library`: the owner's whole library as loaded now (the locked folder's items included, marked);
 * `rows`: the share's rows as listed for the owner (photos in the trash aren't listed). Rows of photos the library
 * doesn't have, or not wanted any more, are taken out; wanted photos without a row are added. Photos already in the
 * share stay (adding them again changes nothing). A photo removal takes priority over adding in the bounds: what the
 * owner no longer shares leaves first.
 */
export function planCatchUp(library: readonly PartnerCandidate[], rows: readonly PartnerRow[], st: PartnerSettings, personItems: ReadonlySet<string> | null,
  limits: { add: number; remove: number } = { add: CATCH_UP_ADD, remove: CATCH_UP_REMOVE }): CatchUpPlan {
  const byId = new Map(library.map((c) => [c.id, c]));
  const have = new Set<string>();
  const remove: string[] = [];
  const narrow: string[] = [];
  // people chosen but not known on this device (its face groups not ready): nothing is added, and rows go only for
  // what doesn't depend on the people (locked, archived, before the date, gone), so this device doesn't empty the share
  const peopleUnknown = st.people.length > 0 && !personItems;
  const photoKeeps = (c: PartnerCandidate) => (peopleUnknown ? partnerWants(c, { since: st.since, people: [] }, null) : partnerWants(c, st, personItems));
  // a motion photo's video goes and stays only with its photo (judged as the photo is: date, people), and only where
  // it may go along; its own state counts too (ready, not in the trash)
  const along = (c: PartnerCandidate, photoOk: (p: PartnerCandidate) => boolean) => {
    if (c.motionOf === undefined) return photoOk(c);
    const p = byId.get(c.motionOf);
    return !!c.goesAlong && !!p && p.motionOf === undefined && c.ready && !c.trashed && photoOk(p);
  };
  const keeps = (c: PartnerCandidate) => along(c, photoKeeps);
  const wants = (c: PartnerCandidate) => along(c, (p) => partnerWants(p, st, personItems));
  // the order of adds: newest photo first, each video right after its photo (so a bounded pass rarely splits them)
  const orderOf = (c: PartnerCandidate) => (c.motionOf !== undefined ? byId.get(c.motionOf) ?? c : c);
  for (const r of rows) {
    const c = byId.get(r.id);
    if (!r.own || !c || !keeps(c)) { remove.push(r.id); continue; }
    have.add(r.id);
    if (!st.places && r.place) narrow.push(r.id);
  }
  const want = peopleUnknown ? [] : library.filter((c) => !have.has(c.id) && wants(c))
    .sort((a, b) => {
      const pa = orderOf(a), pb = orderOf(b);
      return pb.capture - pa.capture || (pa.id < pb.id ? -1 : pa.id > pb.id ? 1 : 0) || (a.motionOf === undefined ? -1 : 1);
    });
  remove.sort();
  narrow.sort();
  return {
    add: want.slice(0, Math.max(0, limits.add)).map((c) => c.id),
    remove: remove.slice(0, Math.max(0, limits.remove)),
    narrow,
    more: want.length > limits.add || remove.length > limits.remove,
  };
}

/** The settings for a new partner share: the whole library, no people, places off. */
export const newPartnerSettings = (shareId: string, since = 0, people: string[] = [], places = false): PartnerSettings =>
  checkPartnerSettings({ v: 1, s: shareId, since, people, places });
