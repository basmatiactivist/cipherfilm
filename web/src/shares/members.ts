// Shared albums (shares.ts): the roster the owner signs, and what the owner and the members do.
import { randomHex } from "../shared/ids";
import { api } from "../api";
import { b64, getSodium, type Sodium } from "../crypto/sodium";
import {
  encodeRoster, encryptShareName, hash32, newShareKey, sealGrant, wrapOwnShareKey, type Role, type Roster,
  type RosterLink, type RosterMember,
} from "../crypto/share";
import { sign, SIGN_LABEL } from "../crypto/sign";
import type { Identity } from "../crypto/contacts";
import { ensureContacts } from "../contacts";
import { ownSigning } from "../sigkey";
import { inBatches } from "../items";
import { rotate } from "./rotate";
import { items, loadShares, markKeyDue, need, noteSeq, seqAbove, type Share, ShareError, shareKeyOf } from "./store";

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

// ---- the owner ----

const newId = () => randomHex(16);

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
  const grant = sealGrant(s, shareKeyOf(share), id.kemPubkey, share.id, id.userId, share.epoch);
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

/** The owner renames the album: the share's own name copy (the private album is renamed by the caller). A new key
 *  due (someone lost access and still holds this one) is made first, so the new name never goes out under the key
 *  they hold; if it can't be made now, the rename waits. */
export async function renameShare(share: Share, name: string): Promise<void> {
  const s = await getSodium();
  if (share.state === "owner" && share.keyDue) {
    await rotate(share);
    const again = (await loadShares()).find((x) => x.id === share.id);
    if (!again || again.problem || again.state !== "owner") throw new ShareError("This shared album couldn't be opened. Reload the page and try again.");
    if (again.keyDue) throw new ShareError("The album's key is being renewed after someone left. Try renaming it again in a moment.");
    share = again;
  }
  const nameEnc = encryptShareName(s, name, shareKeyOf(share), share.id, share.epoch);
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


export { newId as newShareId, inBatches as shareBatches };
