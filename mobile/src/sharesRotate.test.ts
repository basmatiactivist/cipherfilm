import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The phone's rotation driver and adds against a stand-in for the server's share routes (server/shares.go): the
// rotation id a start hands out and a later start replaces (another of the owner's devices), a row whose key doesn't
// open under the old key (a member's bad wrap), and adds while a new key is due (409 needs_rotation). Real crypto.
vi.mock("expo-file-system", () => {
  class Entry { exists = false; constructor(..._: unknown[]) {} create() {} delete() {} write() { return Promise.resolve(); } textSync() { return ""; } bytesSync() { return new Uint8Array(0); } }
  return { Directory: Entry, File: Entry, Paths: { document: "doc", cache: "cache" } };
});
const signOuts = vi.hoisted(() => [] as (() => void)[]); // what this phone keeps per account (the seqs seen) goes at each test's start
vi.mock("./session", () => ({ onWipe: () => {}, onOwnSignOut: (f: () => void) => { signOuts.push(f); }, onSignOut: () => {}, session: () => ({}), passwordProof: async () => "", refreshMe: async () => null }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: { base64: () => "" } }));
vi.mock("./library", () => ({ thumbBytes: async () => new Uint8Array(0) }));
vi.mock("react-native", () => ({ Share: { share: async () => ({}) }, AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("./autolock", () => ({ away: (f: () => Promise<unknown>) => f() }));
vi.mock("./api", () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public detail = "", public code = "", public body: unknown = null) { super(message); }
  }
  return { ApiError, api: (m: string, p: string, b?: unknown) => fake.handle(m, p, b), server: () => "https://photos.example.test" };
});
vi.mock("./unlock", () => ({ currentUnlock: () => viewer.unlock }));
vi.mock("./sharesStore", () => ({ refreshShares: async () => { fake.refreshes++; return [fake.open()]; }, sharesNow: () => null }));
vi.mock("./shares", async (orig) => ({ ...(await orig<typeof import("./shares")>()), freshShare: async () => fake.open() }));
// the real list load (loadShares) for the seq this phone keeps: contacts and the store's id stood in for
const marks = vi.hoisted(() => ({ m: {} as Record<string, number> })); // the account's roster marks (contacts document)
vi.mock("./contacts", async (orig) => ({
  ...(await orig<typeof import("./contacts")>()), loadContacts: async () => (await import("@crypto/contacts")).emptyContacts(), pinNew: async () => {},
  notedRosterSeq: (id: string) => marks.m[id] ?? 0, noteRosterSeqsInContacts: async () => {},
}));
vi.mock("@crypto/item", async (orig) => ({ ...(await orig<typeof import("@crypto/item")>()), accountKeyPair: () => ({ pk: new Uint8Array(32).fill(7), sk: new Uint8Array(32) }) }));

import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { fingerprint, identityPayload, sign, signingKeys, SIGN_LABEL } from "@crypto/sign";
import { kemKeyPair } from "@crypto/sealed";
import { decodeRoster, decryptShareName, encryptShareName, hash32, newShareKey, openOwnShareKey, ROLE, sealGrant, unwrapShareItemKey, wrapOwnShareKey, wrapShareItemKey } from "@crypto/share";
import { emptyContacts, type PublicKeys } from "@crypto/contacts";
import { ApiError } from "./api";
import { keyDueMarks, loadShares, openShare, removeMember, renameShare, setRole, signRoster, type Ctx, type RawShare } from "./shares";
import { ownMetaChanged, rotate, rotatePending, rotationDropped } from "./sharesUpkeep";
import { makeLink, revokeLink } from "./shareLinks";
import { decryptSharedMeta, encryptSharedMeta, sharedMetaOf } from "@crypto/share";
import { addRows, KeyRenewing } from "./shareAdd";
import type { Unlock } from "./unlock";
import { commentKey, commentKeys, openPrevCommentKey } from "@crypto/comment";
import type { Item, ItemMeta } from "./library";

let s: Sodium;
const hexId = (n: number) => n.toString(16).padStart(32, "0");
const SHARE = "c".repeat(32);

interface Account { id: string; email: string; master: Uint8Array; keys: PublicKeys; sigPk: Uint8Array; fp: Uint8Array; unlock: Unlock }
function account(n: number, email: string): Account {
  const master = s.randombytes_buf(32);
  const sk = signingKeys(s, master);
  const kem = kemKeyPair(s, master);
  const x = s.crypto_scalarmult_base(s.randombytes_buf(32));
  const id = hexId(n);
  const sig = sign(s, sk, SIGN_LABEL.identity, identityPayload(id, email, sk.pk, x, kem.pk));
  const keys: PublicKeys = { user_id: id, email, sig_pubkey: b64(s, sk.pk), identity_sig: b64(s, sig), pubkey: b64(s, x), kem_pubkey: b64(s, kem.pk) };
  const unlock = { me: { user: { id, email }, wrapped_privkey: b64(s, s.randombytes_buf(32)) }, masterKey: master, live: () => true, check: () => {} } as unknown as Unlock;
  return { id, email, master, keys, sigPk: sk.pk, fp: fingerprint(s, sk.pk), unlock };
}
const ctxOf = (a: Account): Ctx => ({ s, me: { id: a.id, email: a.email }, master: a.master, sigPk: a.sigPk, fp: a.fp, kemSk: () => kemKeyPair(s, a.master).sk, doc: emptyContacts(), seen: () => 0, due: keyDueMarks() });

const err = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, code, "", code, { error: code, code, ...extra });
const randHex = () => s.to_hex(s.randombytes_buf(16));

/** One album of the owner with one member (view and add), as the server keeps it. */
class Fake {
  epoch = 1; seq = 2; next: number | null = null; rotation: string | null = null; needs = false;
  /** a server that lies about a new key: never sets needs_rotation */
  quiet = false;
  /** the member is still in the share (they fetch), and whether the server lists them to the owner */
  memberIn = true; memberListed = true;
  links: { id: string; expires_at: number; has_password: boolean; owner_copy: string; wrapped: string; created_at: number }[] = [];
  /** links a lying server leaves out of the owner's list while it keeps serving them */
  hiddenLinks = new Set<string>();
  /** the shared copies of the rows' metadata, and who added them */
  metas = new Map<string, { meta_enc: string; added_by: string; orig: boolean }>();
  nameEnc = ""; ownerWrap = ""; roster = ""; rosterSig = ""; grant = "";
  rows = new Map<string, string>();
  staged = new Map<string, string>();
  calls: { method: string; path: string; body: any }[] = [];
  refreshes = 0;
  onCommit: (() => void) | null = null;

  constructor(public owner: Account, public member: Account, key: Uint8Array) {
    const nameEnc = encryptShareName(s, "Summer", key, SHARE, 1);
    const grant = sealGrant(s, key, unb64(s, member.keys.kem_pubkey), SHARE, member.id, 1);
    const r = signRoster(s, owner.unlock, { id: SHARE, kind: "album" }, { seq: 2, epoch: 1, nameEnc, members: [{ userId: member.id, fp: member.fp, grantHash: hash32(s, grant), role: ROLE.add }], links: [] });
    Object.assign(this, { nameEnc: b64(s, nameEnc), ownerWrap: b64(s, wrapOwnShareKey(s, key, owner.master, SHARE, 1)), roster: r.roster, rosterSig: r.roster_sig, grant: b64(s, grant) });
  }

  raw(a: Account): RawShare {
    const own = a.id === this.owner.id;
    return {
      id: SHARE, kind: "album", owner: this.owner.keys, state: own ? "owner" : "joined", role: "add", can_add: true, epoch: this.epoch, next_epoch: this.next,
      needs_rotation: own ? this.needs : undefined, seq: this.seq, rev: 1, name_enc: this.nameEnc, key: own ? this.ownerWrap : this.grant,
      roster: this.roster, roster_sig: this.rosterSig, members: this.memberIn && this.memberListed ? [{ ...this.member.keys, state: "joined", role: "add" }] : [],
      links: own ? this.listedLinks().map((l) => ({ id: l.id, expires_at: l.expires_at, has_password: l.has_password, created_at: l.created_at, last_used_at: 0, opens: 0, wrong_recent: 0, owner_copy: l.owner_copy })) : undefined,
      item_count: this.rows.size, created_at: 1,
    };
  }
  listedLinks() { return this.links.filter((l) => !this.hiddenLinks.has(l.id)); }
  signedRoster() { return decodeRoster(unb64(s, this.roster)); }
  open() { return openShare(ctxOf(viewer), this.raw(viewer)).share; }
  ownerKey() { return openOwnShareKey(s, unb64(s, this.ownerWrap), this.owner.master, SHARE, this.epoch); }

  /** POST …/rotate, as another device of the owner would send it */
  start(epoch: number) { this.next = epoch; this.rotation = randHex(); this.staged.clear(); }

  async handle(method: string, path: string, body: any): Promise<any> {
    this.calls.push({ method, path, body });
    if (path === "/api/shares" && method === "GET") return { shares: [this.raw(viewer)] };
    const rest = path.replace(`/api/shares/${SHARE}`, "");
    let m: RegExpMatchArray | null;
    if (rest === "" && method === "PATCH") { Object.assign(this, { roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1 }, body.name_enc ? { nameEnc: body.name_enc } : {}); return { ok: true }; }
    if ((m = rest.match(/^\/members\/([0-9a-f]{32})$/)) && method === "DELETE") {
      this.memberIn = false;
      if (!this.quiet) this.needs = true;
      Object.assign(this, { roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1 });
      return { ok: true };
    }
    if (rest === "/links" && method === "POST") {
      this.links.push({ id: body.id, expires_at: body.expires_at, has_password: !!body.kdf, owner_copy: body.owner_copy, wrapped: body.wrapped_key, created_at: this.links.length + 1 });
      Object.assign(this, { roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1 });
      return { ok: true };
    }
    if ((m = rest.match(/^\/links\/([0-9a-f]{32})$/)) && method === "DELETE") {
      if (!this.listedLinks().some((l) => l.id === m![1])) throw err(404, "not_found");
      this.links = this.links.filter((l) => l.id !== m![1]);
      if (!this.quiet) this.needs = true;
      Object.assign(this, { roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1 });
      return { ok: true };
    }
    if (rest.startsWith("/items") && method === "GET" && !rest.startsWith("/items/")) {
      return { items: [...this.metas].map(([id, x]) => ({ id, kind: "image", size: 10, segment_count: 1, has_thumb: false, has_preview: false, created_at: 1, added_at: 1, key_wrap: this.rows.get(id) ?? "", ...x })), next: "" };
    }
    if ((m = rest.match(/^\/items\/([0-9a-f]{32})\/meta$/)) && method === "PUT") {
      const x = this.metas.get(m[1])!;
      x.meta_enc = body.meta_enc;
      if (body.orig === 0) x.orig = false;
      return { ok: true };
    }
    if (rest === "/rotate" && method === "POST") {
      if (body.epoch !== this.epoch + 1) throw err(409, "epoch_changed");
      this.start(body.epoch);
      return { ok: true, rotation: this.rotation };
    }
    if (rest.startsWith("/rotate/items") && method === "GET") return { items: [...this.rows].map(([id, key_wrap]) => ({ id, key_wrap })), next: "" };
    if (rest === "/rotate/items" && method === "PUT") {
      if (this.next !== body.epoch) throw err(409, "epoch_changed");
      if (this.rotation !== body.rotation) throw err(409, "rotation_replaced");
      for (const it of body.items) if (this.rows.has(it.id)) this.staged.set(it.id, it.key_wrap);
      return { updated: body.items.length };
    }
    if ((m = rest.match(/^\/items\/([0-9a-f]{32})$/)) && method === "DELETE") {
      if (!this.rows.delete(m[1])) throw err(404, "not_found");
      this.staged.delete(m[1]);
      return { ok: true };
    }
    if (rest === "/rotate/commit" && method === "POST") {
      if (this.onCommit) { const f = this.onCommit; this.onCommit = null; f(); }
      if (this.next !== body.epoch) throw err(409, "epoch_changed");
      if (this.rotation !== body.rotation) throw err(409, "rotation_replaced");
      const missing = [...this.rows.keys()].filter((id) => !this.staged.has(id));
      if (missing.length) throw err(409, "missing", { missing });
      for (const [id, w] of this.staged) this.rows.set(id, w);
      if (Object.keys(body.links).sort().join() !== this.listedLinks().map((l) => l.id).sort().join()) throw err(409, "members_changed");
      for (const l of this.links) if (body.links[l.id]) l.wrapped = body.links[l.id];
      Object.assign(this, { epoch: body.epoch, next: null, rotation: null, needs: false, nameEnc: body.name_enc, ownerWrap: body.owner_wrap, roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1, grant: body.grants[this.member.id] ?? this.grant });
      this.staged.clear();
      return { ok: true, epoch: body.epoch };
    }
    if (rest === "/items" && method === "PUT") {
      if (body.epoch !== this.epoch) throw err(409, "epoch_changed");
      if (this.needs) throw err(409, "needs_rotation");
      for (const it of body.items) this.rows.set(it.id, it.key_wrap);
      return { ok: true };
    }
    throw err(404, "not handled: " + method + " " + path);
  }
}

let fake: Fake;
let owner: Account, member: Account, viewer: Account;
let key: Uint8Array;
const items = new Map<string, Uint8Array>();

/** A photo of `who` in the share, wrapped under the share's key now. */
function row(n: number) {
  const id = hexId(0x100 + n);
  const ik = s.randombytes_buf(32);
  items.set(id, ik);
  fake.rows.set(id, b64(s, wrapShareItemKey(s, ik, fake.ownerKey(), SHARE, fake.epoch, id)));
  return id;
}
function item(n: number): Item {
  const id = hexId(0x200 + n);
  const ik = s.randombytes_buf(32);
  items.set(id, ik);
  return { id, kind: "image", itemKey: ik, meta: { name: `p${n}.jpg`, mime: "image/jpeg", size: 10 } } as unknown as Item;
}

beforeAll(async () => { s = await getSodium(); });
beforeEach(() => {
  owner = account(1, "o@example.test"); member = account(2, "m@example.test");
  key = newShareKey(s);
  fake = new Fake(owner, member, key);
  viewer = owner;
  rotationDropped.rows = 0;
  items.clear();
  marks.m = {};
  for (const f of signOuts) f();
});

describe("the new key (section 3.8)", () => {
  it("every batch and the commit carry the start's rotation id; the rows open under the new key", async () => {
    const a = row(1), b = row(2);
    fake.needs = true;
    expect(await rotate(SHARE)).toBe(true);
    expect(fake.epoch).toBe(2);
    const start = fake.calls.find((c) => c.path.endsWith("/rotate") && c.method === "POST")!;
    expect(start.body).toEqual({ epoch: 2 });
    const ids = fake.calls.filter((c) => c.path.endsWith("/rotate/items") && c.method === "PUT" || c.path.endsWith("/rotate/commit")).map((c) => c.body.rotation);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    const k2 = fake.ownerKey();
    for (const id of [a, b]) expect(s.memcmp(unwrapShareItemKey(s, unb64(s, fake.rows.get(id)!), k2, SHARE, 2, id), items.get(id)!)).toBe(true);
  });

  it("the commit carries the old epoch's comment key under the new one's (prev_wrap), so older comments stay readable", async () => {
    row(1);
    fake.needs = true;
    const k1 = fake.ownerKey();
    expect(await rotate(SHARE)).toBe(true);
    const commit = fake.calls.find((c) => c.path.endsWith("/rotate/commit"))!;
    const wrap = unb64(s, commit.body.prev_wrap);
    expect(wrap.length).toBe(73);
    const k2 = fake.ownerKey();
    expect(s.memcmp(openPrevCommentKey(s, wrap, commentKey(s, k2, 2), SHARE, 1), commentKey(s, k1, 1))).toBe(true);
    expect(() => openPrevCommentKey(s, wrap, commentKey(s, k1, 1), SHARE, 1)).toThrow();
    // a comment of epoch 1 opens for whoever holds only the key of epoch 2
    const keys = commentKeys(s, k2, SHARE, 2, new Map([[1, wrap]]));
    expect(s.memcmp(keys.get(1)!, commentKey(s, k1, 1))).toBe(true);
  });

  it("another of the owner's devices starting the new key meanwhile: this one reloads and stops, no error, no retry", async () => {
    row(1);
    fake.needs = true;
    fake.onCommit = () => fake.start(2);
    expect(await rotate(SHARE)).toBe(false);
    expect(fake.epoch).toBe(1);
    expect(fake.next).toBe(2);
    expect(fake.staged.size).toBe(0);
    expect(fake.refreshes).toBeGreaterThan(0);
    expect(fake.calls.filter((c) => c.path.endsWith("/rotate/commit")).length).toBe(1);
    expect(fake.calls.filter((c) => c.path.endsWith("/rotate") && c.method === "POST").length).toBe(1);
  });

  it("replaced while the rows are sent: stops at once, nothing of its key reaches the commit", async () => {
    row(1);
    fake.needs = true;
    const handle = fake.handle.bind(fake);
    fake.handle = async (m, p, b) => { if (m === "PUT" && p.endsWith("/rotate/items")) fake.start(2); return handle(m, p, b); };
    expect(await rotate(SHARE)).toBe(false);
    expect(fake.calls.some((c) => c.path.endsWith("/rotate/commit"))).toBe(false);
  });

  it("a row whose key doesn't open (a member's bad wrap) is taken out; the rest gets the new key", async () => {
    const good = row(1);
    const bad = hexId(0x1bad);
    fake.rows.set(bad, b64(s, s.randombytes_buf(unb64(s, fake.rows.get(good)!).length)));
    fake.needs = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try { expect(await rotate(SHARE)).toBe(true); } finally { warn.mockRestore(); }
    expect(rotationDropped.rows).toBe(1);
    expect(fake.rows.has(bad)).toBe(false);
    expect(fake.calls.some((c) => c.method === "DELETE" && c.path === `/api/shares/${SHARE}/items/${bad}`)).toBe(true);
    expect(fake.epoch).toBe(2);
    expect(s.memcmp(unwrapShareItemKey(s, unb64(s, fake.rows.get(good)!), fake.ownerKey(), SHARE, 2, good), items.get(good)!)).toBe(true);
  });
});

describe("adds while a new key is due (409 needs_rotation)", () => {
  it("a member is told calmly to try again; nothing goes in under the old key", async () => {
    fake.needs = true;
    viewer = member;
    const sh = fake.open();
    expect(sh.problem).toBeUndefined();
    await expect(addRows(sh, [{ item: item(1), orig: 1 }], false)).rejects.toBeInstanceOf(KeyRenewing);
    expect(fake.rows.size).toBe(0);
  });

  it("the owner's phone makes the new key first, then adds under it", async () => {
    row(1);
    fake.needs = true;
    const it = item(2);
    expect(await addRows(fake.open(), [{ item: it, orig: 1 }], false)).toBe(1);
    expect(fake.epoch).toBe(2);
    expect(s.memcmp(unwrapShareItemKey(s, unb64(s, fake.rows.get(it.id)!), fake.ownerKey(), SHARE, 2, it.id), it.itemKey!)).toBe(true);
  });
});

describe("the seq the owner's own change signed (no rollback right after it)", () => {
  it("a server that takes the change and then hands out the roster before is caught at the next load", async () => {
    expect((await loadShares())[0].problem).toBeUndefined(); // the phone has seen seq 2
    const old = { roster: fake.roster, rosterSig: fake.rosterSig, seq: fake.seq };
    await setRole(SHARE, member.id, "view"); // seq 3, accepted
    Object.assign(fake, old); // and rolled back before any load saw seq 3
    const [sh] = await loadShares();
    expect(sh.problem).toBe("unverified");
  });
});

describe("the seq the owner signs: above every mark the account keeps (a restore put an older roster back)", () => {
  const seqOf = (b: { roster: string }) => decodeRoster(unb64(s, b.roster)).seq;
  it("a role change signs one above the account's mark, not one above the roster", async () => {
    marks.m[SHARE] = 9; // the roster on the server is seq 2
    await setRole(SHARE, member.id, "view");
    const patch = fake.calls.find((c) => c.method === "PATCH")!;
    expect(seqOf(patch.body)).toBe(10);
  });
  it("without a higher mark: one above the roster", async () => {
    marks.m[SHARE] = 1;
    await setRole(SHARE, member.id, "view");
    expect(seqOf(fake.calls.find((c) => c.method === "PATCH")!.body)).toBe(3);
  });
  it("the new key's roster too", async () => {
    marks.m[SHARE] = 20;
    fake.needs = true;
    row(1);
    expect(await rotate(SHARE)).toBe(true);
    const commit = fake.calls.find((c) => c.path.endsWith("/rotate/commit"))!;
    expect(seqOf(commit.body)).toBe(21);
  });
});

// The owner's phone decides that a new key is due from what it did and from the roster it signed (@crypto/
// rotationDue); the server's needs_rotation is only a hint. Here the server never sets it.
describe("a new key without the server's word (section 3.8)", () => {
  beforeEach(() => { fake.quiet = true; });
  const commitOf = () => fake.calls.filter((c) => c.path.endsWith("/rotate/commit")).at(-1)!.body;

  it("removing a member: the rotation right after makes epoch 2, though the server never says so", async () => {
    row(1);
    await removeMember(SHARE, member.id);
    expect(fake.needs).toBe(false);
    expect(await rotate(SHARE)).toBe(true);
    expect(fake.epoch).toBe(2);
    expect(Object.keys(commitOf().grants)).toEqual([]);
    expect(fake.open().keyDue).toBe(false);
  });

  it("a removal whose new key couldn't be made now is made at the next unlock", async () => {
    row(1);
    await removeMember(SHARE, member.id);
    const handle = fake.handle.bind(fake);
    fake.handle = async (m, p, b) => { if (p.endsWith("/rotate") && m === "POST") throw err(503, "offline"); return handle(m, p, b); };
    await expect(rotate(SHARE)).rejects.toThrow();
    expect(fake.epoch).toBe(1);
    fake.handle = handle;
    expect(fake.open().keyDue).toBe(true);
    await rotatePending();
    expect(fake.epoch).toBe(2);
  });

  it("a made-up higher epoch from the server doesn't clear the note; back at the real epoch the new key is still due", async () => {
    row(1);
    await removeMember(SHARE, member.id);
    const handle = fake.handle.bind(fake);
    fake.handle = async (m, p, b) => { if (p.endsWith("/rotate") && m === "POST") throw err(503, "offline"); return handle(m, p, b); };
    await expect(rotate(SHARE)).rejects.toThrow();
    fake.handle = handle;
    expect(keyDueMarks()[SHARE]).toBe(1);
    fake.epoch = 2; // listed once at an epoch nothing was signed for: the share fails its checks
    const [bad] = await loadShares();
    expect(bad.problem).toBe("unverified");
    expect(keyDueMarks()[SHARE]).toBe(1);
    fake.epoch = 1; // then the real epoch again, without needs_rotation
    const [ok] = await loadShares();
    expect(ok.problem).toBeUndefined();
    expect(ok.keyDue).toBe(true);
  });

  it("revoking an album link makes epoch 2; the other link gets the new key, the revoked one nothing", async () => {
    row(1);
    await makeLink(SHARE, "7d");
    await makeLink(SHARE, "never");
    const [gone, kept] = fake.links.map((l) => l.id);
    await revokeLink(fake.open(), gone);
    expect([fake.epoch, fake.needs]).toEqual([2, false]);
    expect(Object.keys(commitOf().links)).toEqual([kept]);
    expect(fake.signedRoster().links.map((l) => l.linkId)).toEqual([kept]);
  });

  it("revoking a link the server no longer lists: no request for it, the album still gets its new key", async () => {
    row(1);
    await makeLink(SHARE, "7d");
    await makeLink(SHARE, "never");
    const [gone, kept] = fake.links.map((l) => l.id);
    fake.hiddenLinks.add(gone);
    await revokeLink(fake.open(), gone);
    expect(fake.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/links/${gone}`))).toBe(false);
    expect(fake.epoch).toBe(2);
    expect(fake.signedRoster().links.map((l) => l.linkId)).toEqual([kept]);
  });

  it("a member the server stops listing (still in the album there): due; the next roster can't erase it; no grant for them", async () => {
    row(1);
    fake.memberListed = false;
    expect((await loadShares())[0].keyDue).toBe(true);
    await setRole(SHARE, member.id, "view"); // a roster at epoch 1 without the member
    expect(fake.signedRoster().members).toEqual([]);
    expect(fake.open().keyDue).toBe(true);
    await rotatePending();
    expect(fake.epoch).toBe(2);
    expect(Object.keys(commitOf().grants)).toEqual([]);
  });

  it("a link the server stops listing: due at the next load", async () => {
    await makeLink(SHARE, "7d");
    fake.hiddenLinks.add(fake.links[0].id);
    expect((await loadShares())[0].keyDue).toBe(true);
    expect(await rotate(SHARE)).toBe(true);
    expect(fake.signedRoster().links).toEqual([]);
  });

  it("a link whose signed expiry passed, still listed: revoked, never given the new key", async () => {
    row(1);
    await makeLink(SHARE, "1d");
    await makeLink(SHARE, "never");
    const [short, kept] = fake.links.map((l) => l.id);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 86400_000);
    try {
      expect((await loadShares())[0].keyDue).toBe(true);
      expect(await rotate(SHARE)).toBe(true);
    } finally { clock.mockRestore(); }
    expect(fake.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/links/${short}`))).toBe(true);
    expect(Object.keys(commitOf().links)).toEqual([kept]);
    expect(fake.signedRoster().links.map((l) => l.linkId)).toEqual([kept]);
  });

  it("the owner's add makes the new key first when one is due", async () => {
    await makeLink(SHARE, "7d");
    await revokeLink(fake.open(), fake.links[0].id);
    expect(fake.epoch).toBe(2);
    fake.memberListed = false; // the member lost access at epoch 2 (the server says nothing)
    const it = item(3);
    expect(await addRows(fake.open(), [{ item: it, orig: 1 }], false)).toBe(1);
    expect(fake.epoch).toBe(3);
    expect(s.memcmp(unwrapShareItemKey(s, unb64(s, fake.rows.get(it.id)!), fake.ownerKey(), SHARE, 3, it.id), it.itemKey!)).toBe(true);
  });

  it("revoking a link of an album the server leaves out of the list: fails, the new key noted due first", async () => {
    row(1);
    await makeLink(SHARE, "7d");
    const sh = fake.open();
    const handle = fake.handle.bind(fake), open = fake.open.bind(fake);
    fake.handle = async (m, p, b) => (m === "GET" && p === "/api/shares" ? { shares: [] } : handle(m, p, b));
    fake.open = () => { throw new Error("This shared album isn't there anymore."); }; // freshShare, stood in for here
    await expect(revokeLink(sh, fake.links[0].id)).rejects.toThrow();
    expect(fake.calls.some((c) => c.method === "DELETE" && c.path.includes("/links/"))).toBe(false);
    expect(keyDueMarks()[SHARE]).toBe(1);
    fake.handle = handle; fake.open = open; // listed again, with the link still in it and in the signed roster
    expect((await loadShares())[0].keyDue).toBe(true);
    await rotatePending();
    expect(fake.epoch).toBe(2);
  });

  it("renaming while a new key is due makes the key first; the new name is under it, never under the old one", async () => {
    row(1);
    fake.memberListed = false;
    expect((await loadShares())[0].keyDue).toBe(true);
    await renameShare(SHARE, "Summer 2");
    expect(fake.epoch).toBe(2);
    const rotated = fake.calls.findIndex((c) => c.path.endsWith("/rotate/commit"));
    const renamed = fake.calls.findIndex((c) => c.method === "PATCH" && c.body?.name_enc);
    expect(rotated).toBeGreaterThan(-1);
    expect(renamed).toBeGreaterThan(rotated);
    expect(decryptShareName(s, unb64(s, fake.nameEnc), fake.ownerKey(), SHARE, 2)).toBe("Summer 2");
    expect(() => decryptShareName(s, unb64(s, fake.nameEnc), key, SHARE, 1)).toThrow();
  });

  it("renaming while a new key is due that can't be made now: refused, no new name goes out", async () => {
    fake.memberListed = false;
    const handle = fake.handle.bind(fake);
    fake.handle = async (m, p, b) => { if (p.endsWith("/rotate") && m === "POST") throw err(503, "offline"); return handle(m, p, b); };
    await expect(renameShare(SHARE, "Summer 2")).rejects.toThrow();
    expect(fake.calls.some((c) => c.method === "PATCH" && c.body?.name_enc)).toBe(false);
    fake.handle = handle;
  });

  it("a member whose key changed still stops the new key; it stays due", async () => {
    await makeLink(SHARE, "7d");
    fake.member = { ...member, keys: account(2, "m@example.test").keys }; // the server hands out another key for them
    await revokeLink(fake.open(), fake.links[0].id); // the rotation's error is kept for the next unlock
    expect(fake.epoch).toBe(1);
    expect(fake.open().keyDue).toBe(true);
    await rotatePending();
    expect(fake.epoch).toBe(1);
  });
});

describe("an edit while a share isn't verified (section 3.6)", () => {
  it("a place removed still leaves the shared copy and the original goes; nothing new reaches it", async () => {
    const id = row(1);
    const ik = items.get(id)!;
    const meta = { name: "p.jpg", mime: "image/jpeg", size: 10, capture_ts: 5, gps: { lat: 3, lon: 4 } };
    fake.metas.set(id, { meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, true), ik, SHARE, id)), added_by: owner.id, orig: true });
    fake.rosterSig = b64(s, s.randombytes_buf(unb64(s, fake.rosterSig).length)); // the roster doesn't check out here
    expect(fake.open().problem).toBe("unverified");
    await ownMetaChanged(id, { ...meta, gps: undefined, name: "new.jpg", orig: { gps: { lat: 3, lon: 4 } }, mv: 2 } as unknown as ItemMeta, ik, meta as unknown as ItemMeta);
    const x = fake.metas.get(id)!;
    expect(x.orig).toBe(false);
    const copy = decryptSharedMeta(s, unb64(s, x.meta_enc), ik, SHARE, id) as unknown as Record<string, unknown>;
    expect(copy.gps).toBeUndefined();
    expect(copy.name).toBe("p.jpg");
  });

  it("a row whose copy doesn't open under the photo's own key gets nothing", async () => {
    const id = row(1);
    const meta = { name: "p.jpg", mime: "image/jpeg", size: 10, gps: { lat: 3, lon: 4 } };
    fake.metas.set(id, { meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(meta, true), s.randombytes_buf(32), SHARE, id)), added_by: owner.id, orig: true });
    fake.rosterSig = b64(s, s.randombytes_buf(unb64(s, fake.rosterSig).length));
    await ownMetaChanged(id, { ...meta, gps: undefined, orig: { gps: { lat: 3, lon: 4 } }, mv: 2 } as unknown as ItemMeta, items.get(id)!, meta as unknown as ItemMeta);
    expect(fake.calls.some((c) => c.method === "PUT" && c.path.endsWith("/meta"))).toBe(false);
  });
});
