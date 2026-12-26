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
import { decodeRoster, encryptShareName, hash32, newShareKey, openOwnShareKey, ROLE, sealGrant, unwrapShareItemKey, wrapOwnShareKey, wrapShareItemKey } from "@crypto/share";
import { emptyContacts, type PublicKeys } from "@crypto/contacts";
import { ApiError } from "./api";
import { loadShares, openShare, setRole, signRoster, type Ctx, type RawShare } from "./shares";
import { rotate, rotationDropped } from "./sharesUpkeep";
import { addRows, KeyRenewing } from "./shareAdd";
import type { Unlock } from "./unlock";
import type { Item } from "./library";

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
const ctxOf = (a: Account): Ctx => ({ s, me: { id: a.id, email: a.email }, master: a.master, sigPk: a.sigPk, fp: a.fp, kemSk: () => kemKeyPair(s, a.master).sk, doc: emptyContacts(), seen: () => 0 });

const err = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, code, "", code, { error: code, code, ...extra });
const randHex = () => s.to_hex(s.randombytes_buf(16));

/** One album of the owner with one member (view and add), as the server keeps it. */
class Fake {
  epoch = 1; seq = 2; next: number | null = null; rotation: string | null = null; needs = false;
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
      roster: this.roster, roster_sig: this.rosterSig, members: [{ ...this.member.keys, state: "joined", role: "add" }], links: own ? [] : undefined, item_count: this.rows.size, created_at: 1,
    };
  }
  open() { return openShare(ctxOf(viewer), this.raw(viewer)).share; }
  ownerKey() { return openOwnShareKey(s, unb64(s, this.ownerWrap), this.owner.master, SHARE, this.epoch); }

  /** POST …/rotate, as another device of the owner would send it */
  start(epoch: number) { this.next = epoch; this.rotation = randHex(); this.staged.clear(); }

  async handle(method: string, path: string, body: any): Promise<any> {
    this.calls.push({ method, path, body });
    if (path === "/api/shares" && method === "GET") return { shares: [this.raw(viewer)] };
    const rest = path.replace(`/api/shares/${SHARE}`, "");
    let m: RegExpMatchArray | null;
    if (rest === "" && method === "PATCH") { Object.assign(this, { roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1 }); return { ok: true }; }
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
      Object.assign(this, { epoch: body.epoch, next: null, rotation: null, needs: false, nameEnc: body.name_enc, ownerWrap: body.owner_wrap, roster: body.roster, rosterSig: body.roster_sig, seq: this.seq + 1, grant: body.grants[this.member.id] });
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
