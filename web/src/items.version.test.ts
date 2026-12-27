import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMe } from "./test-account";
import { b64, getSodium, type Sodium } from "./crypto/sodium";
import { encryptMeta, newItemKey, wrapItemKey } from "./crypto/item";
import { versionStoreId } from "./crypto/metaVersion";

// A server that hands out an older sealed copy of an item's metadata (a removed place back) is not followed: in the
// session the newer metadata stays; after a lock, when only its version is known, the item is marked stale and a
// download never gives the original by default. The server and the browser's storage are stand-ins; crypto is real.
const pages = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("./api", () => ({
  api: async (_m: string, path: string) => (path.startsWith("/api/items") ? { items: pages.list, next: "", cursor: "c" + Math.random(), quota_left: 1, unlimited: true } : {}),
  getBytes: async () => new Uint8Array(), putBytes: async () => {},
}));
// as in a browser, the stored keys are also the object's own keys (Object.keys(localStorage))
const store = new Map<string, string>();
const ls: any = {};
for (const [k, f] of Object.entries({
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); ls[k] = v; },
  removeItem: (k: string) => { store.delete(k); delete ls[k]; },
})) Object.defineProperty(ls, k, { value: f, enumerable: false });
(globalThis as any).localStorage = ls;

let s: Sodium;
const master = new Uint8Array(32).fill(3);
const id = "0123456789abcdef0123456789abcdef";
let itemKey: Uint8Array;
beforeAll(async () => { s = await getSodium(); itemKey = newItemKey(s); });

// the record is named by the account's public key, not by the user id the server reports
const mvKey = () => "cf-mv:" + versionStoreId(accountMe(s, master).publicKey);
const reload = async (user = { id: "u1", email: "a@x.org", role: "user" as const }) => {
  vi.resetModules();
  const items = await import("./items");
  const { mem } = await import("./state");
  mem.me = accountMe(s, master, user) as never;
  mem.masterKey = master.slice();
  return items;
};

const record = (meta: object) => ({
  id, kind: "image", size: 10, segment_count: 1, created_at: 1, has_thumb: false, has_preview: false,
  wrapped_item_key: b64(s, wrapItemKey(s, itemKey, master, id)), meta_enc: b64(s, encryptMeta(s, meta, itemKey, id)),
});
const base = { name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 1, capture_ts: 1 };
const uploaded = { ...base, gps: { lat: 46.5, lon: 7.5 } };
const removed = { ...base, orig: { gps: { lat: 46.5, lon: 7.5 } }, mv: 1 };

beforeEach(async () => {
  vi.resetModules();
  for (const k of [...store.keys()]) ls.removeItem(k);
  const { mem } = await import("./state");
  mem.me = accountMe(s, master) as never;
  mem.masterKey = master.slice();
});

describe("older metadata from the server", () => {
  it("keeps the newer metadata seen in this session", async () => {
    const items = await import("./items");
    pages.list = [record(removed)];
    expect((await items.loadItems()).items[0].meta?.gps).toBeUndefined();
    pages.list = [record(uploaded)]; // the server replays the upload's metadata
    const it = (await items.loadItems()).items[0];
    expect(it.meta?.gps).toBeUndefined();
    expect(it.meta?.mv).toBe(1);
    expect(it.stale).toBeFalsy();
  });

  it("after this browser's own change, the copy from before is not taken from what was decrypted in this session", async () => {
    const items = await import("./items");
    const before = record(removed);
    pages.list = [before];
    const [it] = (await items.loadItems()).items;
    await items.writeMeta(it, { ...it.meta!, gps: { lat: 1, lon: 2 } }); // version 2
    pages.list = [before]; // the server lists the very copy from before again
    const back = (await items.loadItems()).items[0];
    expect(back.stale).toBe(true);
    expect(items.writable(back)).toBe(false);
  });

  it("after a lock only the version is known: the item is stale and never downloads as the original", async () => {
    let items = await import("./items");
    pages.list = [record(removed)];
    await items.loadItems();
    expect(JSON.parse(store.get(mvKey())!)).toEqual([[id, 1, expect.stringMatching(/^[0-9a-f]{16}$/)]]); // ids, numbers, digests only
    vi.resetModules();
    items = await import("./items"); // a reload of the tab: nothing decrypted is left
    const { mem } = await import("./state");
    mem.me = accountMe(s, master) as never;
    mem.masterKey = master.slice();
    pages.list = [record(uploaded)];
    const it = (await items.loadItems()).items[0];
    expect(it.stale).toBe(true);
    const { leavesAs } = await import("./edit/edit");
    expect(leavesAs(it.kind, it.meta, it.stale)).toBe("retag"); // its own pixels, no place
    const { splitLocked } = await import("./edit/folders");
    expect(splitLocked([it]).open).toEqual([]); // handled as locked: no open view shows it
    // a newer version is taken as usual
    pages.list = [record({ ...uploaded, mv: 2 })];
    items.forgetDecrypted();
    expect((await items.loadItems()).items[0].stale).toBeFalsy();
  });

  it("a lock and a session the server ended keep the versions; only the person's own sign-out forgets them", async () => {
    let items = await import("./items");
    pages.list = [record(removed)];
    await items.loadItems();
    // what a lock and every session end run (main.tsx forgetKeys, auth.forgetLocal)
    items.forgetDecrypted();
    items.clearUploadMemory();
    expect(store.has(mvKey())).toBe(true);
    vi.resetModules();
    items = await import("./items");
    const { mem } = await import("./state");
    mem.me = accountMe(s, master) as never;
    mem.masterKey = master.slice();
    pages.list = [record(uploaded)]; // replayed after signing in again
    expect((await items.loadItems()).items[0].stale).toBe(true);
    items.forgetVersions(); // auth.logout, auth.deleteAccount
    expect(store.has(mvKey())).toBe(false);
  });

  it("another copy at the version seen is stale (made from an older copy), the one seen in this session stays", async () => {
    let items = await import("./items");
    const locked = { ...base, locked: true, mv: 1 };
    const seen = record(locked);
    pages.list = [seen];
    await items.loadItems();
    pages.list = [record({ ...uploaded, archived: true, mv: 1 })]; // a second device's change from version 0
    let it = (await items.loadItems()).items[0];
    expect(it.stale).toBeFalsy();
    expect(it.meta?.locked).toBe(true); // the copy seen here stays
    vi.resetModules();
    items = await import("./items");
    const { mem } = await import("./state");
    mem.me = accountMe(s, master) as never;
    mem.masterKey = master.slice();
    it = (await items.loadItems()).items[0];
    expect(it.stale).toBe(true);
    const { splitLocked } = await import("./edit/folders");
    expect(splitLocked([it]).locked).toEqual([it]);
    pages.list = [seen];
    items.forgetDecrypted();
    expect((await items.loadItems()).items[0].stale).toBeFalsy();
  });

  it("a stale item is never changed here: not editable, not written, no location added", async () => {
    let items = await import("./items");
    pages.list = [record(removed)];
    await items.loadItems();
    vi.resetModules();
    items = await import("./items");
    const { mem } = await import("./state");
    mem.me = accountMe(s, master) as never;
    mem.masterKey = master.slice();
    pages.list = [{ ...record(uploaded), kind: "video" }];
    const it = (await items.loadItems()).items[0];
    expect(it.stale).toBe(true);
    const { canEdit, storeMeta, saveEdit } = await import("./edit/apply");
    expect(canEdit(it)).toBe(false);
    await expect(storeMeta(it, it.meta!)).rejects.toThrow(/newest details/);
    await expect(saveEdit(it, it.meta!)).rejects.toThrow(/newest details/);
    await expect(items.writeMeta(it, it.meta!)).rejects.toThrow(/newest details/);
    const { lackingVideos } = await import("./map/relocate");
    const video = { ...it, kind: "video" as const, meta: { ...it.meta!, gps: undefined } };
    expect(lackingVideos([video], new Set())).toEqual([]);
    expect(lackingVideos([{ ...video, stale: false }], new Set())).toHaveLength(1);
  });

  it("a user id the server changes doesn't make this browser forget the versions seen", async () => {
    const items = await import("./items");
    pages.list = [record(removed)];
    await items.loadItems();
    expect(store.has("cf-mv:u1")).toBe(false);
    const again = await reload({ id: "u2", email: "a@x.org", role: "user" }); // same account, another id reported
    pages.list = [record(uploaded)];
    expect((await again.loadItems()).items[0].stale).toBe(true);
  });

  it("the record kept under the user id before is taken in and left for sign-out to remove", async () => {
    const other = "fedcba9876543210fedcba9876543210";
    ls.setItem("cf-mv:u1", JSON.stringify([[id, 1], [other, 4]]));
    ls.setItem(mvKey(), JSON.stringify([[other, 2]]));
    const items = await import("./items");
    pages.list = [record(uploaded)];
    expect((await items.loadItems()).items[0].stale).toBe(true);
    expect(store.has("cf-mv:u1")).toBe(true);
    expect(JSON.parse(store.get(mvKey())!)).toEqual(expect.arrayContaining([[other, 4], [id, 1]]));
  });

  it("a user id that names the record itself never deletes it", async () => {
    const items = await import("./items");
    pages.list = [record(removed)];
    await items.loadItems();
    const name = mvKey().slice("cf-mv:".length);
    const again = await reload({ id: name, email: "a@x.org", role: "user" });
    pages.list = [record(uploaded)];
    expect((await again.loadItems()).items[0].stale).toBe(true);
    expect(store.has(mvKey())).toBe(true);
  });

  it("a version another tab noted stays when this tab saves", async () => {
    const other = "fedcba9876543210fedcba9876543210";
    const items = await import("./items");
    pages.list = [record(base)];
    await items.loadItems(); // this tab holds its record (nothing above version 0 yet)
    ls.setItem(mvKey(), JSON.stringify([[other, 7]])); // another tab saves meanwhile
    pages.list = [record(removed)];
    items.forgetDecrypted();
    await items.loadItems(); // this tab notes version 1 and saves
    expect(JSON.parse(store.get(mvKey())!)).toEqual(expect.arrayContaining([[other, 7], [id, 1, expect.any(String)]]));
  });
});
