import { beforeAll, describe, expect, it, vi } from "vitest";

// Shared albums on the phone (docs/SHARING.md sections 2.7, 3.2, 3.4, 3.6, 3.8, 4.2): the checks a share goes through
// before anything of it is shown (the accept flow), the rosters the owner signs for each change, the add plan
// (places off by default, originals withheld for items with a place, videos with a place ask), the rows and the
// shared metadata, the new epoch's grants and link keys, and the owner's link copy. Real crypto (libsodium.js); the
// server, the session and the files are stand-ins.
vi.mock("expo-file-system", () => {
  class Entry { exists = false; constructor(..._: unknown[]) {} create() {} delete() {} write() { return Promise.resolve(); } textSync() { return ""; } bytesSync() { return new Uint8Array(0); } }
  return { Directory: Entry, File: Entry, Paths: { document: "doc", cache: "cache" } };
});
vi.mock("./api", () => ({ api: async () => { throw new Error("no server here"); }, ApiError: class extends Error {}, server: () => "https://photos.example.test" }));
vi.mock("./session", () => ({ onWipe: () => {}, onOwnSignOut: () => {}, onSignOut: () => {}, session: () => ({}), passwordProof: async () => "", refreshMe: async () => null }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: { base64: () => "" } }));
vi.mock("./library", () => ({ thumbBytes: async () => new Uint8Array(0) }));
vi.mock("react-native", () => ({ Share: { share: async () => ({}) }, AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("./autolock", () => ({ away: (f: () => Promise<unknown>) => f() }));

import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { fingerprint, identityPayload, sign, signingKeys, SIGN_LABEL } from "@crypto/sign";
import { kemKeyPair } from "@crypto/sealed";
import { checkRoster, decodeRoster, decryptSharedMeta, encryptShareName, hash32, newShareKey, openGrant, ROLE, sealGrant, unwrapShareItemKey, wrapOwnShareKey, wrapShareItemKey } from "@crypto/share";
import { emptyContacts, markCompared, pin, verifyIdentity, type ContactsDoc, type PublicKeys } from "@crypto/contacts";
import { compareStep, personOf, verifyStatusOf } from "./contacts";
import { linkKey, linkKeyFrom, newLinkKdf, openLinkKey, openLinkOwnerKeys, wrapLinkKey, wrapLinkOwnerCopy } from "@crypto/link";
import { openShare, signRoster, baseOf, type Ctx, type RawShare } from "./shares";
import { albumPhotos, fileHasPlace, keepPicked, planAdd, shareRow } from "./shareAdd";
import { openShareItem, toItemMeta, type RawShareItem } from "./shareItems";
import { nextEpochParts, nextSharedMeta, unkeptLinksOf } from "./sharesUpkeep";
import { openOwnerCopy, wrapOwnerCopy } from "./linkOwnerCopy";
import { expiresAt, linkOrigin } from "./shareLinks";
import type { Unlock } from "./unlock";
import type { Item } from "./library";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const hexId = (n: number) => n.toString(16).padStart(32, "0");
const SHARE = "a".repeat(32);

interface Account { id: string; email: string; master: Uint8Array; keys: PublicKeys; sigPk: Uint8Array; fp: Uint8Array; unlock: Unlock }
function account(n: number, email: string): Account {
  const master = s.randombytes_buf(32);
  const sk = signingKeys(s, master);
  const kem = kemKeyPair(s, master);
  const x = s.crypto_scalarmult_base(s.randombytes_buf(32));
  const id = hexId(n);
  const sig = sign(s, sk, SIGN_LABEL.identity, identityPayload(id, email, sk.pk, x, kem.pk));
  const keys: PublicKeys = { user_id: id, email, sig_pubkey: b64(s, sk.pk), identity_sig: b64(s, sig), pubkey: b64(s, x), kem_pubkey: b64(s, kem.pk) };
  const unlock = { me: { user: { id, email } }, masterKey: master, live: () => true, check: () => {} } as unknown as Unlock;
  return { id, email, master, keys, sigPk: sk.pk, fp: fingerprint(s, sk.pk), unlock };
}

const ctxOf = (a: Account, doc: ContactsDoc = emptyContacts(), seen = 0): Ctx => ({
  s, me: { id: a.id, email: a.email }, master: a.master, sigPk: a.sigPk, fp: a.fp, kemSk: () => kemKeyPair(s, a.master).sk, doc, seen: () => seen,
});

/** A share as the server would list it to `to`, the owner having invited `member` with `role` (seq 2). */
function invitedShare(owner: Account, member: Account, role: "view" | "add", key: Uint8Array, epoch = 1, kind: "album" | "partner" = "album") {
  const nameEnc = encryptShareName(s, "Summer", key, SHARE, epoch);
  const grant = sealGrant(s, key, unb64(s, member.keys.kem_pubkey), SHARE, member.id, epoch);
  const r = signRoster(s, owner.unlock, { id: SHARE, kind }, {
    seq: 2, epoch, nameEnc, members: [{ userId: member.id, fp: member.fp, grantHash: hash32(s, grant), role: role === "view" ? ROLE.view : ROLE.add }], links: [],
  });
  const raw: RawShare = {
    id: SHARE, kind, owner: owner.keys, state: "invited", role, can_add: true, epoch, next_epoch: null, seq: 2, rev: 1,
    name_enc: b64(s, nameEnc), key: b64(s, grant), roster: r.roster, roster_sig: r.roster_sig,
    members: [{ ...member.keys, state: "invited", role }], item_count: 3, created_at: 1,
  };
  return raw;
}

describe("a share's checks before anything is shown (section 2.7, the accept flow)", () => {
  it("an invitation that checks out opens: the name, the owner, the signed role, the key", () => {
    const owner = account(1, "owner@example.test"), member = account(2, "member@example.test");
    const key = newShareKey(s);
    const { share, pins } = openShare(ctxOf(member), invitedShare(owner, member, "add", key));
    expect(share.problem).toBeUndefined();
    expect(share.name).toBe("Summer");
    expect(share.ownerEmail).toBe("owner@example.test");
    expect(share.role).toBe("add");
    expect(share.canAdd).toBe(false); // not before accepting
    expect(s.memcmp(share.key!, key)).toBe(true);
    expect(share.members.map((m) => [m.userId, m.status])).toEqual([[member.id, "ok"]]);
    // first use: the owner's key is pinned (TOFU)
    expect(pins.map((p) => p.userId)).toContain(owner.id);
  });

  it("the role is the one the owner signed, whatever the server says", () => {
    const owner = account(1, "o@example.test"), member = account(2, "m@example.test");
    const raw = invitedShare(owner, member, "view", newShareKey(s));
    const { share } = openShare(ctxOf(member), { ...raw, role: "add", state: "joined" });
    expect(share.role).toBe("view");
    expect(share.canAdd).toBe(false);
  });

  it("a shared library never offers adding, the owner's neither: the owner's devices fill it (as on the web)", () => {
    const owner = account(1, "o@example.test"), member = account(2, "m@example.test");
    const key = newShareKey(s);
    const lib = invitedShare(owner, member, "view", key, 1, "partner");
    const { share } = openShare(ctxOf(owner), { ...lib, state: "owner", key: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)) });
    expect([share.problem, share.role, share.canAdd]).toEqual([undefined, "owner", false]);
  });

  it("a roster the owner didn't sign, a rollback, another grant or a changed owner key: never opened", () => {
    const owner = account(1, "o@example.test"), member = account(2, "m@example.test"), mallory = account(3, "x@example.test");
    const key = newShareKey(s);
    const raw = invitedShare(owner, member, "add", key);
    // signed by someone else (the server swapping in its own roster)
    const forged = invitedShare(mallory, member, "add", key);
    expect(openShare(ctxOf(member), { ...raw, roster: forged.roster, roster_sig: forged.roster_sig }).share.problem).toBe("unverified");
    // this phone saw a newer roster before
    expect(openShare(ctxOf(member, emptyContacts(), 5), raw).share.problem).toBe("unverified");
    // a grant other than the one signed
    const other = sealGrant(s, newShareKey(s), unb64(s, member.keys.kem_pubkey), SHARE, member.id, 1);
    expect(openShare(ctxOf(member), { ...raw, key: b64(s, other) }).share.problem).toBe("unverified");
    // the owner's key isn't the pinned one: stop until compared
    const pinned = pin(s, emptyContacts(), { ...verifyIdentity(s, mallory.keys)!, userId: owner.id }, 1);
    const st = openShare(ctxOf(member, pinned), raw).share;
    expect(st.problem).toBe("owner_changed");
    expect(st.key).toBeUndefined();
    // an identity statement that doesn't verify
    expect(openShare(ctxOf(member), { ...raw, owner: { ...owner.keys, email: "other@example.test" } }).share.problem).toBe("unverified");
  });

  it("the owner's own share opens with the owner copy; a member whose key changed shows as unverified", async () => {
    const owner = account(1, "o@example.test"), member = account(2, "m@example.test"), other = account(4, "m2@example.test");
    const key = newShareKey(s);
    const raw = invitedShare(owner, member, "view", key);
    const mine: RawShare = { ...raw, state: "owner", key: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)) };
    const ok = openShare(ctxOf(owner), mine).share;
    expect(ok.role).toBe("owner");
    expect(ok.canAdd).toBe(true);
    expect(ok.members[0].status).toBe("ok");
    // the server now hands out another key for the member: not the one the owner signed
    const swapped = openShare(ctxOf(owner), { ...mine, members: [{ ...other.keys, user_id: member.id, state: "joined", role: "view" }] }).share;
    expect(swapped.members[0].status).toBe("unverified");
  });
});

describe("first-sight pins only after the checks (TOFU)", () => {
  it("a share that fails its checks pins no one; one that passes pins the owner and the signed members only", () => {
    const owner = account(1, "o@example.test"), member = account(2, "m@example.test"), mallory = account(3, "x@example.test"), other = account(4, "m2@example.test");
    const key = newShareKey(s);
    const raw = invitedShare(owner, member, "add", key);
    // signed by someone else: nothing pinned, the owner neither
    const forged = invitedShare(mallory, member, "add", key);
    expect(openShare(ctxOf(member), { ...raw, roster: forged.roster, roster_sig: forged.roster_sig }).pins).toEqual([]);
    // rolled back below what this phone saw
    expect(openShare(ctxOf(member, emptyContacts(), 5), raw).pins).toEqual([]);
    // someone the server lists whom the roster doesn't name: never pinned
    const extra = openShare(ctxOf(member), { ...raw, members: [...raw.members, { ...mallory.keys, state: "joined", role: "add" }] });
    expect(extra.share.problem).toBeUndefined();
    expect(extra.pins.map((p) => p.userId)).toEqual([owner.id]);
    // the owner's view: the signed member with the signed key is pinned, the same id under another key is not
    const mine: RawShare = { ...raw, state: "owner", key: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)) };
    expect(openShare(ctxOf(owner), mine).pins.map((p) => p.userId)).toEqual([member.id]);
    const swapped = openShare(ctxOf(owner), { ...mine, members: [{ ...other.keys, user_id: member.id, state: "joined", role: "add" }] });
    expect(swapped.share.members[0].status).toBe("unverified");
    expect(swapped.pins).toEqual([]);
  });

  it("a share key opened before the name fails to decrypt is wiped", () => {
    const owner = account(1, "o@example.test"), member = account(2, "m@example.test");
    const key = newShareKey(s);
    // the roster signs this name's hash, but the name isn't under the key the grant holds
    const nameEnc = encryptShareName(s, "Summer", newShareKey(s), SHARE, 1);
    const grant = sealGrant(s, key, unb64(s, member.keys.kem_pubkey), SHARE, member.id, 1);
    const r = signRoster(s, owner.unlock, { id: SHARE, kind: "album" }, { seq: 2, epoch: 1, nameEnc, members: [{ userId: member.id, fp: member.fp, grantHash: hash32(s, grant), role: ROLE.add }], links: [] });
    const raw = { ...invitedShare(owner, member, "add", key), name_enc: b64(s, nameEnc), key: b64(s, grant), roster: r.roster, roster_sig: r.roster_sig };
    const wiped: Uint8Array[] = [];
    const real = s.memzero.bind(s);
    const spy = vi.spyOn(s, "memzero").mockImplementation((b: Uint8Array) => { wiped.push(b.slice()); real(b); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const o = openShare(ctxOf(member), raw);
      expect(o.share.problem).toBe("unverified");
      expect(o.share.key).toBeUndefined();
      expect(o.pins).toEqual([]);
    } finally { spy.mockRestore(); warn.mockRestore(); }
    expect(wiped.some((b) => b.length === key.length && s.memcmp(b, key))).toBe(true);
  });

  it("\"Mark as compared\" on someone not pinned yet pins them as compared; a pinned key is marked", () => {
    expect(compareStep({ pin: "new" })).toBe("pin");
    expect(compareStep({ pin: "changed" })).toBe("pin");
    expect(compareStep({ pin: "same" })).toBe("mark");
    // why: marking a key that isn't pinned is refused (the raw English error the button showed)
    const a = account(7, "a@example.test");
    expect(() => markCompared(s, emptyContacts(), verifyIdentity(s, a.keys)!)).toThrow();
  });

  it("Verify encryption's status: can't be checked, unchanged since first seen, verified, and changed never verified", () => {
    const a = account(8, "a@example.test");
    const id = verifyIdentity(s, a.keys)!;
    let doc = emptyContacts();
    expect(verifyStatusOf(doc, personOf(s, doc, a.keys)).kind).toBe("unknown");
    expect(verifyStatusOf(doc, personOf(s, doc, { ...a.keys, identity_sig: a.keys.sig_pubkey.slice(0, 10) })).kind).toBe("unknown");
    doc = pin(s, doc, id, 1000);
    expect(verifyStatusOf(doc, personOf(s, doc, a.keys))).toEqual({ kind: "unchanged", since: 1000 });
    doc = markCompared(s, doc, id, 2000);
    expect(verifyStatusOf(doc, personOf(s, doc, a.keys))).toEqual({ kind: "verified", at: 2000 });
    // the same person with another key: changed (the old "verified" doesn't carry over), and it still blocks
    const again = account(8, "a@example.test");
    const p = personOf(s, doc, again.keys);
    expect(p.pin).toBe("changed");
    expect(p.compared).toBe(false);
    expect(verifyStatusOf(doc, p).kind).toBe("changed");
    expect(compareStep(p)).toBe("pin");
  });
});

describe("the owner's rosters (one seq up per change)", () => {
  it("invite, role change and removal each sign a roster the members' check accepts", () => {
    const owner = account(1, "o@example.test"), a = account(2, "a@example.test"), b = account(3, "b@example.test");
    const key = newShareKey(s);
    const raw0 = invitedShare(owner, a, "view", key);
    const sh = openShare(ctxOf(owner), { ...raw0, state: "owner", key: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)) }).share;
    const base = baseOf(sh);
    const grantB = sealGrant(s, key, unb64(s, b.keys.kem_pubkey), SHARE, b.id, 1);
    const r = signRoster(s, owner.unlock, sh, { seq: 3, epoch: 1, nameEnc: unb64(s, sh.raw.name_enc), members: [...base.members, { userId: b.id, fp: b.fp, grantHash: hash32(s, grantB), role: ROLE.add }], links: [] });
    const view = checkRoster(s, {
      roster: unb64(s, r.roster), sig: unb64(s, r.roster_sig), shareId: SHARE, ownerId: owner.id, kind: "album", epoch: 1, nameEnc: unb64(s, sh.raw.name_enc),
      ownerSigPubkey: owner.sigPk, seenSeq: 2, self: { userId: b.id, fp: b.fp, grant: grantB }, memberFps: new Map([[a.id, a.fp]]),
    });
    expect(view.role).toBe(ROLE.add);
    // sorted by user id, as the format wants
    expect(decodeRoster(unb64(s, r.roster)).members.map((m) => m.userId)).toEqual([a.id, b.id]);
    // members the server no longer lists are left out of the next roster
    const gone = baseOf({ ...sh, raw: { ...sh.raw, members: [] } });
    expect(gone.members).toEqual([]);
  });
});

const meta = (extra: Record<string, unknown> = {}) => ({ name: "IMG_1.jpg", mime: "image/jpeg", size: 10, lastModified: 1, capture_ts: 1000, make: "Cam", sha256: "f".repeat(64), mv: 2, ...extra });
const item = (id: number, kind: Item["kind"], m: Record<string, unknown>, more: Partial<Item> = {}): Item =>
  ({ id: hexId(id), kind, size: 10, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, meta: m as unknown as Item["meta"], itemKey: s.randombytes_buf(32), ...more });

describe("adding photos (sections 3.4 and 3.6)", () => {
  it("places off: an image with a place goes without its original, a video with one asks, the rest as they are", () => {
    const gps = { gps: { lat: 47.1, lon: 8.5 } };
    const list = [item(1, "image", meta(gps)), item(2, "image", meta({ gps_read: true })), item(3, "video", meta(gps)), item(4, "video", meta({ gps_read: true }))];
    const p = planAdd(list, false, () => true);
    expect(p.rows.map((r) => [r.item.id, r.orig])).toEqual([[hexId(1), 0], [hexId(2), 1], [hexId(4), 1]]);
    expect(p.ask.map((i) => i.id)).toEqual([hexId(3)]);
    expect(p.withheld).toBe(1);
    // places on: every original
    const on = planAdd(list, true, () => true);
    expect(on.rows.every((r) => r.orig === 1)).toBe(true);
    expect(on.ask).toEqual([]);
  });

  it("places off: a photo or video without a file type (shown as other) goes without its original too", () => {
    const list = [item(1, "other", meta({ mime: "application/octet-stream", name: "IMG_1.jpg" })), item(2, "other", meta({ mime: "application/octet-stream", name: "a.png" })),
      item(3, "other", meta({ mime: "", name: "a.dng" })), item(4, "other", meta({ mime: "", name: "clip.webm" })),
      item(5, "other", meta({ mime: "", name: "b.jpg", gps_read: true })), item(6, "other", meta({ mime: "application/pdf", name: "doc.pdf" }))];
    const p = planAdd(list, false, () => true);
    expect(p.rows.map((r) => [r.item.id, r.orig])).toEqual([[hexId(1), 0], [hexId(2), 0], [hexId(3), 0], [hexId(5), 1], [hexId(6), 1]]);
    expect(p.ask.map((i) => i.id)).toEqual([hexId(4)]);
    expect(planAdd(list, true, () => true).rows.every((r) => r.orig === 1)).toBe(true);
  });

  it("a place removed in the app still counts: the file keeps it", () => {
    expect(fileHasPlace(meta({ orig: { gps: { lat: 1, lon: 2 } } }) as unknown as Item["meta"])).toBe(true);
    expect(fileHasPlace(meta({ orig: { gps: null } }) as unknown as Item["meta"])).toBe(false);
    expect(planAdd([item(1, "image", meta({ orig: { gps: { lat: 1, lon: 2 } } }))], false, () => true).rows[0].orig).toBe(0);
  });

  it("a place moved or a date changed keeps the original back with places on too; a video never read for a place asks", () => {
    const moved = item(1, "image", meta({ gps: { lat: 5, lon: 6 }, orig: { gps: { lat: 1, lon: 2 } } }));
    const dated = item(2, "video", meta({ mime: "video/mp4", orig: { capture_ts: 5 }, gps_read: true }));
    const old = item(3, "video", meta({ mime: "video/mp4" }));
    const on = planAdd([moved, dated, old], true, () => true);
    expect(on.rows.map((r) => [r.item.id, r.orig])).toEqual([[hexId(1), 0], [hexId(2), 0], [hexId(3), 1]]);
    expect(planAdd([old], false, () => true).ask).toEqual([old]);
  });

  it("leaves out what can't be added: locked, broken, stale, someone else's, already in the album", () => {
    const list = [item(1, "image", meta({ locked: true })), item(2, "image", meta(), { broken: true }), item(3, "image", meta(), { stale: true }),
      item(4, "image", meta()), item(5, "image", meta()), item(6, "image", meta(), { share: { id: SHARE, orig: true, addedBy: "", addedAt: 0, own: false, metaEnc: "" } })];
    const p = planAdd(list, false, (it) => it.id !== hexId(4), new Set([hexId(5)]));
    expect(p.rows).toEqual([]);
    expect(p.skipped).toBe(6);
  });

  it("a change of the offered list keeps what was left out and never selects a photo new to it", () => {
    expect([...keepPicked(new Set(["a", "c"]), ["a", "b", "d"])]).toEqual(["a"]);
    expect(keepPicked(new Set(), ["a", "b"]).size).toBe(0);
  });

  it("never adds a photo in the trash", () => {
    expect(planAdd([item(1, "image", meta(), { trashed_at: 5 })], false, () => true)).toMatchObject({ rows: [], skipped: 1 });
  });

  it("offers of an album's photos as the server lists them leave out archived, trashed, locked, shared copies and those in the share", () => {
    const listed = item(1, "image", meta());
    const archived = item(2, "image", meta({ archived: true }));
    const trashed = item(3, "image", meta(), { trashed_at: 5 });
    const locked = item(4, "image", meta({ locked: true }));
    const copy = item(5, "image", meta(), { share: { id: SHARE, orig: true, addedBy: "", addedAt: 0, own: false, metaEnc: "" } });
    const inShare = item(6, "image", meta());
    const lib = [listed, archived, trashed, locked, copy, inShare];
    const ids = [listed.id, archived.id, trashed.id, locked.id, copy.id, inShare.id, hexId(9), listed.id];
    expect(albumPhotos(ids, lib, new Set([inShare.id]))).toEqual([listed]);
    expect(albumPhotos(ids, lib).map((i) => i.id)).toEqual([listed.id, inShare.id]);
  });

  it("the row: the item key under the share's key, the shared metadata without the place, the camera or the hash", () => {
    const key = newShareKey(s);
    const it = item(7, "image", meta({ gps: { lat: 47.1, lon: 8.5 }, archived: true }));
    const row = shareRow(s, key, SHARE, 3, it, 0, false);
    expect(row.orig).toBe(0);
    expect(s.memcmp(unwrapShareItemKey(s, unb64(s, row.key_wrap), key, SHARE, 3, it.id), it.itemKey!)).toBe(true);
    const shared = decryptSharedMeta(s, unb64(s, row.meta_enc), it.itemKey!, SHARE, it.id);
    expect(shared).toEqual({ name: "IMG_1.jpg", mime: "image/jpeg", size: 10, lastModified: 1, capture_ts: 1000, mv: 2 });
    const withPlace = decryptSharedMeta(s, unb64(s, shareRow(s, key, SHARE, 3, it, 1, true).meta_enc), it.itemKey!, SHARE, it.id);
    expect(withPlace.gps).toEqual({ lat: 47.1, lon: 8.5 });
  });

  it("a member sees the row as an item of the album; a row for another share or epoch is broken, never trusted", () => {
    const key = newShareKey(s);
    const it = item(8, "video", meta({ gps: { lat: 1, lon: 2 } }));
    const row = shareRow(s, key, SHARE, 1, it, 0, false);
    const raw: RawShareItem = { id: it.id, kind: "video", size: 10, segment_count: 1, has_thumb: true, has_preview: true, created_at: 1, added_by: hexId(1), added_at: 5, key_wrap: row.key_wrap, meta_enc: row.meta_enc, orig: false };
    const seen = openShareItem(s, key, SHARE, 1, hexId(2), raw);
    expect(seen.broken).toBeUndefined();
    expect(seen.meta?.gps).toBeUndefined();
    expect(seen.share).toMatchObject({ id: SHARE, orig: false, own: false, addedBy: hexId(1) });
    expect(openShareItem(s, key, SHARE, 2, hexId(2), raw).broken).toBe(true);
    expect(openShareItem(s, key, "b".repeat(32), 1, hexId(2), raw).broken).toBe(true);
    expect(toItemMeta({ name: 5 as unknown as string, mime: "x", size: NaN, lastModified: 0, capture_ts: 1.6 })).toMatchObject({ name: "item", size: 0, capture_ts: 2 });
  });

  it("a shared photo whose plain record doesn't match its metadata is broken, its kind from the metadata only", () => {
    const key = newShareKey(s);
    const it = item(9, "image", meta());
    const row = shareRow(s, key, SHARE, 1, it, 0, false);
    const raw: RawShareItem = { id: it.id, kind: "video", size: 10, segment_count: 1, has_thumb: true, has_preview: true, created_at: 1, added_by: hexId(1), added_at: 5, key_wrap: row.key_wrap, meta_enc: row.meta_enc, orig: true };
    // the server says video: the metadata says a JPEG
    const ok = openShareItem(s, key, SHARE, 1, hexId(2), raw);
    expect([ok.broken, ok.kind]).toEqual([undefined, "image"]);
    // another size, another number of segments (fewer parts of a video, or more): never trusted
    for (const bad of [{ size: 9 }, { size: 4 * 1024 * 1024 + 1, segment_count: 2 }, { segment_count: 0 }, { segment_count: 2 }, { size: "10" as unknown as number }]) {
      const b = openShareItem(s, key, SHARE, 1, hexId(2), { ...raw, ...bad });
      expect([b.broken, b.kind, b.itemKey, b.meta], JSON.stringify(bad)).toEqual([true, "other", undefined, undefined]);
    }
    // an id not of the server's form never goes into a path
    expect(openShareItem(s, key, SHARE, 1, hexId(2), { ...raw, id: "../" + it.id.slice(3) }).broken).toBe(true);
  });

  it("a shared copy's date is one a Date can hold, else the file's, else when it was added", () => {
    expect(toItemMeta({ name: "a", mime: "image/jpeg", size: 1, lastModified: 5, capture_ts: 1e300 }).capture_ts).toBe(5);
    expect(toItemMeta({ name: "a", mime: "image/jpeg", size: 1, lastModified: Infinity, capture_ts: "x" as unknown as number }, 7).capture_ts).toBe(7000);
    expect(() => toItemMeta(null as never)).toThrow();
  });

  it("shared metadata is written again only when the item's version is newer, keeping the places choice", () => {
    expect(nextSharedMeta(meta({ mv: 2 }) as never, { mv: 2 })).toBeNull();
    const next = nextSharedMeta(meta({ mv: 3, gps: { lat: 1, lon: 2 } }) as never, { mv: 2 });
    expect(next?.meta.gps).toBeUndefined();
    // places included: the copy holds the place the photo had before the change
    const was = meta({ mv: 2, gps: { lat: 0, lon: 0 } }) as never;
    expect(nextSharedMeta(meta({ mv: 3, gps: { lat: 0, lon: 0 } }) as never, { mv: 2, gps: { lat: 0, lon: 0 } }, was)?.meta.gps).toEqual({ lat: 0, lon: 0 });
  });

  it("a copy with a place the photo never had (made up with the item key) doesn't turn places on", () => {
    const own = meta({ mv: 3, gps: { lat: 47.1, lon: 8.2 } }) as never;
    // the server lists a row whose copy claims a place: not the photo's, so the new copy goes without one
    expect(nextSharedMeta(own, { mv: 1, gps: { lat: 1, lon: 1 } }, own)?.meta.gps).toBeUndefined();
  });

  it("a place or date changed after sharing takes the original away from members", () => {
    const before = meta({ mv: 2, gps: { lat: 1, lon: 2 } }) as never;
    const moved = meta({ mv: 3, gps: { lat: 5, lon: 6 }, orig: { gps: { lat: 1, lon: 2 } } }) as never;
    expect(nextSharedMeta(moved, { mv: 2, gps: { lat: 1, lon: 2 } }, before, true)).toMatchObject({ lowerOrig: true, meta: { gps: { lat: 5, lon: 6 } } });
    const dated = meta({ mv: 3, orig: { capture_ts: 5 } }) as never;
    expect(nextSharedMeta(dated, { mv: 2 }, meta({ mv: 2 }) as never, true)?.lowerOrig).toBe(true);
    // nothing in the file changed: the original stays
    expect(nextSharedMeta(meta({ mv: 3, gps_read: true }) as never, { mv: 2 }, meta({ mv: 2, gps_read: true }) as never, true)?.lowerOrig).toBe(false);
  });
});

describe("a new epoch (section 3.8) and links (section 4.2)", () => {
  it("every member gets a grant under the new key, every link its key, password links included", async () => {
    const owner = account(1, "o@example.test"), a = account(2, "a@example.test");
    const key = newShareKey(s), next = newShareKey(s);
    const raw0 = invitedShare(owner, a, "add", key);
    // two links: one plain, one with a password (its owner copy holds K_L)
    const f1 = s.randombytes_buf(32), f2 = s.randombytes_buf(32);
    const kl1 = linkKeyFrom(s, f1);
    const kdf = newLinkKdf(s, 2, 32 * 1024 * 1024);
    const kl2 = await linkKey(s, f2, "a password", kdf);
    const l1 = hexId(11), l2 = hexId(12);
    const w1 = wrapLinkKey(s, key, kl1, l1, 1), w2 = wrapLinkKey(s, key, kl2, l2, 1);
    const nameEnc = unb64(s, raw0.name_enc);
    const grantA = unb64(s, raw0.key);
    const r = signRoster(s, owner.unlock, { id: SHARE, kind: "album" }, {
      seq: 3, epoch: 1, nameEnc, members: [{ userId: a.id, fp: a.fp, grantHash: hash32(s, grantA), role: ROLE.add }],
      links: [{ linkId: l1, keyHash: hash32(s, w1), expiresAt: 0, hasPassword: false }, { linkId: l2, keyHash: hash32(s, w2), expiresAt: 0, hasPassword: true }],
    });
    const link = (id: string, f: Uint8Array, kl: Uint8Array | null, pw: boolean) => ({ id, expires_at: 0, has_password: pw, created_at: 1, last_used_at: 0, opens: 0, wrong_recent: 0, owner_copy: b64(s, wrapOwnerCopy(s, f, kl, owner.master, id)) });
    const mine: RawShare = { ...raw0, state: "owner", seq: 3, roster: r.roster, roster_sig: r.roster_sig, key: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)),
      members: [{ ...a.keys, state: "joined", role: "add" }], links: [link(l1, f1, null, false), link(l2, f2, kl2, true)] };
    const sh = openShare(ctxOf(owner), mine).share;
    expect(sh.problem).toBeUndefined();
    expect(unkeptLinksOf(s, owner.master, sh)).toEqual([]);
    const parts = nextEpochParts(s, owner.unlock, sh, next, 2);
    expect(s.memcmp(openGrant(s, unb64(s, parts.grants[a.id]), kemKeyPair(s, a.master).sk, SHARE, a.id, 2), next)).toBe(true);
    expect(s.memcmp(openLinkKey(s, unb64(s, parts.links[l1]), kl1, l1, 2), next)).toBe(true);
    // the link holder with the password still opens it at the new epoch
    expect(s.memcmp(openLinkKey(s, unb64(s, parts.links[l2]), await linkKey(s, f2, "a password", kdf), l2, 2), next)).toBe(true);
    expect(parts.rlinks.map((l) => l.linkId)).toEqual([l1, l2]);
    // a password link whose copy holds f alone (made before): revoked, never re-wrapped with a wrong key
    const old = openShare(ctxOf(owner), { ...mine, links: [link(l1, f1, null, false), link(l2, f2, null, true)] }).share;
    expect(unkeptLinksOf(s, owner.master, old)).toEqual([l2]);
    expect(() => nextEpochParts(s, owner.unlock, old, next, 2)).toThrow();
    // the server calls that password link one without a password: it is still revoked, and never wrapped under f alone
    const lying = openShare(ctxOf(owner), { ...mine, links: [link(l1, f1, null, false), { ...link(l2, f2, null, true), has_password: false }] }).share;
    expect(unkeptLinksOf(s, owner.master, lying)).toEqual([l2]);
    expect(() => nextEpochParts(s, owner.unlock, lying, next, 2)).toThrow();
    // nor with its key kept: the server's flag differs from the signed one
    const lying2 = openShare(ctxOf(owner), { ...mine, links: [link(l1, f1, null, false), { ...link(l2, f2, kl2, true), has_password: false }] }).share;
    expect(() => nextEpochParts(s, owner.unlock, lying2, next, 2)).toThrow();
  });

  it("a member whose key isn't the signed one stops the new epoch (no grant to a swapped key)", async () => {
    const owner = account(1, "o@example.test"), a = account(2, "a@example.test"), x = account(5, "x@example.test");
    const key = newShareKey(s);
    const raw0 = invitedShare(owner, a, "view", key);
    const sh = openShare(ctxOf(owner), { ...raw0, state: "owner", key: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)), members: [{ ...x.keys, user_id: a.id, state: "joined", role: "view" }] }).share;
    expect(() => nextEpochParts(s, owner.unlock, sh, newShareKey(s), 2)).toThrow();
  });

  it("the owner copy is the web's bytes: f || K_L read by the shared opener, and the web's copy read here", () => {
    const master = s.randombytes_buf(32), f = s.randombytes_buf(32), kl = linkKeyFrom(s, f);
    // made here with K_L (a password link's form; kl stands in for its key): the shared opener reads it
    const mine = wrapOwnerCopy(s, f, kl, master, hexId(1));
    const web = openLinkOwnerKeys(s, mine, master, hexId(1), true);
    expect(s.memcmp(web.f, f) && s.memcmp(web.linkKey, kl)).toBe(true);
    expect(mine.length).toBe(105);
    const fromWeb = openOwnerCopy(s, wrapLinkOwnerCopy(s, f, master, hexId(1), undefined, kl), master, hexId(1));
    expect(s.memcmp(fromWeb.f, f) && s.memcmp(fromWeb.linkKey!, kl)).toBe(true);
    // without a password the web makes f alone; read here, and the shared opener makes K_L from f
    const plainWeb = wrapLinkOwnerCopy(s, f, master, hexId(1));
    expect(openOwnerCopy(s, plainWeb, master, hexId(1)).linkKey).toBeNull();
    expect(s.memcmp(openLinkOwnerKeys(s, wrapOwnerCopy(s, f, null, master, hexId(1)), master, hexId(1), false).linkKey, kl)).toBe(true);
  });

  it("the owner copy: 73 bytes without a password, 105 with (f and K_L), opens only for its link and account", () => {
    const master = s.randombytes_buf(32), f = s.randombytes_buf(32), kl = s.randombytes_buf(32);
    const plain = wrapOwnerCopy(s, f, null, master, hexId(1));
    const pw = wrapOwnerCopy(s, f, kl, master, hexId(1));
    expect(plain.length).toBe(73);
    expect(pw.length).toBe(105);
    const a = openOwnerCopy(s, plain, master, hexId(1));
    expect(s.memcmp(a.f, f) && a.linkKey === null).toBe(true);
    const b = openOwnerCopy(s, pw, master, hexId(1));
    expect(s.memcmp(b.f, f) && s.memcmp(b.linkKey!, kl)).toBe(true);
    expect(() => openOwnerCopy(s, pw, master, hexId(2))).toThrow();
    expect(() => openOwnerCopy(s, pw, s.randombytes_buf(32), hexId(1))).toThrow();
  });

  it("expiry and the link's origin", () => {
    expect(expiresAt("never", 100)).toBe(0);
    expect(expiresAt("1d", 100)).toBe(100 + 86400);
    expect(expiresAt("30d", 0)).toBe(30 * 86400);
    expect(linkOrigin("https://photos.example.test/")).toBe("https://photos.example.test");
    expect(linkOrigin("https://photos.example.test:8443/x?y#z")).toBe("https://photos.example.test:8443");
    expect(() => linkOrigin("ftp://x")).toThrow();
  });

  it("an item key wrapped for one epoch opens only there", () => {
    const k = newShareKey(s), ik = s.randombytes_buf(32);
    const w = wrapShareItemKey(s, ik, k, SHARE, 4, hexId(9));
    expect(() => unwrapShareItemKey(s, w, k, SHARE, 5, hexId(9))).toThrow();
  });
});
