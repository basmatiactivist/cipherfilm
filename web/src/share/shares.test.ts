import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { segmentCount } from "../crypto/file";
import { decodeRoster, encryptSharedMeta, ROLE, sharedMetaOf, wrapShareItemKey, type Role } from "../crypto/share";
import { mem } from "../state";
import type { Item } from "../items";
import type { ItemMeta } from "../media";
import { checkIdentity, contactList, ensureContacts, loadContacts, notedRosterSeq, pinContact } from "../contacts";
import {
  accept, addPlanned, albumPhotos, keepPicked, createShare, invite, KeyRenewing, leave, loadShareItems, loadShares, missingFromShare, planAdd, removeMember, renameShare, rotate, setRole, shareById, withoutLocked,
  forgetShareDevice, forgetShares, noteSeq, rosterSeqsNoted, seenSeq, shareKeyOf, ShareError, updateSharedCopies, upkeep,
} from "../shares";
import { decryptSharedMeta, openGrant } from "../crypto/share";
import { kemKeyPair } from "../crypto/sealed";
import { FakeServer, hexId, makeAccount, type Account } from "./fakeserver";
import { splitLocked, withFolder } from "../edit/folders";

// The sharing flows against a server held in memory (fakeserver.ts), with the owner and a member signing in in turn:
// every check of docs/SHARING.md §2.7 the client makes, the roles, the new key after a removal, and what members get
// of a photo with a place.

let s: Sodium, srv: FakeServer, owner: Account, member: Account, other: Account;
const ALBUM = hexId(0xa1b);

function photo(n: number, meta: Partial<ItemMeta> = {}, kind: Item["kind"] = "image"): Item {
  const size = 1000;
  return {
    id: hexId(0x1000 + n), kind, size, segment_count: segmentCount(size), created_at: 1, has_thumb: true, has_preview: true,
    itemKey: s.randombytes_buf(32), meta: { name: `p${n}.jpg`, mime: kind === "video" ? "video/mp4" : "image/jpeg", size, lastModified: 5, capture_ts: 1000 + n, ...(kind === "image" ? { gps_read: true } : {}), ...meta } as ItemMeta, // a JPEG read at upload
  } as Item;
}

async function sharedWithMember(role: Role = ROLE.view) {
  srv.as(owner);
  const sh = await createShare({ id: ALBUM, name: "Holidays" });
  const k = (await checkIdentity(srv.published.get(member.id)!))!;
  await pinContact(k.id);
  await invite(sh, k.id, role);
  srv.as(member);
  const inv = (await loadShares())[0];
  await accept(inv);
}

beforeEach(async () => {
  s = await getSodium();
  srv = new FakeServer(s);
  srv.install(vi);
  vi.stubGlobal("window", { dispatchEvent: () => true });
  owner = srv.add(makeAccount(s, 1, "owner@example.org", 11));
  member = srv.add(makeAccount(s, 2, "member@example.org", 12));
  other = srv.add(makeAccount(s, 3, "other@example.org", 13));
});
afterEach(() => { vi.unstubAllGlobals(); mem.masterKey = null; mem.me = null; });

describe("sharing an album", () => {
  it("an invitation shows the name and role; accepting lists the photos, places left out by default", async () => {
    srv.as(owner);
    const sh = await createShare({ id: ALBUM, name: "Holidays" });
    expect(sh.state).toBe("owner");
    expect(sh.name).toBe("Holidays");
    const k = (await checkIdentity(srv.published.get(member.id)!))!;
    expect(k.state).toBe("new");
    await pinContact(k.id);
    await invite(sh, k.id, ROLE.view);
    const withPlace = photo(1, { gps: { lat: 47.4, lon: 8.5 }, make: "Cam" });
    const plain = photo(2);
    const plan = planAdd([withPlace, plain], false);
    expect(plan.withoutOriginal).toBe(1);
    await addPlanned(shareById(ALBUM)!, plan, false);

    srv.as(member);
    const [inv] = await loadShares();
    expect(inv.state).toBe("invited");
    expect(inv.problem).toBeUndefined();
    expect(inv.name).toBe("Holidays");
    expect(inv.role).toBe("view");
    expect(inv.owner.email).toBe("owner@example.org");
    expect(contactList().map((c) => c.email)).toEqual(["owner@example.org"]); // pinned at first sight
    await accept(inv);
    const got = await loadShareItems(shareById(ALBUM)!);
    expect(got.map((i) => i.id).sort()).toEqual([withPlace.id, plain.id].sort());
    const a = got.find((i) => i.id === withPlace.id)!;
    expect(a.meta!.gps).toBeUndefined();
    expect((a.meta as any).make).toBeUndefined(); // not on the allow-list
    expect(a.noOriginal).toBe(true);
    expect(got.find((i) => i.id === plain.id)!.noOriginal).toBe(false);
    expect(a.src?.files).toBe(`/api/shares/${ALBUM}/items`);
  });

  it("with places included, the place and the original go along", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const p = photo(3, { gps: { lat: 1, lon: 2 } });
    await addPlanned(shareById(ALBUM)!, planAdd([p], true), true);
    srv.as(member);
    await loadShares();
    const [it] = await loadShareItems(shareById(ALBUM)!);
    expect(it.meta!.gps).toEqual({ lat: 1, lon: 2 });
    expect(it.noOriginal).toBe(false);
  });

  it("a viewer can't add; the owner gives them view and add, and then they can", async () => {
    await sharedWithMember(ROLE.view);
    let sh = shareById(ALBUM)!;
    expect(sh.canAdd).toBe(false);
    await expect(addPlanned(sh, planAdd([photo(9)], false), false)).rejects.toThrow(ShareError);
    srv.as(owner);
    await loadShares();
    await setRole(shareById(ALBUM)!, member.id, ROLE.add);
    srv.as(member);
    sh = (await loadShares())[0];
    expect(sh.role).toBe("add");
    expect(sh.canAdd).toBe(true);
    await addPlanned(sh, planAdd([photo(9)], false), false);
    srv.as(owner);
    await loadShares();
    const items = await loadShareItems(shareById(ALBUM)!);
    expect(items[0].addedBy).toBe(member.id);
  });

  it("photos added after the album list loaded again still open (the key isn't the wiped copy of the load before)", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(owner);
    await loadShares();
    await addPlanned(shareById(ALBUM)!, planAdd([photo(21)], false), false);
    expect((await loadShareItems(shareById(ALBUM)!)).map((i) => i.broken ?? false)).toEqual([false]);
    await loadShares(); // opens K_S again, the copy before is wiped
    await addPlanned(shareById(ALBUM)!, planAdd([photo(22)], false), false);
    const got = await loadShareItems(shareById(ALBUM)!);
    expect(got.map((i) => i.id).sort()).toEqual([photo(21).id, photo(22).id].sort());
    expect(got.some((i) => i.broken)).toBe(false);
  });

  it("leaving takes the member's photos out", async () => {
    await sharedWithMember(ROLE.add);
    await addPlanned(shareById(ALBUM)!, planAdd([photo(4)], false), false);
    await leave(shareById(ALBUM)!);
    expect(shareById(ALBUM)).toBeUndefined();
    expect(srv.shares.get(ALBUM)!.rows.size).toBe(0);
    expect(srv.shares.get(ALBUM)!.needs_rotation).toBe(true);
  });
});

describe("what the client refuses (§2.7)", () => {
  it("a roster rolled back to an older one", async () => {
    await sharedWithMember();
    const old = { roster: srv.shares.get(ALBUM)!.roster, sig: srv.shares.get(ALBUM)!.roster_sig };
    srv.as(owner);
    await loadShares();
    await setRole(shareById(ALBUM)!, member.id, ROLE.add); // seq 3
    srv.as(member);
    expect((await loadShares())[0].problem).toBeUndefined();
    const fake = srv.shares.get(ALBUM)!;
    fake.roster = old.roster; fake.roster_sig = old.sig; fake.seq = 2;
    srv.as(member);
    expect((await loadShares())[0].problem).toBe("unverified");
  });

  it("the highest roster seq is kept with the account, so the owner's next browser refuses an older roster too", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const fake = srv.shares.get(ALBUM)!;
    const old = { roster: fake.roster, roster_sig: fake.roster_sig, seq: fake.seq };
    await setRole(shareById(ALBUM)!, member.id, ROLE.add);
    await rosterSeqsNoted();
    forgetShareDevice(); // the owner signs out: this browser's seqs and copy of the pins go
    srv.as(owner);
    await loadContacts();
    expect(notedRosterSeq(ALBUM)).toBe(old.seq + 1);
    expect(seenSeq(s, ALBUM)).toBe(old.seq + 1); // what checkRoster refuses anything below
    fake.roster = old.roster; fake.roster_sig = old.roster_sig; fake.seq = old.seq;
    srv.as(owner);
    expect((await loadShares())[0].problem).toBe("unverified");
  });

  it("the owner's own change: a server that takes it and hands out the roster before is caught at once", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const fake = srv.shares.get(ALBUM)!;
    const old = { roster: fake.roster, roster_sig: fake.roster_sig, seq: fake.seq };
    const handle = srv.handle.bind(srv);
    srv.handle = (method, path, body) => {
      const r = handle(method, path, body);
      if (method === "PATCH") Object.assign(fake, old); // accepted, then rolled back before the next load
      return r;
    };
    await setRole(shareById(ALBUM)!, member.id, ROLE.add);
    expect(shareById(ALBUM)!.problem).toBe("unverified");
  });

  it("a roster the owner didn't sign", async () => {
    await sharedWithMember();
    const fake = srv.shares.get(ALBUM)!;
    fake.roster_sig = b64(s, new Uint8Array(2485));
    srv.as(member);
    const [sh] = await loadShares();
    expect(sh.problem).toBe("unverified");
    expect(sh.name).toBe("");
    expect(await loadShareItems(sh)).toEqual([]);
  });

  it("a member the server adds that the owner never signed gets nothing and isn't shown", async () => {
    await sharedWithMember();
    srv.as(other);
    await ensureContacts(); // the other account has used sharing before (else "joined" with no document stops it)
    srv.shares.get(ALBUM)!.members.set(other.id, { state: "joined", grant: "", role: "add" });
    srv.as(member);
    const [sh] = await loadShares();
    expect(sh.problem).toBeUndefined();
    expect(sh.unsigned).toEqual([other.id]);
    expect(sh.members.map((m) => m.userId)).toEqual([member.id]);
    srv.as(other);
    expect((await loadShares())[0].problem).toBe("unverified"); // not in the roster: no access
  });

  it("the owner's key changed since it was pinned: nothing until the safety code is compared", async () => {
    await sharedWithMember();
    // the server hands out another key for the owner, with a statement that verifies on its own
    const impostor = makeAccount(s, 1, "owner@example.org", 99);
    srv.published.set(owner.id, impostor.pub);
    srv.as(member);
    const [sh] = await loadShares();
    expect(sh.problem).toBe("changed_key");
    expect(b64(s, sh.owner.id!.sigPubkey)).toBe(impostor.pub.sig_pubkey);
    // confirming the new key after comparing doesn't make the owner's old signature fit it: still nothing shown
    await pinContact(sh.owner.id!, true);
    srv.as(member);
    expect((await loadShares())[0].problem).toBe("unverified");
  });

  it("a key the owner signed for a member that isn't theirs now shows as not verified", async () => {
    await sharedWithMember();
    srv.published.set(member.id, makeAccount(s, 2, "member@example.org", 98).pub);
    srv.as(owner);
    const [sh] = await loadShares();
    expect(sh.members[0].status).not.toBe("ok");
    await expect(rotate(sh)).rejects.toThrow(/isn't the one you shared with/);
  });
});

describe("the new key after a removal (§3.8)", () => {
  it("removing a member makes epoch 2 at once; a photo added meanwhile is wrapped too", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(owner);
    await loadShares();
    await addPlanned(shareById(ALBUM)!, planAdd([photo(1), photo(2)], false), false);
    const late = photo(3);
    const third = makeAccount(s, 3, "other@example.org", 13);
    // invite another one first, who stays
    const k = (await checkIdentity(srv.published.get(third.id)!))!;
    await pinContact(k.id);
    await invite(shareById(ALBUM)!, k.id, ROLE.add);
    const k1 = shareKeyOf(shareById(ALBUM)!).slice();
    srv.onRotateItems = () => {
      // a photo added under the old key while the new one is made (by the staying member's device, say)
      const r = [...srv.shares.get(ALBUM)!.rows.values()][0];
      srv.shares.get(ALBUM)!.rows.set(late.id, {
        ...r, id: late.id, key_wrap: b64(s, wrapShareItemKey(s, late.itemKey!, k1, ALBUM, 1, late.id)),
        meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(late.meta as any, false), late.itemKey!, ALBUM, late.id)),
      });
    };
    await removeMember(shareById(ALBUM)!, member.id);
    const fake = srv.shares.get(ALBUM)!;
    expect(fake.epoch).toBe(2);
    expect(fake.needs_rotation).toBe(false);
    expect(srv.log.filter((x) => x.path.endsWith("/rotate/commit")).length).toBe(2); // the first came back "missing"
    const sh = shareById(ALBUM)!;
    expect(sh.epoch).toBe(2);
    expect(sh.members.map((m) => m.userId)).toEqual([other.id]);
    const items = await loadShareItems(sh);
    expect(items.filter((i) => !i.broken).map((i) => i.id).sort()).toEqual([photo(1).id, photo(2).id, late.id].sort());
    // the staying member opens epoch 2 with their new grant
    srv.as(other);
    const [os] = await loadShares();
    expect(os.problem).toBeUndefined();
    expect(os.epoch).toBe(2);
    expect(os.name).toBe("Holidays");
    // the removed member has nothing
    srv.as(member);
    expect(await loadShares()).toEqual([]);
  });

  it("another of the owner's devices starting the new key meanwhile: this one stops cleanly, the other carries on", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(owner);
    await loadShares();
    await addPlanned(shareById(ALBUM)!, planAdd([photo(1)], false), false);
    const fake = srv.shares.get(ALBUM)!;
    fake.needs_rotation = true;
    srv.onRotateCommit = () => srv.startRotation(fake, fake.epoch + 1);
    const before = srv.log.length;
    const r = await rotate(shareById(ALBUM)!);
    expect(r.replaced).toBe(true);
    expect(fake.epoch).toBe(1); // nothing of this device's new key went in
    expect(fake.next_epoch).toBe(2);
    expect(fake.staged.size).toBe(0);
    expect(srv.log.slice(before).filter((x) => x.path.endsWith("/rotate/commit")).length).toBe(1); // no retry
    expect(srv.log.slice(before).filter((x) => x.path.endsWith("/rotate") && x.method === "POST").length).toBe(1);
    // every batch and the commit carried the id the start gave
    const rot = srv.log.slice(before).find((x) => x.path.endsWith("/rotate/items") && x.method === "PUT")!.body.rotation;
    expect(rot).toMatch(/^[0-9a-f]{32}$/);
    expect(srv.log.slice(before).find((x) => x.path.endsWith("/rotate/commit"))!.body.rotation).toBe(rot);
  });

  it("a row whose key doesn't open (a member's bad wrap) is taken out; the rest gets the new key", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(owner);
    await loadShares();
    const good = photo(1);
    await addPlanned(shareById(ALBUM)!, planAdd([good], false), false);
    const fake = srv.shares.get(ALBUM)!;
    const bad = photo(2);
    const r0 = fake.rows.get(good.id)!;
    fake.rows.set(bad.id, { ...r0, id: bad.id, added_by: member.id, key_wrap: b64(s, s.randombytes_buf(unb64(s, r0.key_wrap).length)) });
    fake.needs_rotation = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await rotate(shareById(ALBUM)!);
    warn.mockRestore();
    expect(r.droppedRows).toBe(1);
    expect(fake.epoch).toBe(2);
    expect(fake.rows.has(bad.id)).toBe(false);
    expect(srv.log.some((x) => x.method === "DELETE" && x.path === `/api/shares/${ALBUM}/items/${bad.id}`)).toBe(true);
    const items = await loadShareItems(shareById(ALBUM)!);
    expect(items.map((i) => [i.id, !!i.broken])).toEqual([[good.id, false]]);
  });

  it("adds wait while a new key is due: a member is asked to try again, the owner makes the key first", async () => {
    await sharedWithMember(ROLE.add);
    const fake = srv.shares.get(ALBUM)!;
    fake.needs_rotation = true;
    await expect(addPlanned(shareById(ALBUM)!, planAdd([photo(3)], false), false)).rejects.toThrow(KeyRenewing);
    expect(fake.rows.size).toBe(0);
    srv.as(owner);
    await loadShares();
    expect(await addPlanned(shareById(ALBUM)!, planAdd([photo(4)], false), false)).toBe(1);
    expect(fake.epoch).toBe(2);
    expect(fake.needs_rotation).toBe(false);
    const puts = srv.log.filter((x) => x.method === "PUT" && x.path === `/api/shares/${ALBUM}/items`);
    expect(puts.at(-1)!.body.epoch).toBe(2);
    expect((await loadShareItems(shareById(ALBUM)!)).map((i) => [i.id, !!i.broken])).toEqual([[photo(4).id, false]]);
  });

  it("the next roster's seq comes from the signed roster, not from the server's word", async () => {
    await sharedWithMember(ROLE.view);
    srv.as(owner);
    await loadShares();
    const signed = shareById(ALBUM)!.roster!.seq;
    srv.shares.get(ALBUM)!.seq = signed + 40; // the server says another seq than the roster it hands out
    await loadShares();
    expect(shareById(ALBUM)!.seq).toBe(signed + 40);
    await setRole(shareById(ALBUM)!, member.id, ROLE.add).catch(() => {});
    const patch = srv.log.filter((x) => x.method === "PATCH").at(-1)!;
    expect(decodeRoster(unb64(s, patch.body.roster)).seq).toBe(signed + 1);
  });

  it("the next roster's seq is above every mark the account keeps, also one above the roster (a restore put it back)", async () => {
    await sharedWithMember(ROLE.view);
    srv.as(owner);
    await loadShares();
    const signed = shareById(ALBUM)!.roster!.seq;
    noteSeq(s, ALBUM, signed + 7); // another device of the account saw seq + 7 before the server's data went back
    await setRole(shareById(ALBUM)!, member.id, ROLE.add);
    const patch = srv.log.filter((x) => x.method === "PATCH").at(-1)!;
    expect(decodeRoster(unb64(s, patch.body.roster)).seq).toBe(signed + 8);
    expect(shareById(ALBUM)!.problem).toBeUndefined(); // the share loads again at that seq
    // and the new key after a removal signs above it as well
    noteSeq(s, ALBUM, signed + 20);
    await removeMember(shareById(ALBUM)!, member.id);
    const commit = srv.log.filter((x) => x.path.endsWith("/rotate/commit")).at(-1)!;
    expect(decodeRoster(unb64(s, commit.body.roster)).seq).toBe(signed + 22);
  });

  it("an add that crosses a new epoch loads the share again and is sent once more", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(owner);
    await loadShares();
    srv.shares.get(ALBUM)!.needs_rotation = true;
    await rotate(shareById(ALBUM)!);
    srv.as(member);
    await loadShares();
    srv.refuseNextAdd = true;
    const before = srv.log.length;
    await addPlanned(shareById(ALBUM)!, planAdd([photo(7)], false), false);
    const puts = srv.log.slice(before).filter((x) => x.method === "PUT" && x.path.endsWith("/items"));
    expect(puts.map((x) => x.body.epoch)).toEqual([2, 2]);
    expect(srv.log.slice(before).some((x) => x.method === "GET" && x.path === "/api/shares")).toBe(true);
    expect(srv.shares.get(ALBUM)!.rows.has(photo(7).id)).toBe(true);
  });
});

describe("planning what goes in (§3.6)", () => {
  it("places off: photos with a place go without their original; a video with one is asked about", () => {
    const pic = photo(1, { gps: { lat: 1, lon: 1 } });
    const vid = photo(2, { gps: { lat: 1, lon: 1 } }, "video");
    const plainVid = photo(3, { gps_read: true }, "video");
    const locked = photo(4, { locked: true });
    const theirs = { ...photo(5), src: { key: "s:x" } } as Item;
    const broken = { ...photo(6), broken: true } as Item;
    const off = planAdd([pic, vid, plainVid, locked, theirs, broken], false);
    expect(off.add.map((a) => [a.it.id, a.orig])).toEqual([[pic.id, 0], [plainVid.id, 1]]);
    expect(off.videosWithPlace).toBe(1);
    expect(off.leftOut).toEqual([vid]);
    expect(off.skipped).toBe(3);
    expect(planAdd([vid], false, "share").add).toEqual([{ it: vid, orig: 1 }]);
    expect(planAdd([vid], false, "preview").add).toEqual([{ it: vid, orig: 0 }]);
    const on = planAdd([pic, vid], true);
    expect(on.add.map((a) => a.orig)).toEqual([1, 1]);
    expect(on.withoutOriginal).toBe(0);
  });

  it("a place removed from a photo keeps its original back, places included or not: the file holds the place", () => {
    const removed = photo(1, { orig: { gps: { lat: 47, lon: 8 } } } as any);
    const vid = photo(2, { orig: { gps: { lat: 47, lon: 8 } } } as any, "video");
    const plan = planAdd([removed, vid], false);
    // the video goes as its still: its file holds the place the person took out
    expect(plan.add.map((a) => [a.it.id, a.orig])).toEqual([[removed.id, 0], [vid.id, 0]]);
    expect(plan.withoutOriginal).toBe(2);
    expect(plan.leftOut).toEqual([]);
    // with places included too: the person took this place out
    expect(planAdd([removed], true).add[0].orig).toBe(0);
  });

  it("a video never read for a place is asked about without places (its file may hold one)", () => {
    const old = photo(1, {}, "video");
    expect(planAdd([old], false).leftOut).toEqual([old]);
    expect(planAdd([old], true).add).toEqual([{ it: old, orig: 1 }]);
  });

  it("a place moved after sharing: members keep the new place, but lose the original that holds the old one", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const p = photo(1, { gps: { lat: 3, lon: 4 } });
    await addPlanned(shareById(ALBUM)!, planAdd([p], true), true);
    expect(srv.shares.get(ALBUM)!.rows.get(p.id)!.orig).toBe(true);
    await updateSharedCopies(p, { ...p.meta!, gps: { lat: 9, lon: 9 }, orig: { gps: { lat: 3, lon: 4 } }, mv: 2 } as ItemMeta);
    expect(srv.shares.get(ALBUM)!.rows.get(p.id)!.orig).toBe(false);
    srv.as(member);
    await loadShares();
    const [it] = await loadShareItems(shareById(ALBUM)!);
    expect(it.meta!.gps).toEqual({ lat: 9, lon: 9 });
    expect(it.noOriginal).toBe(true);
  });

  it("a date changed after sharing takes the original away too", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const p = photo(1);
    await addPlanned(shareById(ALBUM)!, planAdd([p], false), false);
    await updateSharedCopies(p, { ...p.meta!, capture_ts: 5, orig: { capture_ts: p.meta!.capture_ts }, mv: 2 } as ItemMeta);
    expect(srv.shares.get(ALBUM)!.rows.get(p.id)!.orig).toBe(false);
  });

  it("a row the server made up with an own photo's id gets nothing of the photo (its key isn't the photo's)", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(owner);
    await loadShares();
    const sh = shareById(ALBUM)!;
    const secret = photo(7, { gps: { lat: 47.3, lon: 8.5 }, name: "private.jpg" });
    // the server lists the private photo in the share as the owner's, under a key it (and a member) know
    const fake = s.randombytes_buf(32);
    srv.shares.get(ALBUM)!.rows.set(secret.id, {
      id: secret.id, kind: "image", size: 1000, segment_count: 1, has_thumb: true, has_preview: true, created_at: 1, added_by: owner.id, added_at: 2,
      key_wrap: b64(s, wrapShareItemKey(s, fake, shareKeyOf(sh), ALBUM, sh.epoch, secret.id)),
      meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf({ ...secret.meta!, name: "x", gps: { lat: 0, lon: 0 }, mv: 0 } as never, true), fake, ALBUM, secret.id)), orig: true,
    } as never);
    await updateSharedCopies(secret, { ...secret.meta!, name: "still-private.jpg", mv: 3 } as ItemMeta);
    await upkeep([{ ...secret, meta: { ...secret.meta!, mv: 3 } as ItemMeta }]);
    expect(srv.metaPuts.filter((x) => x.item === secret.id)).toEqual([]);
  });

  it("a copy that claims a place the photo never had doesn't turn places on", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const sh = shareById(ALBUM)!;
    const p = photo(8, { gps: { lat: 47.3, lon: 8.5 } });
    await addPlanned(sh, planAdd([p], false), false);
    // the server (with a member who has the photo's key) puts a copy with some place in the row
    const row = srv.shares.get(ALBUM)!.rows.get(p.id)!;
    row.meta_enc = b64(s, encryptSharedMeta(s, sharedMetaOf({ ...p.meta!, gps: { lat: 1, lon: 1 } } as never, true), p.itemKey!, ALBUM, p.id));
    await updateSharedCopies(p, { ...p.meta!, name: "renamed.jpg", mv: 2 } as ItemMeta);
    srv.as(member);
    await loadShares();
    const [it] = await loadShareItems(shareById(ALBUM)!);
    expect(it.meta!.name).toBe("renamed.jpg");
    expect(it.meta!.gps).toBeUndefined();
  });

  it("an own photo moved into the locked folder leaves the owner's shared album view; members still see it", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const kept = photo(11), hidden = photo(12);
    await addPlanned(shareById(ALBUM)!, planAdd([kept, hidden], false), false);
    // the owner moves one into the locked folder: only its own metadata changes, the share keeps it
    const library = [kept, { ...hidden, meta: withFolder(hidden.meta!, "locked") } as Item];
    const { locked } = splitLocked(library);
    expect(locked.map((i) => i.id)).toEqual([hidden.id]);
    const ownView = await loadShareItems(shareById(ALBUM)!);
    expect(ownView.map((i) => i.id).sort()).toEqual([kept.id, hidden.id].sort());
    expect(withoutLocked(ownView, locked).map((i) => i.id)).toEqual([kept.id]);
    // the member's library has nothing locked: both photos stay in their view
    srv.as(member);
    await loadShares();
    const memberView = await loadShareItems(shareById(ALBUM)!);
    expect(withoutLocked(memberView, []).map((i) => i.id).sort()).toEqual([kept.id, hidden.id].sort());
  });

  it("unlock upkeep never adds album photos the server lists; the album screen offers them", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const sh = shareById(ALBUM)!;
    const listed = photo(9), archived = photo(10, { archived: true });
    await upkeep([listed, archived]);
    expect(srv.shares.get(ALBUM)!.rows.size).toBe(0);
    expect(missingFromShare(sh, { itemIds: [listed.id, archived.id] }, [listed, archived], [])).toEqual([listed]);
  });

  it("an album's photos as the server lists them are offered without archived, trashed, locked or others' photos", () => {
    const listed = photo(11), archived = photo(12, { archived: true }), locked = photo(13, { locked: true });
    const trashed = { ...photo(14), trashed_at: 5 }, copy: Item = { ...photo(15), src: {} as Item["src"] };
    const lib = [listed, archived, locked, trashed, copy];
    expect(albumPhotos([listed.id, archived.id, locked.id, trashed.id, copy.id, "00".repeat(16), listed.id], lib)).toEqual([listed]);
  });

  it("a change of the offered list keeps what was left out and never selects a photo new to it", () => {
    // a, b, c shown; the person left b out; a refresh drops c and adds d, and lists b again
    expect([...keepPicked(new Set(["a", "c"]), ["a", "b", "d"])]).toEqual(["a"]);
    expect(keepPicked(new Set(), ["a", "b"]).size).toBe(0);
  });

  it("an edit updates the shared copy, keeping the place out when it was left out", async () => {
    await sharedWithMember();
    srv.as(owner);
    await loadShares();
    const p = photo(1, { gps: { lat: 3, lon: 4 } });
    await addPlanned(shareById(ALBUM)!, planAdd([p], false), false);
    await updateSharedCopies(p, { ...p.meta!, name: "renamed.jpg", mv: 2 } as ItemMeta);
    srv.as(member);
    await loadShares();
    const [it] = await loadShareItems(shareById(ALBUM)!);
    expect(it.meta!.name).toBe("renamed.jpg");
    expect(it.meta!.gps).toBeUndefined();
  });
});

// The owner's device decides that a new key is due from what it did and from the roster it signed (crypto/
// rotationDue.ts); the server's needs_rotation is only a hint. Here the server never sets it.
describe("a new key without the server's word (§3.8)", () => {
  it("removing a member makes epoch 2 at once, though the server never says a new key is due", async () => {
    await sharedWithMember(ROLE.add);
    srv.quiet = true;
    srv.as(owner);
    await loadShares();
    await addPlanned(shareById(ALBUM)!, planAdd([photo(1)], false), false);
    await removeMember(shareById(ALBUM)!, member.id);
    const fake = srv.shares.get(ALBUM)!;
    expect([fake.epoch, fake.needs_rotation]).toEqual([2, false]);
    expect(shareById(ALBUM)!.keyDue).toBe(false);
    expect((await loadShareItems(shareById(ALBUM)!)).map((i) => !!i.broken)).toEqual([false]);
  });

  it("a removal whose new key couldn't be made is made at the next unlock, also after a lock", async () => {
    await sharedWithMember(ROLE.add);
    srv.quiet = true;
    srv.as(owner);
    await loadShares();
    const fetch0 = globalThis.fetch;
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) =>
      String(path).endsWith("/rotate") ? new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } }) : fetch0(path, init));
    await expect(removeMember(shareById(ALBUM)!, member.id)).rejects.toThrow();
    vi.stubGlobal("fetch", fetch0);
    const fake = srv.shares.get(ALBUM)!;
    expect(fake.epoch).toBe(1);
    forgetShares(); // the lock: the note stays on the device
    await loadShares();
    expect(shareById(ALBUM)!.keyDue).toBe(true);
    const r = await upkeep([]);
    expect(r.rotations).toEqual([]);
    expect([fake.epoch, shareById(ALBUM)!.keyDue]).toEqual([2, false]);
  });

  it("a made-up higher epoch from the server doesn't clear the note; back at the real epoch the new key is still due", async () => {
    await sharedWithMember(ROLE.add);
    srv.quiet = true;
    srv.as(owner);
    await loadShares();
    const fetch0 = globalThis.fetch;
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) =>
      String(path).endsWith("/rotate") ? new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } }) : fetch0(path, init));
    await expect(removeMember(shareById(ALBUM)!, member.id)).rejects.toThrow();
    vi.stubGlobal("fetch", fetch0);
    const fake = srv.shares.get(ALBUM)!;
    expect(fake.epoch).toBe(1);
    fake.epoch = 2; // listed once at an epoch nothing was signed for: the share fails its checks
    await loadShares();
    expect(shareById(ALBUM)!.problem).toBeTruthy();
    fake.epoch = 1; // then the real epoch again, without needs_rotation
    await loadShares();
    expect(shareById(ALBUM)!.problem).toBeUndefined();
    expect(shareById(ALBUM)!.keyDue).toBe(true);
  });

  it("a member the server stops listing (still in the album there): a new key, which they don't get; the next roster can't erase it", async () => {
    await sharedWithMember(ROLE.add);
    const k = (await checkIdentity(srv.published.get(other.id)!))!;
    srv.as(owner);
    await loadShares();
    await pinContact(k.id);
    await invite(shareById(ALBUM)!, k.id, ROLE.view);
    srv.quiet = true;
    srv.hidden.add(member.id);
    await loadShares();
    expect(shareById(ALBUM)!.keyDue).toBe(true);
    // a role change signs a roster at epoch 1 without the member: the reason for the new key is noted, not lost
    await setRole(shareById(ALBUM)!, other.id, ROLE.add);
    expect(decodeRoster(unb64(s, srv.shares.get(ALBUM)!.roster)).members.map((m) => m.userId)).toEqual([other.id]);
    expect(shareById(ALBUM)!.keyDue).toBe(true);
    // the owner's next add makes the new key first; nothing goes in under the old one
    const p = photo(5);
    expect(await addPlanned(shareById(ALBUM)!, planAdd([p], false), false)).toBe(1);
    const fake = srv.shares.get(ALBUM)!;
    expect(fake.epoch).toBe(2);
    expect(srv.log.filter((x) => x.method === "PUT" && x.path === `/api/shares/${ALBUM}/items`).at(-1)!.body.epoch).toBe(2);
    // the hidden member's grant is still the one of epoch 1: epoch 2's key isn't theirs
    expect(() => openGrant(s, unb64(s, fake.members.get(member.id)!.grant), kemKeyPair(s, member.master).sk, ALBUM, member.id, 2)).toThrow();
    expect(openGrant(s, unb64(s, fake.members.get(other.id)!.grant), kemKeyPair(s, other.master).sk, ALBUM, other.id, 2)).toHaveLength(32);
  });

  it("a changed key still stops the new key; it stays due", async () => {
    await sharedWithMember(ROLE.add);
    const k = (await checkIdentity(srv.published.get(other.id)!))!;
    srv.as(owner);
    await loadShares();
    await pinContact(k.id);
    await invite(shareById(ALBUM)!, k.id, ROLE.view);
    srv.quiet = true;
    srv.published.set(other.id, makeAccount(s, 3, "other@example.org", 97).pub); // the server swaps the staying member's key
    srv.as(owner);
    await loadShares();
    await expect(removeMember(shareById(ALBUM)!, member.id)).rejects.toThrow(/isn't the one you shared with/);
    expect(srv.shares.get(ALBUM)!.epoch).toBe(1);
    await loadShares();
    expect(shareById(ALBUM)!.keyDue).toBe(true);
    const r = await upkeep([]);
    expect(r.rotations.map((x) => x.share.id)).toEqual([ALBUM]);
    expect(srv.shares.get(ALBUM)!.epoch).toBe(1);
  });
});

describe("an edit while a share isn't verified (§3.6)", () => {
  it("a place removed still leaves the shared copy, and the original goes; nothing new reaches it", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(member);
    await loadShares();
    const p = photo(1, { gps: { lat: 3, lon: 4 } });
    await addPlanned(shareById(ALBUM)!, planAdd([p], true), true);
    expect(srv.shares.get(ALBUM)!.rows.get(p.id)!.orig).toBe(true);
    // the server hands out another key for the owner: the member's device refuses the share until they compare
    srv.published.set(owner.id, makeAccount(s, 1, "owner@example.org", 99).pub);
    srv.as(member);
    await loadShares();
    expect(shareById(ALBUM)!.problem).toBe("changed_key");
    await updateSharedCopies(p, { ...p.meta!, gps: undefined, name: "new-name.jpg", orig: { gps: { lat: 3, lon: 4 } }, mv: 2 } as ItemMeta);
    const row = srv.shares.get(ALBUM)!.rows.get(p.id)!;
    expect(row.orig).toBe(false);
    const copy = decryptSharedMeta(s, unb64(s, row.meta_enc), p.itemKey!, ALBUM, p.id) as unknown as Record<string, unknown>;
    expect(copy.gps).toBeUndefined();
    expect(copy.name).toBe(p.meta!.name); // the new name waits until the share checks out again
    // the catch-up at unlock has nothing more to take away
    const puts = srv.metaPuts.length;
    await upkeep([{ ...p, meta: { ...p.meta!, gps: undefined, orig: { gps: { lat: 3, lon: 4 } }, mv: 2 } as ItemMeta }]);
    expect(srv.metaPuts.length).toBe(puts);
  });

  it("a row whose copy doesn't open under the photo's own key gets nothing", async () => {
    await sharedWithMember(ROLE.add);
    srv.as(member);
    await loadShares();
    const p = photo(2, { gps: { lat: 3, lon: 4 } });
    await addPlanned(shareById(ALBUM)!, planAdd([p], true), true);
    srv.published.set(owner.id, makeAccount(s, 1, "owner@example.org", 99).pub);
    srv.as(member);
    await loadShares();
    const other = { ...p, itemKey: s.randombytes_buf(32) };
    await updateSharedCopies(other, { ...p.meta!, gps: undefined, orig: { gps: { lat: 3, lon: 4 } }, mv: 2 } as ItemMeta);
    expect(srv.metaPuts).toEqual([]);
  });
});
