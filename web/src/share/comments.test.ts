import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { segmentCount } from "../crypto/file";
import { ROLE } from "../crypto/share";
import { commentKey, encryptComment, openPrevCommentKey, signComment } from "../crypto/comment";
import { signingKeys } from "../crypto/sign";
import { mem } from "../state";
import type { Item } from "../items";
import type { ItemMeta } from "../media";
import { checkIdentity, pinContact } from "../contacts";
import { accept, addPlanned, createShare, invite, loadShares, planAdd, removeMember, shareById, shareKeyOf } from "../shares";
import { canDeleteComment, commentsOf, deleteComment, heartsOf, loadComments, markSeen, postComment, setHeart, unreadIn } from "../comments";
import { loadStanding } from "./safety";
import { FakeServer, hexId, makeAccount, type Account } from "./fakeserver";

// Comments and hearts in a shared album (docs/SHARING.md section 18) against a server held in memory: written and
// signed on one account, checked and opened on the others; kept readable over a new key; a tampered or unsigned
// comment never shows its text; blocked people hidden; the delete rights; what counts as new.

let s: Sodium, srv: FakeServer, owner: Account, member: Account, third: Account;
const ALBUM = hexId(0xa1b);

function photo(n: number): Item {
  const size = 1000;
  return {
    id: hexId(0x1000 + n), kind: "image", size, segment_count: segmentCount(size), created_at: 1, has_thumb: true, has_preview: true,
    itemKey: s.randombytes_buf(32), meta: { name: `p${n}.jpg`, mime: "image/jpeg", size, lastModified: 5, capture_ts: 1000 + n, gps_read: true } as ItemMeta,
  } as Item;
}

async function join(a: Account, role = ROLE.view) {
  srv.as(owner);
  await loadShares();
  const k = (await checkIdentity(srv.published.get(a.id)!))!;
  await pinContact(k.id);
  await invite(shareById(ALBUM)!, k.id, role);
  srv.as(a);
  await accept((await loadShares()).find((x) => x.id === ALBUM)!);
}

async function album(a: Account) {
  srv.as(a);
  const sh = (await loadShares()).find((x) => x.id === ALBUM)!;
  await loadComments(sh);
  return sh;
}

beforeEach(async () => {
  s = await getSodium();
  srv = new FakeServer(s);
  srv.install(vi);
  vi.stubGlobal("window", { dispatchEvent: () => true });
  owner = srv.add(makeAccount(s, 1, "owner@example.org", 11));
  member = srv.add(makeAccount(s, 2, "member@example.org", 12));
  third = srv.add(makeAccount(s, 3, "third@example.org", 13));
  srv.as(owner);
  const sh = await createShare({ id: ALBUM, name: "Holidays" });
  await addPlanned(sh, planAdd([photo(1)], false), false);
  await join(member);
});
afterEach(() => { vi.unstubAllGlobals(); mem.masterKey = null; mem.me = null; });

describe("comments", () => {
  it("a member's comments on a photo and on the album open and verify for the owner; nothing readable goes to the server", async () => {
    let sh = await album(member);
    await postComment(sh, photo(1).id, "Schön! 🌅");
    await postComment(sh, null, "Thanks for sharing");
    const post = srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/comments"));
    expect(post).toHaveLength(2);
    expect(JSON.stringify(post)).not.toContain("Thanks");
    sh = await album(owner);
    const { views } = await commentsOf(sh);
    expect(views).toHaveLength(2); // the same second: in id order, either way round
    expect(views.map((v) => [v.itemId, v.text, v.status, v.authorId])).toEqual(expect.arrayContaining([
      [photo(1).id, "Schön! 🌅", "ok", member.id],
      [null, "Thanks for sharing", "ok", member.id],
    ]));
  });

  it("refuses text that isn't a comment before anything is sent", async () => {
    const sh = await album(member);
    await expect(postComment(sh, null, "   ")).rejects.toThrow(/1 to 1,000/);
    await expect(postComment(sh, null, "x".repeat(1001))).rejects.toThrow(/1 to 1,000/);
    expect(srv.log.some((l) => l.path.endsWith("/comments") && l.method === "POST")).toBe(false);
  });

  it("stay readable over a new key: the old epoch's comment key comes along under the new one", async () => {
    await join(third);
    let sh = await album(member);
    await postComment(sh, null, "before the new key");
    sh = await album(owner);
    const epoch = sh.epoch;
    const oldKey = shareKeyOf(sh).slice();
    await removeMember(sh, third.id);
    sh = (await loadShares()).find((x) => x.id === ALBUM)!;
    expect(sh.epoch).toBe(epoch + 1);
    // the commit carried the chain link: K_C(old) under K_C(new)
    const commit = srv.log.find((l) => l.path.endsWith("/rotate/commit"))!;
    const prev = openPrevCommentKey(s, unb64(s, commit.body.prev_wrap), commentKey(s, shareKeyOf(sh), sh.epoch), ALBUM, epoch);
    expect(s.memcmp(prev, commentKey(s, oldKey, epoch))).toBe(true);
    // the remaining member reads the old comment and writes under the new key
    sh = await album(member);
    expect(sh.epoch).toBe(epoch + 1);
    await postComment(sh, null, "after");
    const { views } = await commentsOf(sh);
    expect(views.map((v) => [v.text, v.status]).sort()).toEqual([["after", "ok"], ["before the new key", "ok"]]); // maybe the same second
  });

  it("a removed member who kept the old key can't add comments that pass as theirs from before, with the server's help", async () => {
    await join(third);
    let sh = await album(third);
    await postComment(sh, null, "really from before");
    sh = await album(owner);
    const epoch = sh.epoch;
    const oldKey = shareKeyOf(sh).slice();
    await removeMember(sh, third.id);
    // the server lists a new row the former member made under the old key, signed by them, dated before the removal
    const id = hexId(0xbad), ts = 1_000;
    const place = { shareId: ALBUM, epoch, itemId: null, commentId: id, authorId: third.id, ts };
    const ck = commentKey(s, oldKey, epoch);
    const ct = encryptComment(s, "added later", ck, place);
    const f = srv.shares.get(ALBUM)!;
    f.comments!.set(id, { id, item_id: "", author_id: third.id, epoch, ts, ct: b64(s, ct), sig: b64(s, signComment(s, signingKeys(s, third.master), place, ct)), created_at: ts, rev: (f.crev = (f.crev ?? 0) + 1) });
    for (const who of [owner, member]) {
      sh = await album(who);
      const { views } = await commentsOf(sh);
      expect(views.map((v) => [v.authorId, v.text, v.status])).toEqual([[third.id, null, "unverified"], [third.id, null, "unverified"]]);
    }
  });

  it("a comment from before a new key made without the chain (an older app) shows as unreadable, not as text", async () => {
    let sh = await album(owner); // by someone still in the album (a former member's shows as not verified anyway)
    await postComment(sh, null, "old");
    await removeMember(sh, member.id);
    srv.shares.get(ALBUM)!.chain = new Map(); // an older app sent no prev_wrap
    sh = await album(owner);
    const { views } = await commentsOf(sh);
    expect(views.map((v) => [v.text, v.status])).toEqual([[null, "unreadable"]]);
  });

  it("a comment the server changed, moved or made up shows as couldn't be verified, never its text", async () => {
    let sh = await album(member);
    await postComment(sh, photo(1).id, "real");
    await postComment(sh, null, "moved");
    const cs = srv.shares.get(ALBUM)!.comments!;
    const [a, b] = [...cs.values()];
    const ct = unb64(s, a.ct); ct[40] ^= 1;
    a.ct = b64(s, ct); // altered
    b.item_id = photo(1).id; // moved from the album to a photo
    cs.set(hexId(0xc0), { ...b, id: hexId(0xc0), author_id: third.id, rev: 99 }); // attributed to someone else
    srv.shares.get(ALBUM)!.crev = 99;
    sh = await album(owner);
    const { views } = await commentsOf(sh);
    expect(views).toHaveLength(3);
    for (const v of views) { expect(v.status).toBe("unverified"); expect(v.text).toBeNull(); }
  });

  it("only the author deletes a comment, and the owner any", async () => {
    let sh = await album(member);
    await postComment(sh, null, "mine");
    let { views } = await commentsOf(sh);
    expect(canDeleteComment(sh, views[0])).toBe(true);
    sh = await album(owner);
    await postComment(sh, null, "the owner's");
    ({ views } = await commentsOf(sh));
    expect(views.every((v) => canDeleteComment(sh, v))).toBe(true);
    sh = await album(member);
    ({ views } = await commentsOf(sh));
    expect(canDeleteComment(sh, views.find((v) => v.text === "the owner's")!)).toBe(false);
    sh = await album(owner);
    ({ views } = await commentsOf(sh));
    await deleteComment(sh, views.find((v) => v.text === "mine")!.id);
    ({ views } = await commentsOf(sh));
    expect(views.map((v) => v.text)).toEqual(["the owner's"]);
  });

  it("a blocked person's comments and hearts aren't shown to the one who blocked them", async () => {
    let sh = await album(member);
    await postComment(sh, null, "hello");
    await setHeart(sh, photo(1).id, true);
    srv.blocks.set(owner.id, new Set([member.id]));
    sh = await album(owner);
    await loadStanding();
    await loadComments(sh);
    expect((await commentsOf(sh)).views).toHaveLength(0);
    expect(heartsOf(ALBUM, photo(1).id).count).toBe(0);
  });

  it("hearts: given, counted, taken back", async () => {
    let sh = await album(member);
    await setHeart(sh, photo(1).id, true);
    expect(heartsOf(ALBUM, photo(1).id)).toEqual({ count: 1, mine: true, who: [member.id] });
    sh = await album(owner);
    await setHeart(sh, photo(1).id, true);
    expect(heartsOf(ALBUM, photo(1).id).count).toBe(2);
    expect(heartsOf(ALBUM, photo(1).id).mine).toBe(true);
    await setHeart(sh, photo(1).id, false);
    expect(heartsOf(ALBUM, photo(1).id)).toEqual({ count: 1, mine: false, who: [member.id] });
  });

  it("a new key made meanwhile: written once more under it", async () => {
    const sh = await album(member);
    srv.refuseNextAdd = true;
    await postComment(sh, null, "retry");
    expect(srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/comments"))).toHaveLength(2);
    expect((await commentsOf(shareById(ALBUM)!)).views.map((v) => v.text)).toEqual(["retry"]);
  });

  it("counts what's new from others until the album's comments were shown", async () => {
    let sh = await album(member);
    await postComment(sh, null, "one");
    await postComment(sh, photo(1).id, "two");
    sh = await album(owner);
    await postComment(sh, null, "own");
    let { views } = await commentsOf(sh);
    expect(unreadIn(s, ALBUM, views)).toBe(2);
    expect(unreadIn(s, ALBUM, views, null)).toBe(1);
    markSeen(s, ALBUM, views);
    expect(unreadIn(s, ALBUM, views)).toBe(0);
    srv.clock = () => Math.floor(Date.now() / 1000) + 10;
    sh = await album(member);
    await postComment(sh, null, "three");
    sh = await album(owner);
    ({ views } = await commentsOf(sh));
    expect(unreadIn(s, ALBUM, views)).toBe(1);
  });
});
