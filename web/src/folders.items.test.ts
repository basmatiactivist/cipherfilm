import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMe } from "./test-account";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import { decryptMeta, encryptMeta, kemKeyPair, newItemKey, sealItemKeyV3, wrapItemKey } from "./crypto/item";
import { sealItemKey } from "./crypto/v2fixture";

// Archive and locked folder (edit/folders.ts): the folder is written only inside the encrypted metadata, as its next
// version, and a locked item never reaches the list the other views read. The server is a stand-in; crypto is real.
const server = vi.hoisted(() => ({ list: [] as any[], puts: [] as { path: string; body: any }[], refuse: 0 }));
vi.mock("./api", () => ({
  api: async (method: string, path: string, body: any) => {
    if (method === "PUT") {
      server.puts.push({ path, body });
      if (server.refuse > 0) { server.refuse--; throw Object.assign(new Error("the item changed meanwhile"), { status: 409 }); }
      return { ok: true };
    }
    return path.startsWith("/api/items") ? { items: server.list, next: "", cursor: "c" + Math.random(), quota_left: 1, unlimited: true } : {};
  },
  getBytes: async () => new Uint8Array(), putBytes: async () => {},
}));
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

let s: Sodium;
const master = new Uint8Array(32).fill(5);
const ids = ["0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210", "00000000000000000000000000000001"];
const keys: Uint8Array[] = [];
beforeAll(async () => { s = await getSodium(); for (let i = 0; i < ids.length; i++) keys.push(newItemKey(s)); });

const record = (i: number, meta: object) => ({
  id: ids[i], kind: "image", size: 10, segment_count: 1, created_at: 1, has_thumb: true, has_preview: false,
  wrapped_item_key: b64(s, wrapItemKey(s, keys[i], master, ids[i])), meta_enc: b64(s, encryptMeta(s, meta, keys[i], ids[i])),
});
const base = { name: "receipt.jpg", mime: "image/jpeg", size: 10, lastModified: 1, capture_ts: 1, gps: { lat: 46.5, lon: 7.5 } };

beforeEach(async () => {
  vi.resetModules();
  server.puts = []; server.refuse = 0;
  const { mem } = await import("./state");
  mem.me = accountMe(s, master) as never;
  mem.masterKey = master.slice();
});

describe("moving to a folder", () => {
  it("writes the flag inside the encrypted metadata only, one version higher, every other field kept", async () => {
    const items = await import("./items");
    server.list = [record(0, { ...base, mv: 2, future: "kept" }), record(1, base)];
    const list = (await items.loadItems()).items;
    const r = await items.moveToFolder(list, "locked");
    expect(r).toEqual({ moved: expect.arrayContaining(ids.slice(0, 2)), failed: 0, notOwned: 0 });
    expect(server.puts).toHaveLength(2);
    for (const put of server.puts) {
      // the request carries nothing but the sealed metadata and which sealed copy it was made from: no flag, no name,
      // no place in plain text
      expect(Object.keys(put.body)).toEqual(["meta_enc", "base"]);
      const { metaDigest } = await import("./crypto/metaVersion");
      expect(put.body.base).toBe(metaDigest(server.list.find((x) => x.id === put.path.split("/")[3]).meta_enc));
      const raw = new TextDecoder().decode(unb64(s, put.body.meta_enc));
      for (const word of ["locked", "archived", "receipt", "46.5"]) expect(raw).not.toContain(word);
      const i = ids.indexOf(put.path.split("/")[3]);
      const meta = decryptMeta<any>(s, unb64(s, put.body.meta_enc), keys[i], ids[i]);
      expect(meta.locked).toBe(true);
      expect(meta.archived).toBeUndefined();
      expect(meta.gps).toEqual(base.gps);
      if (i === 0) { expect(meta.mv).toBe(3); expect(meta.future).toBe("kept"); } else expect(meta.mv).toBe(1);
    }
  });

  it("reads the flags back, and only true counts", async () => {
    const items = await import("./items");
    const { splitLocked, mainGrid, archived } = await import("./edit/folders");
    server.list = [record(0, { ...base, locked: true }), record(1, { ...base, archived: true, locked: "yes" }), record(2, { ...base, archived: 1 })];
    const list = (await items.loadItems()).items;
    const { open, locked } = splitLocked(list);
    expect(locked.map((i) => i.id)).toEqual([ids[0]]);
    expect(open.map((i) => i.id).sort()).toEqual([ids[1], ids[2]].sort());
    expect(open.find((i) => i.id === ids[1])!.meta).not.toHaveProperty("locked");
    expect(archived(open).map((i) => i.id)).toEqual([ids[1]]);
    expect(mainGrid(open).map((i) => i.id)).toEqual([ids[2]]);
  });

  it("leaves unreadable and stale items alone", async () => {
    const items = await import("./items");
    server.list = [record(0, base)];
    const [it] = (await items.loadItems()).items;
    const r = await items.moveToFolder([{ ...it, stale: true }, { ...it, id: ids[1], broken: true }], "archive").catch((e) => e);
    expect(r).toEqual({ moved: [], failed: 2, notOwned: 0 });
    expect(server.puts).toHaveLength(0);
  });

  it("an item another device changed meanwhile is loaded again and moved from its current metadata", async () => {
    const items = await import("./items");
    const { metaDigest } = await import("./crypto/metaVersion");
    server.list = [record(0, base)];
    const list = (await items.loadItems()).items;
    // meanwhile another device removed the place (version 1); the server refuses the change made from version 0 once
    server.list = [record(0, { ...base, gps: undefined, mv: 1 })];
    server.refuse = 1;
    expect(await items.moveToFolder(list, "locked")).toEqual({ moved: [ids[0]], failed: 0, notOwned: 0 });
    expect(server.puts).toHaveLength(2);
    expect(server.puts[1].body.base).toBe(metaDigest(server.list[0].meta_enc));
    const meta = decryptMeta<any>(s, unb64(s, server.puts[1].body.meta_enc), keys[0], ids[0]);
    expect(meta).toMatchObject({ locked: true, mv: 2 });
    expect(meta.gps).toBeUndefined(); // the other device's change stays
    // the server lists what was written (an older copy would now be stale: items.version.test.ts)
    server.list = [{ ...server.list[0], meta_enc: server.puts[1].body.meta_enc }];
    // refused again: given up, not written over
    server.refuse = 2; server.puts = [];
    const now = (await items.loadItems()).items;
    await expect(items.moveToFolder(now, "archive")).rejects.toThrow(/changed on another device/);
    expect(server.puts).toHaveLength(2);
  });

  it("a stale item is handled as a locked one: never in the open views", async () => {
    const { splitLocked } = await import("./edit/folders");
    const items = await import("./items");
    server.list = [record(0, base)];
    const [it] = (await items.loadItems()).items;
    const { open, locked } = splitLocked([{ ...it, stale: true }, { ...it, id: ids[1] }]);
    expect(locked.map((i) => i.id)).toEqual([ids[0]]);
    expect(open.map((i) => i.id)).toEqual([ids[1]]);
  });

  it("never writes into an item whose key is only sealed to the public key (as the phone refuses it)", async () => {
    // anyone holding the public key (the server, a stolen session) can add such an item under a key of their own:
    // a move, a date, a place or a crop written into it would reach them
    const items = await import("./items");
    const { canEdit } = await import("./edit/apply");
    const { accountMe } = await import("./test-account");
    const kem = kemKeyPair(s, master);
    const sealedRec = (i: number, wrap: (k: Uint8Array) => Uint8Array) => ({ ...record(i, base), wrapped_item_key: b64(s, wrap(keys[i])) });
    server.list = [
      record(0, base),
      sealedRec(1, (k) => sealItemKeyV3(s, k, kem.pk, ids[1])),
      sealedRec(2, (k) => sealItemKey(s, k, accountMe(s, master).publicKey, ids[2])),
    ];
    const list = (await items.loadItems()).items;
    const byId = new Map(list.map((x) => [x.id, x]));
    // readable and shown, but not the person's to change here
    for (const id of ids.slice(1)) {
      const x = byId.get(id)!;
      expect(x.broken).toBeFalsy();
      expect(x.meta?.name).toBe("receipt.jpg");
      expect(x.sealed).toBe(true);
      expect(items.ownedHere(x)).toBe(false);
      expect(canEdit(x)).toBe(false);
      await expect(items.writeMeta(x, { ...x.meta!, gps: undefined })).rejects.toThrow(/device that uploaded it/);
    }
    expect(items.ownedHere(byId.get(ids[0])!)).toBe(true);
    expect(canEdit(byId.get(ids[0])!)).toBe(true);
    expect(server.puts).toHaveLength(0);
    const r = await items.moveToFolder(list, "locked");
    expect(r).toEqual({ moved: [ids[0]], failed: 0, notOwned: 2 });
    expect(server.puts.map((p) => p.path)).toEqual([`/api/items/${ids[0]}/meta`]);
    // a list load that reuses what was decrypted keeps the mark
    server.list = server.list.map((x) => ({ ...x, favorite: true }));
    for (const x of (await items.loadItems()).items) expect(!!x.sealed).toBe(x.id !== ids[0]);
  });
});
