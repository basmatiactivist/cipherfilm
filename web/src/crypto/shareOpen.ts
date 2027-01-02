// Opening one share as docs/SHARING.md section 2.7 says, the part both apps share (web/src/shares/open.ts,
// mobile/src/shares.ts): the plain facts checked, the roster's signature with the owner's key, its seq, ids, epoch and
// this account's own entry and grant, the members against their fingerprints, the name's hash; then the share key and
// the name. Which key is the owner's and which fingerprint each member has (pinned, checked, changed) is each app's
// own (its contacts), passed in. Nothing of the share is shown before this passed.
import { unb64, type Sodium } from "./sodium";
import { checkRoster, decryptShareName, openGrant, openOwnShareKey, RosterError, type RosterView } from "./share";
import type { RawShare } from "../shared/shareTypes";

export interface VerifyShareContext {
  /** this account: its user id and its own fingerprint (from the master key) */
  self: { userId: string; fp: Uint8Array };
  /** the owner's signing key: this account's own (from the master key, never the server's copy) when it owns the
   *  share, else the owner's checked one */
  ownerSigPubkey: Uint8Array;
  /** each listed member's fingerprint as this app trusts it (all zeros: none) */
  memberFps: Map<string, Uint8Array>;
  /** the highest roster seq seen for this share (no rollback) */
  seenSeq: number;
  master: Uint8Array;
  kemSk: () => Uint8Array;
}

/** Throws for anything that fails (RosterError for the roster's checks); the share key is wiped then. */
export function verifyShare(s: Sodium, raw: RawShare, c: VerifyShareContext): { view: RosterView; key: Uint8Array; name: string } {
  if (raw.kind !== "album" && raw.kind !== "selection" && raw.kind !== "partner") throw new RosterError("format");
  const mine = raw.state === "owner";
  // the server says this account owns it: then the owner id it lists must be this account's
  if (mine && raw.owner.user_id !== c.self.userId) throw new RosterError("mismatch");
  const grant = mine ? undefined : unb64(s, raw.key);
  const nameEnc = unb64(s, raw.name_enc);
  const view = checkRoster(s, {
    roster: unb64(s, raw.roster), sig: unb64(s, raw.roster_sig), shareId: raw.id, ownerId: raw.owner.user_id, kind: raw.kind,
    epoch: raw.epoch, nameEnc, ownerSigPubkey: c.ownerSigPubkey, seenSeq: c.seenSeq, self: { userId: c.self.userId, fp: c.self.fp, grant }, memberFps: c.memberFps,
  });
  const key = mine ? openOwnShareKey(s, unb64(s, raw.key), c.master, raw.id, raw.epoch) : openGrant(s, grant!, c.kemSk(), raw.id, c.self.userId, raw.epoch);
  let name: string;
  try { name = decryptShareName(s, nameEnc, key, raw.id, raw.epoch); } catch (e) { s.memzero(key); throw e; }
  return { view, key, name };
}

/** Whether this account adds photos here: the server allows it, the signed role does, it is joined (or the owner's),
 *  and it isn't a shared library, which the owner's devices fill (partner sync). */
export const mayAdd = (raw: Pick<RawShare, "can_add" | "state" | "kind">, signedMayAdd: boolean): boolean =>
  !!raw.can_add && signedMayAdd && raw.state !== "invited" && raw.kind !== "partner";
