// Share links end to end in memory (docs/SHARING.md section 4): the owner's device makes, lists, copies and revokes
// links (linkowner.ts, with a new album key after a revoke: shares.ts's rotate) against a stand-in server (testserver.ts), and
// the link page (linkclient.ts) opens them with only the link, as someone without an account. Crypto is real.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { newItemKey, encryptThumb, encryptPreview } from "../crypto/item";
import { encryptSegment } from "../crypto/file";
import { kemKeyPair } from "../crypto/sealed";
import { fingerprint, identityPayload, sign, signingKeys, SIGN_LABEL } from "../crypto/sign";
import { decodeRoster, hash32, openGrant, openOwnShareKey, sealGrant, unwrapShareItemKey, wrapShareItemKey, ROLE } from "../crypto/share";
import { linkKey, linkKeyFrom, parseLinkFragment, wrapLinkOwnerCopy } from "../crypto/link";
import { accountMe } from "../test-account";
import { mem, type Me } from "../state";
import type { Item } from "../items";
import { TestServer } from "./testserver";
import { createAlbumLink, createSelectionLink, linkAddress, loadMyLinks, nextRoster, ownerLinkKey, revokeLink, signRoster } from "./linkowner";
import { addPlanned, forgetShares, loadShares as loadShareStore, noteSeq, planAdd, rotateShareById, runRotations, ShareError } from "../shares";
import { forgetContacts } from "../contacts";
import { forgetSigning } from "../sigkey";
import { findLink, LinkError, listItems, openLink, originalBytes, previewBytes, thumbsBatch } from "./linkclient";

const ORIGIN = "https://photos.example.test";
let s: Sodium;
let srv: TestServer;
let master: Uint8Array;
const OWNER = "a".repeat(32);
const MEMBER = "b".repeat(32);
beforeAll(async () => { s = await getSodium(); });

/** An account as kem.ts leaves it at unlock: its X-Wing key published; no signing key yet (sigkey.ts publishes it). */
function account(id: string, email: string, m: Uint8Array): Me {
  const a = accountMe(s, m, { id, email, role: "user" }, id.charCodeAt(0));
  const kem = b64(s, kemKeyPair(s, m).pk);
  srv.addUser({ id, email, sig_pubkey: "", identity_sig: "", pubkey: a.pubkey, kem_pubkey: kem });
  return { user: { id, email, role: "user" }, csrf: "", kdf: { alg: "argon2id13", v: 1, ops: 3, mem: 64 << 20, salt: "" }, wrapped_master_pw: "", wrapped_privkey: a.wrapped_privkey, pubkey: a.pubkey, kem_pubkey: kem, sig_pubkey: "", session_id: "s" + id } as Me;
}

beforeEach(() => {
  forgetShares(); forgetContacts(); forgetSigning(true);
  srv = new TestServer(s);
  vi.stubGlobal("fetch", srv.fetch);
  vi.stubGlobal("location", { origin: ORIGIN });
  master = s.randombytes_buf(32);
  mem.masterKey = master;
  mem.me = account(OWNER, "owner@x.org", master);
  srv.me = OWNER;
});
afterEach(() => { vi.unstubAllGlobals(); mem.masterKey = null; mem.me = null; });

let n = 0;
const newIdT = () => (++n).toString(16).padStart(32, "0");
const plainOf = (id: string) => new TextEncoder().encode(`the original of ${id}`);

function item(kind: Item["kind"] = "image", extra: Record<string, unknown> = {}): Item {
  const id = newIdT();
  const key = newItemKey(s);
  const plain = plainOf(id);
  srv.blobs.set(id, {
    kind, size: plain.length, segment_count: 1, segments: [encryptSegment(s, key, id, 0, 1, plain.length, plain)],
    thumb: encryptThumb(s, new TextEncoder().encode("thumb " + id), key, id), preview: encryptPreview(s, new TextEncoder().encode("preview " + id), key, id),
  });
  return {
    id, kind, size: plain.length, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, itemKey: key,
    meta: { name: `${id.slice(-3)}.jpg`, mime: kind === "video" ? "video/mp4" : "image/jpeg", size: plain.length, lastModified: 1, capture_ts: 1000, make: "Camera", ...(kind === "image" ? { gps_read: true } : {}), ...extra }, // a JPEG read at upload
  } as Item;
}

/** What someone with only the link does. */
async function holder(url: string, password?: string) {
  const f = parseLinkFragment(s, new URL(url).hash)!;
  const start = await findLink(s, f);
  const link = await openLink(s, f, start, password);
  return { start, link, items: await listItems(link) };
}
const linkCalls = () => srv.calls.filter((c) => c.path.startsWith("/api/link/"));

describe("a link for photos picked in the library", () => {
  test("opens with the link alone: names, previews, originals only where allowed, no place without consent", async () => {
    const plain = item(), placed = item("image", { gps: { lat: 47.4, lon: 8.5 } }), video = item("video", { gps: { lat: 1, lon: 2 } });
    const { url, shareId } = await createSelectionLink([plain, placed, video], "Trip photos", { days: 7 });
    expect(url).toMatch(/^https:\/\/photos\.example\.test\/s#[A-Za-z0-9_-]{43}$/);
    const frag = url.split("#")[1];
    // the link's secret never reaches the server, in any request
    expect(srv.calls.some((c) => String(c.init.body ?? "").includes(frag) || c.path.includes(frag))).toBe(false);
    expect(srv.shares.get(shareId)!.kind).toBe("selection");
    expect([...srv.shares.get(shareId)!.links.values()][0].expires_at).toBeGreaterThan(Date.now() / 1000 + 6.9 * 86400);

    const { link, items } = await holder(url);
    expect(link.name).toBe("Trip photos");
    expect(link.shareId).toBe(shareId);
    const by = new Map(items.map((i) => [i.id, i]));
    expect(by.size).toBe(3);
    expect(by.get(plain.id)!.orig).toBe(true);
    expect(by.get(placed.id)!.orig).toBe(false); // an image with a place: preview only
    expect(by.get(video.id)!.orig).toBe(false); // a video with a place: its still only
    expect(by.get(placed.id)!.meta!.gps).toBeUndefined();
    expect((by.get(plain.id)!.meta as unknown as Record<string, unknown>).make).toBeUndefined(); // the allow-list
    expect(new TextDecoder().decode((await originalBytes(link, by.get(plain.id)!))[0])).toBe(new TextDecoder().decode(plainOf(plain.id)));
    await expect(originalBytes(link, by.get(placed.id)!)).rejects.toThrow();
    expect(new TextDecoder().decode(await previewBytes(link, by.get(placed.id)!))).toBe("preview " + placed.id);
    expect((await thumbsBatch(link, [plain.id, "f".repeat(32)])).map((x) => x !== null)).toEqual([true, false]);
    // the link page's requests: no cookie, the token in X-CF-Link, never an account's CSRF token
    for (const c of linkCalls()) {
      expect(c.init.credentials).toBe("omit");
      expect(new Headers(c.init.headers).has("X-CSRF-Token")).toBe(false);
    }
  });

  test("with places included, the place and the original go along", async () => {
    const placed = item("image", { gps: { lat: 47.4, lon: 8.5 } });
    const { url } = await createSelectionLink([placed], "x", { days: 0, includePlaces: true });
    const { items } = await holder(url);
    expect(items[0].orig).toBe(true);
    expect(items[0].meta!.gps).toEqual({ lat: 47.4, lon: 8.5 });
  });

  test("a password: asked for, a wrong one refused, the right one opens", async () => {
    const { url } = await createSelectionLink([item()], "x", { days: 1, password: "correct horse" });
    const f = parseLinkFragment(s, new URL(url).hash)!;
    const start = await findLink(s, f);
    expect(start.kdf).not.toBeNull();
    await expect(openLink(s, f, start, "wrong horse")).rejects.toMatchObject({ problem: "wrong" });
    await expect(openLink(s, f, start)).rejects.toBeInstanceOf(LinkError);
    const link = await openLink(s, f, start, "correct horse");
    expect((await listItems(link)).length).toBe(1);
  });

  test("locked, broken and unreadable items are left out; nothing at all refuses", async () => {
    const locked = item("image", { locked: true });
    await expect(createSelectionLink([locked, { ...item(), broken: true }], "x", { days: 7 })).rejects.toThrow(/can be shared/);
    expect(srv.shares.size).toBe(0);
  });

  test("revoking its only link removes the selection; the link stops working", async () => {
    const { url, shareId, linkId } = await createSelectionLink([item()], "x", { days: 7 });
    const h = await holder(url);
    expect(await revokeLink(shareId, linkId)).toEqual({ rotated: true, droppedLinks: 0, droppedRows: 0 });
    expect(srv.shares.has(shareId)).toBe(false);
    await expect(listItems(h.link)).rejects.toMatchObject({ problem: "ended" });
    await expect(findLink(s, parseLinkFragment(s, new URL(url).hash)!)).rejects.toMatchObject({ problem: "gone" });
  });
});

describe("album links", () => {
  test("an album not shared yet becomes a share with its photos; listed, copied again with the same address", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    const photos = [item(), item("video")];
    const { url, linkId } = await createAlbumLink(album, photos, { days: 30 });
    const sh = srv.shares.get(album.id)!;
    expect(sh.kind).toBe("album");
    expect(sh.rows.size).toBe(2);
    const { link, items } = await holder(url);
    expect(link.name).toBe("Summer");
    expect(items.length).toBe(2);
    const mine = await loadMyLinks();
    expect(mine.map((l) => [l.name, l.id, l.shareKind, l.hasPassword])).toEqual([["Summer", linkId, "album", false]]);
    expect(await linkAddress(album.id, linkId)).toBe(url);
    // a second link to the same album uses its share and key
    const second = await createAlbumLink(album, photos, { days: 0, password: "secret pw" });
    expect(srv.shares.get(album.id)!.links.size).toBe(2);
    expect((await holder(second.url, "secret pw")).items.length).toBe(2);
  });

  test("an album made a share for its link is a shared album: photos added later (the add path) show on the link", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    const { url } = await createAlbumLink(album, [item()], { days: 30 });
    const sh = (await loadShareStore()).find((x) => x.id === album.id)!;
    expect([sh.state, sh.kind, sh.problem]).toEqual(["owner", "album", undefined]);
    const later = item("image", { gps: { lat: 47.4, lon: 8.5 } });
    expect(await addPlanned(sh, planAdd([later], false), false)).toBe(1);
    const { items } = await holder(url);
    expect(items.map((i) => i.id).sort()).toEqual([...srv.shares.get(album.id)!.rows.keys()].sort());
    const seen = items.find((i) => i.id === later.id)!;
    expect([seen.orig, seen.meta?.gps]).toEqual([false, undefined]); // places off: no place, no original
  });

  test("the next roster's seq is above every mark the account keeps for the share, not only above the roster", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    await createAlbumLink(album, [item()], { days: 30 });
    const r = decodeRoster(unb64(s, srv.shares.get(album.id)!.roster));
    expect(nextRoster(r, {}).seq).toBe(r.seq + 1);
    noteSeq(s, album.id, r.seq + 4); // noted by another device of the account meanwhile
    expect(nextRoster(r, {}).seq).toBe(r.seq + 5);
  });

  test("the owner never signs on top of a roster it didn't sign", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    await createAlbumLink(album, [item()], { days: 30 });
    const sh = srv.shares.get(album.id)!;
    // the server swaps in a roster signed by someone else
    const other = signingKeys(s, s.randombytes_buf(32));
    const forged = nextRoster(decodeRoster(unb64(s, sh.roster)), {});
    forged.seq = sh.seq;
    Object.assign(sh, signRoster(s, other, forged));
    const before = srv.calls.length;
    await expect(createAlbumLink(album, [], { days: 30 })).rejects.toThrow();
    expect(srv.calls.slice(before).some((c) => c.method === "POST" && c.path.endsWith("/links"))).toBe(false);
  });

  test("a different sharing key on the server is never replaced from here", async () => {
    srv.users.get(OWNER)!.sig_pubkey = b64(s, signingKeys(s, s.randombytes_buf(32)).pk);
    (mem.me as Me & { sig_pubkey?: string }).sig_pubkey = srv.users.get(OWNER)!.sig_pubkey;
    await expect(createSelectionLink([item()], "x", { days: 7 })).rejects.toThrow(/sharing key/);
    expect(srv.calls.some((c) => c.path === "/api/me/sig-pubkey")).toBe(false);
  });
});

/** Puts a member into the share as the owner's invite would: grant sealed to their X-Wing key, a roster naming them. */
async function addMember(shareId: string) {
  const mm = s.randombytes_buf(32);
  const meM = account(MEMBER, "member@x.org", mm);
  const keys = signingKeys(s, mm);
  const kem = kemKeyPair(s, mm);
  const u = srv.users.get(MEMBER)!;
  u.sig_pubkey = b64(s, keys.pk); u.kem_pubkey = b64(s, kem.pk);
  u.identity_sig = b64(s, sign(s, keys, SIGN_LABEL.identity, identityPayload(MEMBER, "member@x.org", keys.pk, unb64(s, meM.pubkey), kem.pk)));
  const sh = srv.shares.get(shareId)!;
  const ks = openOwnShareKey(s, unb64(s, sh.owner_wrap), master, shareId, sh.epoch);
  const grant = sealGrant(s, ks, kem.pk, shareId, MEMBER, sh.epoch);
  const ownerKeys = signingKeys(s, master);
  const r = nextRoster(decodeRoster(unb64(s, sh.roster)), { members: [{ userId: MEMBER, fp: fingerprint(s, keys.pk), grantHash: hash32(s, grant), role: ROLE.add }] });
  Object.assign(sh, signRoster(s, ownerKeys, r), { seq: r.seq });
  sh.members.set(MEMBER, { state: "joined", grant: b64(s, grant), role: "add" });
  return { kem, keys };
}

describe("the owner's link actions check the roster's seq", () => {
  test("a roster the server rolled back to an older one the owner signed is refused before anything is signed", async () => {
    const album = { id: "d".repeat(32), name: "Autumn" };
    const photos = [item()];
    const first = await createAlbumLink(album, photos, { days: 7 });
    const sh = srv.shares.get(album.id)!;
    const old = { roster: sh.roster, roster_sig: sh.roster_sig, seq: sh.seq };
    const firstLink = sh.links.get(first.linkId)!;
    await createAlbumLink(album, photos, { days: 7 });
    expect(sh.seq).toBe(old.seq + 1);
    // the server hands out the older roster again, as if the second link had never been made
    for (const id of [...sh.links.keys()]) if (id !== first.linkId) sh.links.delete(id);
    sh.links.set(first.linkId, firstLink);
    Object.assign(sh, old);
    const before = srv.calls.length;
    await expect(revokeLink(album.id, first.linkId)).rejects.toThrow();
    await expect(createAlbumLink(album, photos, { days: 7 })).rejects.toThrow();
    expect(srv.calls.slice(before).some((c) => c.init.method === "DELETE" || (c.init.method === "POST" && c.path.endsWith("/links")))).toBe(false);
  });
});

describe("revoking an album link gives the album a new key", () => {
  test("other links (with a password too) and members get the new key; the revoked one stops", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    const photos = [item(), item()];
    const gone = await createAlbumLink(album, photos, { days: 7 });
    const withPw = await createAlbumLink(album, photos, { days: 7, password: "secret pw" });
    const kept = await createAlbumLink(album, photos, { days: 0 });
    const m = await addMember(album.id);
    const oldHolder = await holder(gone.url);

    const progress: string[] = [];
    expect(await revokeLink(album.id, gone.linkId, (t) => progress.push(t))).toEqual({ rotated: true, droppedLinks: 0, droppedRows: 0 });
    expect(progress).toEqual(["Securing the album…"]);
    const sh = srv.shares.get(album.id)!;
    expect(sh.epoch).toBe(2);
    expect(sh.needs_rotation).toBe(false);
    expect([...sh.links.keys()].sort()).toEqual([withPw.linkId, kept.linkId].sort());
    // the link with a password came along from the owner's copy (f || K_L), and still wants its password
    expect(unb64(s, sh.links.get(withPw.linkId)!.owner_copy)).toHaveLength(105);
    expect(unb64(s, sh.links.get(kept.linkId)!.owner_copy)).toHaveLength(73); // without a password: f alone, as on Android
    const p = await holder(withPw.url, "secret pw");
    expect(p.link.epoch).toBe(2);
    expect(p.items.filter((i) => !i.broken).length).toBe(2);
    await expect(holder(withPw.url, "secret pX")).rejects.toMatchObject({ problem: "wrong" });
    // the link that stays opens at the new epoch; every photo's key opens under the new album key
    const k = await holder(kept.url);
    expect(k.link.epoch).toBe(2);
    expect(k.items.filter((i) => !i.broken).length).toBe(2);
    const ks2 = openOwnShareKey(s, unb64(s, sh.owner_wrap), master, album.id, 2);
    for (const [id, row] of sh.rows) expect(unwrapShareItemKey(s, unb64(s, row.key_wrap), ks2, album.id, 2, id)).toHaveLength(32);
    // the member's new grant opens with their key, for epoch 2
    expect(b64(s, openGrant(s, unb64(s, sh.members.get(MEMBER)!.grant), m.kem.sk, album.id, MEMBER, 2))).toBe(b64(s, ks2));
    // the old link's holder has nothing any more; the old key opens none of the new wraps
    await expect(listItems(oldHolder.link)).rejects.toMatchObject({ problem: "ended" });
    const [id, row] = [...sh.rows][0];
    expect(() => unwrapShareItemKey(s, unb64(s, row.key_wrap), oldHolder.link.shareKey, album.id, 1, id)).toThrow();
    // the roster the owner signed lists exactly what is left
    const r = decodeRoster(unb64(s, sh.roster));
    expect([r.epoch, r.members.map((x) => x.userId), r.links.map((x) => x.linkId).sort()]).toEqual([2, [MEMBER], [withPw.linkId, kept.linkId].sort()]);
    expect(r.links.find((x) => x.linkId === withPw.linkId)!.hasPassword).toBe(true);
  });

  test("a link with a password whose owner copy is the first form (f alone) is revoked first, and counted", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    const gone = await createAlbumLink(album, [item()], { days: 7 });
    const old = await createAlbumLink(album, [], { days: 7, password: "secret pw" });
    const kept = await createAlbumLink(album, [], { days: 0 });
    const l = srv.shares.get(album.id)!.links.get(old.linkId)!;
    l.owner_copy = b64(s, wrapLinkOwnerCopy(s, parseLinkFragment(s, new URL(old.url).hash)!, master, old.linkId));
    expect(await revokeLink(album.id, gone.linkId)).toEqual({ rotated: true, droppedLinks: 1, droppedRows: 0 });
    const sh = srv.shares.get(album.id)!;
    expect([sh.epoch, [...sh.links.keys()]]).toEqual([2, [kept.linkId]]);
    await expect(findLink(s, parseLinkFragment(s, new URL(old.url).hash)!)).rejects.toMatchObject({ problem: "gone" });
  });

  test("ownerLinkKey (the shape of the shared-album rotation's link hook) gives K_L from either form", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    const a = await createAlbumLink(album, [item()], { days: 7, password: "secret pw" });
    const b = await createAlbumLink(album, [], { days: 7 });
    const raw = (id: string) => { const x = srv.shares.get(album.id)!.links.get(id)!; return { id, has_password: !!x.kdf, owner_copy: x.owner_copy }; };
    const fa = parseLinkFragment(s, new URL(a.url).hash)!;
    const x = srv.shares.get(album.id)!.links.get(a.linkId)!;
    const kla = await linkKey(s, fa, "secret pw", x.kdf as never);
    expect(b64(s, await ownerLinkKey(s, raw(a.linkId)))).toBe(b64(s, kla));
    expect(b64(s, await ownerLinkKey(s, raw(b.linkId)))).toBe(b64(s, linkKeyFrom(s, parseLinkFragment(s, new URL(b.url).hash)!)));
    x.owner_copy = b64(s, wrapLinkOwnerCopy(s, fa, master, a.linkId));
    await expect(ownerLinkKey(s, raw(a.linkId))).rejects.toThrow(/older version/);
  });

  test("photos added under the old key meanwhile get the new one before the commit goes through", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    await createAlbumLink(album, [item()], { days: 7 });
    await createAlbumLink(album, [], { days: 7 });
    srv.shares.get(album.id)!.needs_rotation = true;
    const late = item();
    let added = false;
    const fetch0 = srv.fetch;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      if (!added && String(input).endsWith("/rotate/commit")) {
        added = true;
        const sh = srv.shares.get(album.id)!;
        const ks = openOwnShareKey(s, unb64(s, sh.owner_wrap), master, album.id, sh.epoch);
        sh.rows.set(late.id, { key_wrap: b64(s, wrapShareItemKey(s, late.itemKey!, ks, album.id, sh.epoch, late.id)), meta_enc: sh.rows.values().next().value!.meta_enc, orig: 1, added_at: 1 });
      }
      return fetch0(input, init);
    });
    await rotateShareById(album.id);
    const sh = srv.shares.get(album.id)!;
    expect([sh.epoch, sh.rows.size]).toEqual([2, 2]);
    const ks2 = openOwnShareKey(s, unb64(s, sh.owner_wrap), master, album.id, 2);
    expect(unwrapShareItemKey(s, unb64(s, sh.rows.get(late.id)!.key_wrap), ks2, album.id, 2, late.id)).toEqual(late.itemKey);
  });

  test("a photo in the trash at the new key gets it too (the owner's rotation list has it), and opens after a restore", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    const [a, b] = [item(), item()];
    const kept = await createAlbumLink(album, [a, b], { days: 7 });
    const gone = await createAlbumLink(album, [], { days: 7 });
    srv.blobs.get(b.id)!.trashed = true;
    expect((await holder(kept.url)).items.map((i) => i.id)).toEqual([a.id]);
    expect(await revokeLink(album.id, gone.linkId)).toEqual({ rotated: true, droppedLinks: 0, droppedRows: 0 });
    const sh = srv.shares.get(album.id)!;
    expect(sh.epoch).toBe(2);
    srv.blobs.get(b.id)!.trashed = false;
    const after = await holder(kept.url);
    expect(after.items.filter((i) => !i.broken).map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
  });

  test("a revoke whose new key can't be made yet says so and leaves it due", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    await createAlbumLink(album, [item()], { days: 7 });
    const gone = await createAlbumLink(album, [], { days: 7 });
    const sh = srv.shares.get(album.id)!;
    const fetch0 = srv.fetch;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) =>
      String(input).endsWith("/rotate") ? new Response(JSON.stringify({ error: "Try again later." }), { status: 503, headers: { "Content-Type": "application/json" } }) : fetch0(input, init));
    const r = await revokeLink(album.id, gone.linkId);
    expect(r.rotated).toBe(false);
    expect(r.error).toBeTruthy();
    expect([sh.epoch, sh.needs_rotation]).toEqual([1, true]);
  });

  test("someone the server lists but the roster doesn't name stops the new key; so does a member's changed key", async () => {
    const album = { id: "c".repeat(32), name: "Summer" };
    await createAlbumLink(album, [item()], { days: 7 });
    const sh = srv.shares.get(album.id)!;
    sh.needs_rotation = true;
    srv.addUser({ id: "d".repeat(32), email: "intruder@x.org", sig_pubkey: "", identity_sig: "", pubkey: "", kem_pubkey: "" });
    sh.members.set("d".repeat(32), { state: "joined", grant: "", role: "add" });
    await expect(rotateShareById(album.id)).rejects.toBeInstanceOf(ShareError);
    expect(sh.epoch).toBe(1);
    sh.members.delete("d".repeat(32));

    await addMember(album.id);
    srv.users.get(MEMBER)!.sig_pubkey = b64(s, signingKeys(s, s.randombytes_buf(32)).pk); // the server swaps the member's key
    await expect(rotateShareById(album.id)).rejects.toThrow(/isn't the one you shared with/);
    expect(sh.epoch).toBe(1);
  });
});

// The owner's device decides that an album link's holders lost the key, from its own revoke, from the roster it signed
// and from the links' expiry (crypto/rotationDue.ts); here the server never sets needs_rotation.
describe("an album link's new key without the server's word (§3.8)", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; },
    });
    srv.quiet = true;
  });
  const album = { id: "e".repeat(32), name: "Winter" };
  const rosterLinks = () => decodeRoster(unb64(s, srv.shares.get(album.id)!.roster)).links.map((l) => l.linkId).sort();

  test("a revoke makes epoch 2 at once, though the server never says a new key is due", async () => {
    const gone = await createAlbumLink(album, [item(), item()], { days: 7 });
    const kept = await createAlbumLink(album, [], { days: 0 });
    const old = await holder(gone.url);
    expect(await revokeLink(album.id, gone.linkId)).toEqual({ rotated: true, droppedLinks: 0, droppedRows: 0 });
    const sh = srv.shares.get(album.id)!;
    expect([sh.epoch, sh.needs_rotation]).toEqual([2, false]);
    expect(rosterLinks()).toEqual([kept.linkId]);
    const [id, row] = [...sh.rows][0];
    expect(() => unwrapShareItemKey(s, unb64(s, row.key_wrap), old.link.shareKey, album.id, 1, id)).toThrow();
    expect((await holder(kept.url)).link.epoch).toBe(2);
  });

  test("a link the server no longer lists, revoked: no 'gone already', the album gets its new key", async () => {
    const gone = await createAlbumLink(album, [item()], { days: 7 });
    const kept = await createAlbumLink(album, [], { days: 0 });
    const old = await holder(gone.url);
    srv.hidden.add(gone.linkId); // left out of the list, still served to its holder
    const before = srv.calls.length;
    expect(await revokeLink(album.id, gone.linkId)).toEqual({ rotated: true, droppedLinks: 0, droppedRows: 0 });
    const sh = srv.shares.get(album.id)!;
    expect(sh.epoch).toBe(2);
    expect(srv.calls.slice(before).some((c) => c.init.method === "DELETE")).toBe(false);
    expect(rosterLinks()).toEqual([kept.linkId]);
    // the hidden link's holder has epoch 1's key only: it opens none of the new wraps, and the link opens nothing now
    const [id, row] = [...sh.rows][0];
    expect(() => unwrapShareItemKey(s, unb64(s, row.key_wrap), old.link.shareKey, album.id, 1, id)).toThrow();
    await expect(holder(gone.url)).rejects.toThrow();
  });

  test("a link the server stops listing (not revoked here): due at the next load; the next link gets the new key", async () => {
    const hid = await createAlbumLink(album, [item()], { days: 7 });
    srv.hidden.add(hid.linkId);
    const sh0 = (await loadShareStore()).find((x) => x.id === album.id)!;
    expect([sh0.needsRotation, sh0.keyDue]).toEqual([false, true]);
    const next = await createAlbumLink(album, [], { days: 7 });
    const sh = srv.shares.get(album.id)!;
    expect(sh.epoch).toBe(2);
    expect(rosterLinks()).toEqual([next.linkId]);
    expect((await holder(next.url)).link.epoch).toBe(2);
    expect((await loadShareStore()).find((x) => x.id === album.id)!.keyDue).toBe(false);
  });

  test("a link whose signed expiry passed, still listed: revoked, never given the new key", async () => {
    const short = await createAlbumLink(album, [item()], { days: 1 });
    const kept = await createAlbumLink(album, [], { days: 0 });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2 * 86400_000);
    try {
      expect((await loadShareStore()).find((x) => x.id === album.id)!.keyDue).toBe(true);
      expect(await runRotations()).toEqual([]);
    } finally { clock.mockRestore(); }
    const sh = srv.shares.get(album.id)!;
    expect(sh.epoch).toBe(2);
    expect([...sh.links.keys()]).toEqual([kept.linkId]);
    expect(rosterLinks()).toEqual([kept.linkId]);
    expect(srv.calls.some((c) => c.init.method === "DELETE" && c.path.endsWith(`/links/${short.linkId}`))).toBe(true);
    expect((await holder(kept.url)).link.epoch).toBe(2);
  });

  test("a revoke whose new key couldn't be made is made at the next unlock, also after a lock", async () => {
    await createAlbumLink(album, [item()], { days: 7 });
    const gone = await createAlbumLink(album, [], { days: 7 });
    const fetch0 = srv.fetch;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) =>
      String(input).endsWith("/rotate") ? new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } }) : fetch0(input, init));
    expect((await revokeLink(album.id, gone.linkId)).rotated).toBe(false);
    vi.stubGlobal("fetch", fetch0);
    const sh = srv.shares.get(album.id)!;
    expect([sh.epoch, sh.needs_rotation]).toEqual([1, false]);
    forgetShares(); // the lock
    await loadShareStore();
    expect(await runRotations()).toEqual([]);
    expect(sh.epoch).toBe(2);
  });
});
