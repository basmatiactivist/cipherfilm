import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The catch-up pass of partner sharing (partner.ts, docs/SHARING.md §19) against a stand-in server: real crypto, the
// share list and the library as plain objects. What the server holds is a map of rows; the pass may only add what the
// settings want, and takes out what may never be shared even without settings.
const st = vi.hoisted(() => ({
  rows: new Map<string, { id: string; key_wrap: string; meta_enc: string; orig: boolean }>(),
  blob: null as null | { data_enc: string; version: number },
  calls: [] as string[],
  failNextAdd: "" as string,
  share: null as any,
  master: new Uint8Array(32).fill(7),
  key: new Uint8Array(32).fill(9),
  hooks: new Set<(it: any, meta: any) => void>(),
  rotated: 0,
  parts: new Map<string, any>(), // a motion photo's linked video, by the photo's id (items.ts motionPart)
}));

vi.mock("./api", () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public body: any = null) { super(message); }
    get code(): string { return this.body?.code ?? ""; }
  }
  const api = async (m: string, p: string, body?: any) => {
    st.calls.push(`${m} ${p.replace(/\?.*$/, "")}`);
    if (p === "/api/me/blobs/partner") {
      if (m === "GET") { if (!st.blob) throw new ApiError(404, "none"); return structuredClone(st.blob); }
      if (body.version !== (st.blob?.version ?? 0)) throw new ApiError(409, "changed");
      st.blob = { data_enc: body.data_enc, version: (st.blob?.version ?? 0) + 1 };
      return { version: st.blob.version };
    }
    const sid = st.share.id;
    if (m === "GET" && p.startsWith(`/api/shares/${sid}/items`)) return { items: [...st.rows.values()].map((r) => ({ ...r })) };
    if (m === "PUT" && p === `/api/shares/${sid}/items`) {
      if (st.failNextAdd) { const c = st.failNextAdd; st.failNextAdd = ""; throw new ApiError(409, c, { code: c }); }
      if (body.epoch !== st.share.epoch) throw new ApiError(409, "epoch", { code: "epoch_changed" });
      for (const r of body.items) st.rows.set(r.id, { id: r.id, key_wrap: r.key_wrap, meta_enc: r.meta_enc, orig: r.orig === 1 });
      return {};
    }
    const one = p.match(/^\/api\/shares\/[0-9a-f]+\/items\/([0-9a-f]+)(\/meta)?$/);
    if (one && m === "DELETE") { if (!st.rows.delete(one[1])) throw new ApiError(404, "gone"); return {}; }
    if (one && m === "PUT" && one[2]) { const r = st.rows.get(one[1])!; r.meta_enc = body.meta_enc; if (body.orig === 0) r.orig = false; return {}; }
    throw new Error(`unexpected ${m} ${p}`);
  };
  return { api, ApiError };
});
vi.mock("./state", () => ({ mem: { get masterKey() { return st.master; }, me: { user: { id: "a".repeat(32) } } } }));
vi.mock("./contacts", () => ({ deviceName: () => "dev", ensureContacts: async () => {} }));
vi.mock("./items", () => ({
  metaWritten: st.hooks,
  ownedHere: (it: any) => !it.sealed,
  motionPart: (it: any) => st.parts.get(it.id),
  writable: (it: any) => !it.broken && !it.stale && !!it.meta && !!it.itemKey,
}));
vi.mock("./shares", () => ({
  loadShares: async () => [st.share],
  rotate: async () => { st.rotated++; st.share = { ...st.share, keyDue: false }; }, // the rows' new wraps aren't modelled here
  seqAbove: () => 2,
  shareKeyOf: () => st.key,
  sharesNow: () => (st.share ? [st.share] : []),
  signedRoster: () => ({}),
}));

import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import { decryptSharedMeta, encryptSharedMeta, sharedMetaOf, unwrapShareItemKey, wrapShareItemKey } from "./crypto/share";
import { encryptPartnerSettings } from "./crypto/partner";
import { linkMotion } from "./motion/link";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const SHARE = "5e".repeat(16);
const ME = "a".repeat(32);
const DAY = 86_400_000;
const id = (n: number) => n.toString(16).padStart(32, "0");
const item = (n: number, over: Record<string, any> = {}, meta: Record<string, any> = {}) => ({
  id: id(n), kind: "image", created_at: 1, itemKey: s.randombytes_buf(32), meta: { name: `p${n}.jpg`, mime: "image/jpeg", size: 1, lastModified: 0, capture_ts: n * DAY, ...meta }, ...over,
});
const putSettings = (d: { v: number; since?: number; people?: string[]; places?: boolean; s?: string }) => {
  st.blob = { data_enc: b64(s, encryptPartnerSettings(s, { since: 0, people: [], places: false, s: SHARE, ...d } as any, st.master, ME)), version: (st.blob?.version ?? 0) + 1 };
};
/** A row as one of the owner's devices would have made it. */
const ownRow = (it: ReturnType<typeof item>, places = false) => ({
  id: it.id, orig: true,
  key_wrap: b64(s, wrapShareItemKey(s, it.itemKey, st.key, SHARE, st.share.epoch, it.id)),
  meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(it.meta, places), it.itemKey, SHARE, it.id)),
});
const people = { ready: true, vouched: async () => new Set<string>() };

async function fresh() {
  vi.resetModules();
  const m = await import("./partner");
  m.forgetPartner(true);
  return m;
}

describe("the partner catch-up pass", () => {
  beforeEach(() => {
    st.rows.clear(); st.blob = null; st.calls = []; st.failNextAdd = ""; st.rotated = 0; st.hooks.clear(); st.parts.clear();
    st.share = { id: SHARE, kind: "partner", state: "owner", epoch: 1, keyDue: false, frozen: false, members: [], raw: { members: [] } };
  });

  it("adds what the settings want, newest first, and the rows open to the right key and details", async () => {
    putSettings({ v: 1, since: 3 * DAY });
    const lib = [item(1), item(4, {}, { gps: { lat: 1, lon: 2 } }), item(5, {}, { archived: true }), item(6, {}, { locked: true }), item(7, { sealed: true }), item(8, { trashed_at: 5 })];
    const m = await fresh();
    const r = await m.partnerPass(lib as any, people);
    expect(r).toEqual({ added: 1, removed: 0, narrowed: 0, more: false });
    expect([...st.rows.keys()]).toEqual([id(4)]);
    const row = st.rows.get(id(4))!;
    const ik = unwrapShareItemKey(s, unb64(s, row.key_wrap), st.key, SHARE, 1, id(4));
    expect(s.memcmp(ik, lib[1].itemKey)).toBe(true);
    const meta = decryptSharedMeta(s, unb64(s, row.meta_enc), lib[1].itemKey, SHARE, id(4)) as any;
    expect(meta.capture_ts).toBe(4 * DAY);
    expect(meta.gps).toBeUndefined(); // places off
    // again: nothing to do (idempotent)
    st.calls = [];
    expect(await m.partnerPass(lib as any, people)).toEqual({ added: 0, removed: 0, narrowed: 0, more: false });
    expect(st.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("a motion photo's video follows its photo, linked for members, and never with a place that isn't included", async () => {
    putSettings({ v: 1 }); // places off
    const video = (n: number, of: number, meta: Record<string, any> = {}) => item(n, {}, { name: `v${n}.mp4`, mime: "video/mp4", motion_of: id(of), gps_read: true, ...meta });
    const photo = (n: number, v: number, meta: Record<string, any> = {}) => item(n, {}, { motion: { id: id(v), from: "file" }, ...meta });
    const p1 = photo(1, 2), v2 = { ...video(2, 1), kind: "video" };
    const p3 = photo(3, 4), v4 = { ...video(4, 3, { gps: { lat: 1, lon: 2 } }), kind: "video" }; // its file holds a place
    const p5 = photo(5, 6, { orig: { capture_ts: 1 } }), v6 = { ...video(6, 5), kind: "video" }; // the photo's date changed
    for (const [ph, v] of [[p1, v2], [p3, v4], [p5, v6]] as const) st.parts.set(ph.id, v);
    st.rows.set(v4.id, ownRow(v4 as any)); // shared before, with places on: may no longer go along
    const m = await fresh();
    const r = await m.partnerPass([p1, p3, p5] as any, people);
    expect([...st.rows.keys()].sort()).toEqual([id(1), id(2), id(3), id(5)]);
    expect(r.removed).toBe(1);
    expect(st.rows.get(id(2))!.orig).toBe(true);
    // what a member decrypts links again: the photo with its moving part, the video hidden
    const all = [p1, v2, p3, p5].filter((it) => st.rows.has(it.id)).map((it) => ({
      id: it.id, kind: it.kind, meta: decryptSharedMeta(s, unb64(s, st.rows.get(it.id)!.meta_enc), it.itemKey, SHARE, it.id),
    }));
    const linked = linkMotion(all);
    expect(linked.parts.get(id(1))?.id).toBe(id(2));
    expect(linked.shown.map((x) => x.id).sort()).toEqual([id(1), id(3), id(5)]);
    // the photo leaves the share (archived): its video leaves with it
    const archived = { ...p1, meta: { ...p1.meta, archived: true } };
    st.parts.set(archived.id, v2);
    await m.partnerPass([archived, p3, p5] as any, people);
    expect(st.rows.has(id(1)) || st.rows.has(id(2))).toBe(false);
  });

  it("takes out rows that aren't the photo's own, of photos gone, locked or archived; turning places off narrows", async () => {
    putSettings({ v: 1, places: true });
    const a = item(1), b = item(2), gone = item(3), forged = item(4), placed = item(5, {}, { gps: { lat: 1, lon: 2 } });
    const m = await fresh();
    for (const x of [a, b, gone, placed]) st.rows.set(x.id, ownRow(x, true));
    // a row for photo 4 wrapping some other key: not its own, whatever the server says
    st.rows.set(forged.id, { ...ownRow({ ...forged, itemKey: s.randombytes_buf(32) }), id: forged.id });
    const lib = [a, { ...b, meta: { ...b.meta, locked: true } }, forged, placed];
    let r = await m.partnerPass(lib as any, people);
    expect(r.removed).toBe(3); // b locked, 3 gone, 4 forged
    expect(r.added).toBe(1); // 4 added again, now with its own key
    expect([...st.rows.keys()].sort()).toEqual([id(1), id(4), id(5)]);
    const meta5 = decryptSharedMeta(s, unb64(s, st.rows.get(id(5))!.meta_enc), placed.itemKey, SHARE, id(5)) as any;
    expect(meta5.gps).toEqual({ lat: 1, lon: 2 });
    putSettings({ v: 2, places: false });
    m.forgetPartner();
    r = await m.partnerPass(lib as any, people);
    expect(r.narrowed).toBe(1);
    expect((decryptSharedMeta(s, unb64(s, st.rows.get(id(5))!.meta_enc), placed.itemKey, SHARE, id(5)) as any).gps).toBeUndefined();
  });

  it("without usable settings adds nothing but still takes out what must leave", async () => {
    const a = item(1), b = item(2);
    st.rows.set(b.id, ownRow(b));
    let m = await fresh();
    const lib = [a, { ...b, meta: { ...b.meta, archived: true } }];
    expect(await m.partnerPass(lib as any, people)).toEqual({ added: 0, removed: 1, narrowed: 0, more: false });
    expect(st.rows.size).toBe(0);
    // settings naming another share: not used
    putSettings({ v: 1, s: "6f".repeat(16) });
    m = await fresh();
    expect((await m.partnerPass([a] as any, people)).added).toBe(0);
  });

  it("refuses settings older than this browser saw (rollback) and saves above them", async () => {
    putSettings({ v: 5 });
    const m = await fresh();
    expect((await m.loadPartnerSettings()).state).toBe("ok");
    const old = st.blob; putSettings({ v: 3 });
    expect((await m.loadPartnerSettings()).state).toBe("rolled_back");
    expect((await m.partnerPass([item(1)] as any, people)).added).toBe(0);
    st.blob = { ...old!, version: st.blob!.version };
    await m.loadPartnerSettings();
    const saved = await m.savePartnerSettings({ s: SHARE, since: 0, people: [], places: false });
    expect(saved.v).toBe(6);
  });

  it("with people chosen, adds only their photos, and nothing while the face groups aren't ready", async () => {
    putSettings({ v: 1, people: ["p1"] });
    const lib = [item(1), item(2), item(3)];
    st.rows.set(id(3), ownRow(lib[2]));
    const m = await fresh();
    const notReady = await m.partnerPass(lib as any, { ready: false, vouched: async () => new Set([id(2)]) });
    expect(notReady).toEqual({ added: 0, removed: 0, narrowed: 0, more: false }); // the share isn't emptied
    // faces not all vouched yet (an entry only sealed to the public key): nothing added, nothing taken out for the people
    const unsure = await m.partnerPass(lib as any, { ready: true, vouched: async () => null });
    expect(unsure).toEqual({ added: 0, removed: 0, narrowed: 0, more: false });
    const asked: string[][] = [];
    const r = await m.partnerPass(lib as any, { ready: true, vouched: async (ids) => { asked.push(ids); return new Set([id(2)]); } });
    expect(asked).toEqual([["p1"]]);
    expect(r).toEqual({ added: 1, removed: 1, narrowed: 0, more: false });
    expect([...st.rows.keys()]).toEqual([id(2)]);
  });

  it("keeps an own row of a photo this browser can't vouch for, and never adds one", async () => {
    putSettings({ v: 1 });
    const sealedHasRow = item(1, { sealed: true }), sealedNoRow = item(2, { sealed: true });
    st.rows.set(sealedHasRow.id, ownRow(sealedHasRow));
    const m = await fresh();
    expect(await m.partnerPass([sealedHasRow, sealedNoRow] as any, people)).toEqual({ added: 0, removed: 0, narrowed: 0, more: false });
    expect([...st.rows.keys()]).toEqual([id(1)]);
  });

  it("is bounded per pass and resumes; a changed epoch is loaded once and retried; a key due is made first", async () => {
    putSettings({ v: 1 });
    const lib = Array.from({ length: 7 }, (_, i) => item(i + 1));
    const m = await fresh();
    let r = await m.partnerPass(lib as any, people, { add: 3, remove: 3 });
    expect(r).toEqual({ added: 3, removed: 0, narrowed: 0, more: true });
    expect([...st.rows.keys()].sort()).toEqual([id(5), id(6), id(7)]); // newest first
    st.failNextAdd = "epoch_changed";
    r = await m.partnerPass(lib as any, people, { add: 3, remove: 3 });
    expect(r.added).toBe(3);
    st.share = { ...st.share, keyDue: true };
    r = await m.partnerPass(lib as any, people, { add: 3, remove: 3 });
    expect(st.rotated).toBe(1);
    expect(r.added).toBe(1);
    expect(r.more).toBe(false);
  });

  it("a frozen share only loses rows", async () => {
    putSettings({ v: 1 });
    st.share = { ...st.share, frozen: true };
    const gone = item(9);
    st.rows.set(gone.id, ownRow(gone));
    const m = await fresh();
    expect(await m.partnerPass([item(1)] as any, people)).toEqual({ added: 0, removed: 1, narrowed: 0, more: false });
  });

  it("a photo moved into the locked folder or the archive leaves the share at once", async () => {
    const m = await fresh();
    m.hookPartner();
    const a = item(1);
    st.rows.set(a.id, ownRow(a));
    for (const f of st.hooks) f(a, { ...a.meta, locked: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(st.rows.size).toBe(0);
    st.rows.set(a.id, ownRow(a));
    for (const f of st.hooks) f(a, { ...a.meta, favorite: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(st.rows.size).toBe(1);
  });
});
