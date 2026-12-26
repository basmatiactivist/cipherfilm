// A new key for a shared album (docs/SHARING.md section 3.8), run by the owner's device when the server says one is due
// (needs_rotation: a link revoked, a member removed or gone): a new random K_S', every photo's key wrapped under it,
// a new grant for every remaining member, a new wrapped key for every link, the name and the owner's copy again, and a
// new roster, all swapped in at once by the commit. Whoever had the old key can open nothing new with it.
//
// The members' new grants are sealed to the X-Wing key of their identity statement, which must verify under the
// signing key whose fingerprint the owner signed into the roster: nobody the owner didn't add gets the key, and the
// server can't swap anyone's key. Someone the server lists whom the roster doesn't name stops the rotation.
//
// Every link gets the new key under its own K_L, which the owner's copy holds next to f (f || K_L under the master
// key; the password itself is kept nowhere), so links with a password come along without asking. Only the first,
// 73-byte owner copy of a link with a password has no K_L: such a link is revoked first, and the caller is told how
// many (docs/SHARING.md section 4.3).
import { api, ApiError } from "../api";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { fingerprint, identityPayload, SIGN_LABEL, verify, wipeSigningKeys, type SigningKeys } from "../crypto/sign";
import {
  decryptShareName, encryptShareName, hash32, MAX_EPOCH, newShareKey, openOwnShareKey, sealGrant, unwrapShareItemKey, wrapOwnShareKey,
  wrapShareItemKey, type Roster,
} from "../crypto/share";
import { LINK_OWNER_COPY_LEN, openLinkOwnerKeys, wrapLinkKey } from "../crypto/link";
import { mem } from "../state";
import { loadShares, nextRoster, ownRoster, signingKeysReady, signRoster, type ShareMemberOut, type ShareOut } from "./linkowner";

const ROTATE_BATCH = 2000; // the server's limit per PUT …/rotate/items

/** What the driver needs from the server; a stand-in in tests. */
export interface RotateApi {
  share(id: string): Promise<ShareOut | undefined>;
  items(id: string): Promise<{ id: string; key_wrap: string }[]>;
  start(id: string, epoch: number): Promise<void>;
  putItems(id: string, epoch: number, items: { id: string; key_wrap: string }[]): Promise<void>;
  commit(id: string, body: unknown): Promise<{ missing?: string[] }>;
  revokeLink(id: string, linkId: string, body: unknown): Promise<void>;
}

export const serverApi: RotateApi = {
  share: async (id) => (await loadShares()).find((x) => x.id === id && x.state === "owner"),
  async items(id) {
    const out: { id: string; key_wrap: string }[] = [];
    let after = "";
    for (let i = 0; i < 10_000; i++) {
      const r = await api<{ items: { id: string; key_wrap: string }[]; next: string }>("GET", `/api/shares/${id}/items${after ? `?after=${encodeURIComponent(after)}` : ""}`);
      out.push(...r.items);
      if (!r.next || r.next === after) break;
      after = r.next;
    }
    return out;
  },
  start: async (id, epoch) => { await api("POST", `/api/shares/${id}/rotate`, { epoch }); },
  putItems: async (id, epoch, items) => { await api("PUT", `/api/shares/${id}/rotate/items`, { epoch, items }); },
  async commit(id, body) {
    try {
      await api("POST", `/api/shares/${id}/rotate/commit`, body);
      return {};
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === "missing" && Array.isArray(e.body?.missing)) return { missing: e.body.missing };
      throw e;
    }
  },
  revokeLink: async (id, linkId, body) => { await api("DELETE", `/api/shares/${id}/links/${linkId}`, body); },
};

export class RotationError extends Error {}

/** The member's X-Wing key, from an identity statement that verifies under the key the roster's fingerprint names. */
export function memberKemKey(s: Sodium, m: ShareMemberOut, rosterFp: Uint8Array): Uint8Array {
  const sp = unb64(s, m.sig_pubkey);
  if (!s.memcmp(fingerprint(s, sp), rosterFp)) throw new RotationError(`The sharing key of ${m.email} changed. Compare safety codes with them first.`);
  const kem = unb64(s, m.kem_pubkey);
  if (!verify(s, sp, SIGN_LABEL.identity, identityPayload(m.user_id, m.email, sp, unb64(s, m.pubkey), kem), unb64(s, m.identity_sig))) {
    throw new RotationError(`The keys of ${m.email} couldn't be verified.`);
  }
  return kem;
}

/** Whether an owner copy is the f || K_L form (105 bytes); the length alone tells, nothing is opened. */
const hasLinkKey = (s: Sodium, ownerCopy: string): boolean => {
  try { return unb64(s, ownerCopy).length === LINK_OWNER_COPY_LEN; } catch { return false; }
};

/** One go at the new key; throws "again" when the share changed under it (the caller starts over). */
async function once(s: Sodium, keys: SigningKeys, master: Uint8Array, ownerId: string, id: string, io: RotateApi): Promise<{ droppedLinks: number }> {
  let sh = await io.share(id);
  if (!sh) throw new RotationError("This album isn't shared any more.");
  if (!sh.needs_rotation && !sh.next_epoch) return { droppedLinks: 0 };
  let prev = ownRoster(s, keys, sh, ownerId);
  // every link's owner copy holds its K_L (f || K_L), so links with a password come along too. Only the first,
  // 73-byte form of a link with a password (f alone) can't: such a link is revoked first, with its own roster.
  let dropped = 0;
  for (const l of (sh.links ?? []).filter((x) => x.has_password && !hasLinkKey(s, x.owner_copy))) {
    const next = nextRoster(prev, { links: prev.links.filter((x) => x.linkId !== l.id) });
    await io.revokeLink(id, l.id, signRoster(s, keys, next));
    prev = next;
    dropped++;
  }
  if (dropped) {
    sh = await io.share(id);
    if (!sh) throw new RotationError("This album isn't shared any more.");
    prev = ownRoster(s, keys, sh, ownerId);
  }
  const epoch = sh.epoch + 1;
  if (epoch > MAX_EPOCH) throw new RotationError("This album can't get a new key any more.");
  const oldKey = openOwnShareKey(s, unb64(s, sh.key), master, id, sh.epoch);
  const newKey = newShareKey(s);
  try {
    // the members: the roster's entries the server still lists; anyone listed but not signed stops it
    const listed = new Map(sh.members.map((m) => [m.user_id, m]));
    const signed = new Set(prev.members.map((m) => m.userId));
    if ([...listed.keys()].some((u) => !signed.has(u))) throw new RotationError("The server lists someone in this album you didn't add. Nothing was changed.");
    const grants: Record<string, string> = {};
    const members: Roster["members"] = [];
    for (const m of prev.members) {
      const out = listed.get(m.userId);
      if (!out) continue; // left or removed: no new key
      const grant = sealGrant(s, newKey, memberKemKey(s, out, m.fp), id, m.userId, epoch);
      grants[m.userId] = b64(s, grant);
      members.push({ ...m, grantHash: hash32(s, grant) });
    }
    const links: Record<string, string> = {};
    const rlinks: Roster["links"] = [];
    for (const l of sh.links ?? []) {
      const entry = prev.links.find((x) => x.linkId === l.id);
      if (!entry || entry.hasPassword !== l.has_password) throw new RotationError("The links of this album changed meanwhile. Try again.");
      let ks: { f: Uint8Array; linkKey: Uint8Array };
      try {
        ks = openLinkOwnerKeys(s, unb64(s, l.owner_copy), master, l.id, l.has_password);
      } catch {
        throw new RotationError("A link of this album couldn't be opened with your key. Revoke it, then try again.");
      }
      const wrapped = wrapLinkKey(s, newKey, ks.linkKey, l.id, epoch);
      s.memzero(ks.f); s.memzero(ks.linkKey);
      links[l.id] = b64(s, wrapped);
      rlinks.push({ ...entry, keyHash: hash32(s, wrapped) });
    }
    const name = decryptShareName(s, unb64(s, sh.name_enc), oldKey, id, sh.epoch);
    const nameEnc = encryptShareName(s, name, newKey, id, epoch);

    await io.start(id, epoch);
    const rewrap = (rows: { id: string; key_wrap: string }[]) => rows.map((r) => {
      const k = unwrapShareItemKey(s, unb64(s, r.key_wrap), oldKey, id, sh!.epoch, r.id);
      try {
        return { id: r.id, key_wrap: b64(s, wrapShareItemKey(s, k, newKey, id, epoch, r.id)) };
      } finally {
        s.memzero(k);
      }
    });
    const send = async (rows: { id: string; key_wrap: string }[]) => {
      for (let i = 0; i < rows.length; i += ROTATE_BATCH) await io.putItems(id, epoch, rewrap(rows.slice(i, i + ROTATE_BATCH)));
    };
    await send(await io.items(id));
    const body = {
      epoch, name_enc: b64(s, nameEnc), owner_wrap: b64(s, wrapOwnShareKey(s, newKey, master, id, epoch)), grants, links,
      ...signRoster(s, keys, { ...nextRoster(prev, { members, links: rlinks }), epoch, nameHash: hash32(s, nameEnc) }),
    };
    // photos added under the old key meanwhile: wrapped too, then the commit again
    for (let round = 0; round < 5; round++) {
      const r = await io.commit(id, body);
      if (!r.missing) return { droppedLinks: dropped };
      const want = new Set(r.missing);
      const rows = (await io.items(id)).filter((x) => want.has(x.id));
      // rows the list doesn't show (a photo in the trash) can't be wrapped from here
      if (!rows.length) throw new RotationError("Some photos of this album couldn't get the new key. Try again later.");
      await send(rows);
    }
    throw new RotationError("The album kept changing. Try again in a moment.");
  } finally {
    s.memzero(oldKey);
    s.memzero(newKey);
  }
}

/** Gives the share a new key if one is due; returns how many links with a password had to go (only old owner copies). */
export async function rotateShare(id: string, io: RotateApi = serverApi): Promise<{ droppedLinks: number }> {
  const master = mem.masterKey, me = mem.me;
  if (!master || !me) throw new Error("Unlock your library first.");
  const s = await getSodium();
  const keys = await signingKeysReady(s, master, me);
  try {
    for (let tries = 0; ; tries++) {
      try {
        return await once(s, keys, master, me.user.id, id, io);
      } catch (e) {
        // the share changed under the rotation (a roster or members changed meanwhile): once more from the start
        const again = e instanceof ApiError && e.status === 409 && (e.code === "roster_seq" || e.code === "members_changed" || e.code === "epoch_changed");
        if (!again || tries >= 2) throw e;
      }
    }
  } finally {
    wipeSigningKeys(s, keys);
  }
}
