import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The partner catch-up (docs/SHARING.md section 19): one pass against a stand-in server that keeps the share's rows, with
// real crypto. What the settings want is added (places off: no place in the shared copy, the original withheld where
// one may hold a place), what they no longer want leaves, a row carrying a place while places are off is narrowed, a
// second pass changes nothing, and without usable settings nothing is added (only what must leave goes). The locked
// folder's photos are never added.
const server = vi.hoisted(() => {
  class FakeApiError extends Error {
    constructor(public status: number, message: string, public detail = "", public code = "", public body: unknown = null) { super(message); }
  }
  return { handle: null as null | ((m: string, p: string, b: unknown) => unknown), FakeApiError };
});
vi.mock("./api", () => ({
  api: async (m: string, p: string, b?: unknown) => server.handle!(m, p, b),
  ApiError: server.FakeApiError,
}));

import { getSodium, b64, unb64, type Sodium } from "@crypto/sodium";
import { decryptSharedMeta, encryptSharedMeta, newShareKey, sharedMetaOf, unwrapShareItemKey, wrapShareItemKey } from "@crypto/share";
import { newPartnerSettings, type PartnerSettings } from "@crypto/partner";
import { metaDigest } from "@crypto/metaVersion";
import { linkMotion } from "@motion/link";
import { ApiError } from "./api";
import { candidateOf, judgeRow, partnerPass, partnerRow, type PartnerLibItem, type PartnerShare } from "./partnerSync";
import type { Item, ItemMeta } from "./library";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const SHARE = "5a".repeat(16);
const DAY = 86_400_000;
const hexId = (n: number) => n.toString(16).padStart(32, "0");

interface Row { id: string; key_wrap: string; meta_enc: string; orig: number }
interface Fake { rows: Map<string, Row>; calls: string[]; epoch: number; failNext?: string }
let fake: Fake;
let share: PartnerShare;

function serve(f: Fake) {
  server.handle = (m, p, b) => {
    f.calls.push(`${m} ${p.replace(SHARE, "S")}`);
    const items = /^\/api\/shares\/([0-9a-f]{32})\/items(?:\?after=(.*))?$/.exec(p);
    if (m === "GET" && items) {
      const all = [...f.rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      return { items: all.map((r) => ({ ...r, kind: "image", size: 1, segment_count: 1, has_thumb: true, has_preview: true, created_at: 1, added_by: "o", added_at: 1 })), next: "" };
    }
    if (m === "PUT" && items) {
      const body = b as { epoch: number; items: Row[] };
      if (f.failNext) { const c = f.failNext; f.failNext = undefined; throw new ApiError(409, c, "", c, { code: c }); }
      if (body.epoch !== f.epoch) throw new ApiError(409, "epoch", "", "epoch_changed", { code: "epoch_changed" });
      for (const r of body.items) f.rows.set(r.id, { ...r });
      return { ok: true };
    }
    const one = /^\/api\/shares\/[0-9a-f]{32}\/items\/([0-9a-f]{32})(\/meta)?$/.exec(p);
    if (one && m === "DELETE") {
      if (!f.rows.delete(one[1])) throw new ApiError(404, "not found");
      return { ok: true };
    }
    if (one && one[2] && m === "PUT") {
      const r = f.rows.get(one[1]);
      const body = b as { meta_enc: string; base: string; orig?: number };
      if (!r) throw new ApiError(404, "not found");
      if (body.base !== metaDigest(r.meta_enc)) throw new ApiError(409, "changed");
      r.meta_enc = body.meta_enc;
      if (body.orig === 0) r.orig = 0;
      return { ok: true };
    }
    throw new Error(`unexpected ${m} ${p}`);
  };
}

const meta = (over: Partial<ItemMeta> = {}): ItemMeta => ({ name: "a.jpg", mime: "image/jpeg", size: 1, lastModified: 1, capture_ts: 10 * DAY, gps_read: true, ...over });
function lib(n: number, over: Partial<ItemMeta> = {}, opts: { locked?: boolean; ready?: boolean; kind?: Item["kind"] } = {}): PartnerLibItem {
  const item: Item = { id: hexId(n), kind: opts.kind ?? "image", size: 1, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, meta: meta(over), itemKey: s.randombytes_buf(32) };
  return { item, ready: opts.ready ?? true, locked: !!opts.locked };
}
/** A row as the owner would have added it (places as given). */
function rowOf(x: PartnerLibItem, places: boolean, key = share.key!, epoch = share.epoch, itemKey = x.item.itemKey!): Row {
  return {
    id: x.item.id,
    key_wrap: b64(s, wrapShareItemKey(s, itemKey, key, SHARE, epoch, x.item.id)),
    meta_enc: b64(s, encryptSharedMeta(s, sharedMetaOf(x.item.meta as unknown as Record<string, unknown>, places), itemKey, SHARE, x.item.id)),
    orig: 1,
  };
}
const hooks = { check: () => {}, reload: async () => share, rotate: async () => true };
const settings = (over: Partial<PartnerSettings> = {}): PartnerSettings => ({ ...newPartnerSettings(SHARE), ...over });
const run = (library: PartnerLibItem[], st: PartnerSettings | null, personItems: Set<string> | null = null) => partnerPass({ s, share, settings: st, library, personItems }, hooks);
const sharedOf = (r: Row, x: PartnerLibItem) => decryptSharedMeta(s, unb64(s, r.meta_enc), x.item.itemKey!, SHARE, r.id) as unknown as Record<string, unknown>;

beforeEach(() => {
  share = { id: SHARE, epoch: 1, key: newShareKey(s), keyDue: false, frozen: false };
  fake = { rows: new Map(), calls: [], epoch: 1 };
  serve(fake);
});

describe("a catch-up pass", () => {
  it("adds what the settings want, under the share's key, without places, and the original only where no place may be in it", async () => {
    const plain = lib(1);
    const withPlace = lib(2, { gps: { lat: 47, lon: 8 } });
    const video = lib(3, { name: "v.mp4", mime: "video/mp4", gps_read: undefined }, { kind: "video" });
    const r = await run([plain, withPlace, video], settings());
    expect(r.added).toBe(3);
    const got = (x: PartnerLibItem) => fake.rows.get(x.item.id)!;
    for (const x of [plain, withPlace, video]) {
      const ik = unwrapShareItemKey(s, unb64(s, got(x).key_wrap), share.key!, SHARE, 1, x.item.id);
      expect(s.memcmp(ik, x.item.itemKey!)).toBe(true);
      expect(sharedOf(got(x), x).gps).toBeUndefined();
    }
    expect(got(plain).orig).toBe(1);
    expect(got(withPlace).orig).toBe(0);
    expect(got(video).orig).toBe(0); // "ask" (a video that may hold a place) goes as its still
  });

  it("a motion photo's video follows its photo, linked for members, never with a place that isn't included", async () => {
    const pair = (n: number, v: number, pm: Partial<ItemMeta> = {}, vm: Partial<ItemMeta> = {}) => {
      const photo = lib(n, { motion: { id: hexId(v), from: "file" }, ...pm });
      const video = { ...lib(v, { name: "v.mp4", mime: "video/mp4", motion_of: hexId(n), ...vm }, { kind: "video" }), motionOf: hexId(n) };
      return [photo, video];
    };
    const [p1, v2] = pair(1, 2);
    const [p3, v4] = pair(3, 4, {}, { gps: { lat: 47, lon: 8 } }); // its file holds a place, places off
    const [p5, v6] = pair(5, 6, { orig: { capture_ts: 1 } }); // the photo's date was changed
    fake.rows.set(v4.item.id, rowOf(v4, true)); // shared with places on before: may no longer go along
    const r = await run([p1, v2, p3, v4, p5, v6], settings());
    expect([...fake.rows.keys()].sort()).toEqual([1, 2, 3, 5].map(hexId));
    expect(r.removed).toBe(1);
    expect(fake.rows.get(v2.item.id)!.orig).toBe(1);
    const seen = [p1, v2, p3, p5].map((x) => ({ id: x.item.id, kind: x.item.kind, meta: sharedOf(fake.rows.get(x.item.id)!, x) }));
    expect(linkMotion(seen).parts.get(hexId(1))?.id).toBe(hexId(2));
    // the photo moves into the locked folder: the video leaves with it
    await run([{ ...p1, locked: true }, v2, p3, v4, p5, v6], settings());
    expect(fake.rows.has(hexId(1)) || fake.rows.has(hexId(2))).toBe(false);
  });

  it("with places on, the place goes along and so does the original", async () => {
    const withPlace = lib(2, { gps: { lat: 47, lon: 8 } });
    await run([withPlace], settings({ places: true }));
    const row = fake.rows.get(withPlace.item.id)!;
    expect(sharedOf(row, withPlace).gps).toEqual({ lat: 47, lon: 8 });
    expect(row.orig).toBe(1);
  });

  it("never adds the locked folder's photos, archived ones, unready ones, or ones before the date or not of the people chosen", async () => {
    const ok = lib(1);
    const locked = lib(2, {}, { locked: true });
    const lockedMeta = lib(3, { locked: true });
    const archived = lib(4, { archived: true });
    const unready = lib(5, {}, { ready: false });
    const old = lib(6, { capture_ts: 1 * DAY });
    await run([ok, locked, lockedMeta, archived, unready, old], settings({ since: 5 * DAY }));
    expect([...fake.rows.keys()]).toEqual([ok.item.id]);
    // people chosen: only their photos; while this phone can't tell (null), nothing at all
    fake.rows.clear();
    await run([ok, lib(7)], settings({ people: ["abcdef0123456789"] }), null);
    expect(fake.rows.size).toBe(0);
    await run([ok, lib(7)], settings({ people: ["abcdef0123456789"] }), new Set([hexId(7)]));
    expect([...fake.rows.keys()]).toEqual([hexId(7)]);
  });

  it("takes out what is no longer wanted: moved into the locked folder or the archive, gone, or not the photo's own row", async () => {
    const keep = lib(1), toLock = lib(2), toArchive = lib(3), gone = lib(4), forged = lib(5);
    for (const x of [keep, toLock, toArchive, gone]) fake.rows.set(x.item.id, rowOf(x, false));
    // a row the server made up for a photo of the library, under a key of its own
    fake.rows.set(forged.item.id, rowOf(forged, false, share.key!, 1, s.randombytes_buf(32)));
    const nowLocked = { ...toLock, locked: true };
    const nowArchived = lib(3, { archived: true }); nowArchived.item.itemKey = toArchive.item.itemKey;
    const r = await run([keep, nowLocked, nowArchived, forged], settings());
    expect(r.removed).toBe(4);
    // the forged row went, and the photo was added again with a row of its own
    expect([...fake.rows.keys()].sort()).toEqual([keep.item.id, forged.item.id]);
    expect(judgeRow(s, share, { ...fake.rows.get(forged.item.id)!, kind: "image", size: 1, segment_count: 1, has_thumb: true, has_preview: true, created_at: 1, added_by: "", added_at: 0 }, forged).own).toBe(true);
  });

  it("keeps a photo this phone can't vouch for while the share holds its own row (another phone added it), but never adds one", async () => {
    const elsewhere = lib(1, {}, { ready: false }), fresh = lib(2, {}, { ready: false });
    fake.rows.set(elsewhere.item.id, rowOf(elsewhere, false));
    const r = await run([elsewhere, fresh], settings());
    expect(r).toMatchObject({ added: 0, removed: 0 });
    expect([...fake.rows.keys()]).toEqual([elsewhere.item.id]);
  });

  it("narrows a row that carries a place while places are off (no place, the original withheld)", async () => {
    const x = lib(1, { gps: { lat: 47, lon: 8 } });
    fake.rows.set(x.item.id, rowOf(x, true));
    const r = await run([x], settings({ places: false }));
    expect(r.narrowed).toBe(1);
    expect(r.added).toBe(0);
    const row = fake.rows.get(x.item.id)!;
    expect(sharedOf(row, x).gps).toBeUndefined();
    expect(row.orig).toBe(0);
  });

  it("changes nothing on a second pass (idempotent)", async () => {
    const all = [lib(1), lib(2, { gps: { lat: 1, lon: 2 } }), lib(3, {}, { locked: true })];
    await run(all, settings());
    const before = JSON.stringify([...fake.rows.entries()]);
    fake.calls = [];
    const r = await run(all, settings());
    expect(r).toMatchObject({ added: 0, removed: 0, narrowed: 0, more: false });
    expect(fake.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    expect(JSON.stringify([...fake.rows.entries()])).toBe(before);
  });

  it("adds nothing without usable settings, but still takes out the locked folder's photos", async () => {
    const shared = lib(1), locked = lib(2);
    fake.rows.set(shared.item.id, rowOf(shared, true));
    fake.rows.set(locked.item.id, rowOf(locked, false));
    const r = await run([shared, { ...locked, locked: true }, lib(3)], null);
    expect(r.added).toBe(0);
    expect(r.narrowed).toBe(0); // nothing rewritten either
    expect([...fake.rows.keys()]).toEqual([shared.item.id]);
  });

  it("goes on under the new key after a new epoch (409 epoch_changed), and makes a due key first (409 needs_rotation)", async () => {
    const x = lib(1);
    const next: PartnerShare = { ...share, epoch: 2, key: newShareKey(s) };
    fake.epoch = 2;
    const reloads: number[] = [];
    const r = await partnerPass({ s, share, settings: settings(), library: [x], personItems: null }, { ...hooks, reload: async () => { reloads.push(1); return next; } });
    expect(r.added).toBe(1);
    expect(reloads.length).toBe(1);
    const ik = unwrapShareItemKey(s, unb64(s, fake.rows.get(x.item.id)!.key_wrap), next.key!, SHARE, 2, x.item.id);
    expect(s.memcmp(ik, x.item.itemKey!)).toBe(true);

    share = { ...next };
    fake.rows.clear(); fake.failNext = "needs_rotation";
    const rotated: string[] = [];
    const r2 = await partnerPass({ s, share, settings: settings(), library: [x], personItems: null }, { ...hooks, rotate: async (id) => { rotated.push(id); return true; } });
    expect(rotated).toEqual([SHARE]);
    expect(r2.added).toBe(1);
  });

  it("is bounded per pass and says when more is left", async () => {
    const many = Array.from({ length: 7 }, (_, i) => lib(i + 1));
    const r = await partnerPass({ s, share, settings: settings(), library: many, personItems: null, limits: { add: 3, remove: 10 } }, hooks);
    expect(r.added).toBe(3);
    expect(r.more).toBe(true);
  });

  it("the plan's view of a photo: capture time, or the upload time where there is none", () => {
    const x = lib(1, { capture_ts: 0 });
    expect(candidateOf(x).capture).toBe(1000);
    expect(candidateOf(lib(2)).capture).toBe(10 * DAY);
    expect(candidateOf({ ...lib(3), locked: true }).locked).toBe(true);
  });
});

describe("a shared library's rows for files without a file type, places off", () => {
  it("a photo or video shown as other still goes without its original; one read for a place and a PDF with it", () => {
    const sh = { id: "a".repeat(32), epoch: 1, key: newShareKey(s) } as unknown as PartnerShare;
    const it = (mime: string, name: string, extra: object = {}) =>
      ({ id: "b".repeat(32), kind: "other", size: 1, segment_count: 1, created_at: 1, has_thumb: false, has_preview: false, itemKey: new Uint8Array(32).fill(2),
        meta: { name, mime, size: 1, lastModified: 0, capture_ts: 1, ...extra } } as unknown as Item);
    const orig = (x: Item, places = false) => partnerRow(s, sh, x, places).orig;
    expect([orig(it("application/octet-stream", "IMG_1.jpg")), orig(it("", "a.png")), orig(it("", "a.dng")), orig(it("", "clip.webm"))]).toEqual([0, 0, 0, 0]);
    expect([orig(it("", "a.jpg", { gps_read: true })), orig(it("application/pdf", "a.pdf")), orig(it("", "a.jpg"), true)]).toEqual([1, 1, 1]);
  });
});
