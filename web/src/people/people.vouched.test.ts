import { beforeAll, describe, expect, it, vi } from "vitest";
import { getSodium, b64, type Sodium } from "../crypto/sodium";
import { kemKeyPair } from "../crypto/item";
import { encryptPeople, indexAuthKey, sealIndexEntryV3, vouchIndexEntry, type IndexEntry } from "../crypto/search";

// Which photos a partner share limited to people adds is decided only from vouched faces (docs/SEARCH.md "Vouched
// faces"): index entries are sealed to the account's public key, which the server holds, so it could make one with a
// chosen person's face vector for a photo the owner never chose.
const st = vi.hoisted(() => ({ master: new Uint8Array(32).fill(9), entries: [] as { item_id: string; data_enc: string; updated_at: number }[], people: "" }));
vi.mock("../search/content", () => ({ clearContent: () => {}, putVectors: () => {} }));
vi.mock("../state", () => ({ mem: { get masterKey() { return st.master; }, me: { user: { id: "alice", email: "a@example.invalid" }, wrapped_privkey: "" } } }));
vi.mock("../api", () => ({
  api: async (_m: string, path: string) => {
    if (path.startsWith("/api/index")) return { entries: st.entries, next: "" };
    if (path === "/api/me/blobs/people") return { data_enc: st.people, version: 1 };
    throw new Error(path);
  },
  ApiError: class extends Error {},
}));

let s: Sodium;
const half = (i: number) => { const b = new Uint8Array(256); b[2 * i + 1] = 0x3c; return b; }; // 1.0 at i, float16
const id = (n: number) => n.toString(16).padStart(32, "0");
function entryFor(item: string, faceAt: number, vouched: boolean) {
  const e: IndexEntry = { v: 1, m: "laionb32+yunet23+sface21/1", faces: [{ box: [0.1, 0.1, 0.3, 0.3], score: 0.95, emb: b64(s, half(faceAt)) }] };
  const key = indexAuthKey(s, st.master);
  const sealed = sealIndexEntryV3(s, vouched ? vouchIndexEntry(s, e, key, item) : e, kemKeyPair(s, st.master).pk, item);
  return { item_id: item, data_enc: b64(s, sealed), updated_at: 1 };
}

beforeAll(async () => {
  s = await getSodium();
  st.people = b64(s, encryptPeople(s, { v: 1, people: [{ id: "p1", name: "Anna", anchors: [`${id(1)}:0`], rejects: [] }] }, st.master, "alice"));
});

describe("vouchedPeopleItems", () => {
  it("groups only vouched faces, and can't tell while a library photo has faces only in an entry anyone could make", async () => {
    const live = new Set([id(1), id(2), id(3)]);
    // Anna's photo, vouched; an inserted entry with Anna's face for photo 2; photo 3 of someone else, vouched
    st.entries = [entryFor(id(1), 3, true), entryFor(id(2), 3, false), entryFor(id(3), 7, true)];
    vi.resetModules();
    const p = await import("./people");
    await p.refreshIndex(true);
    expect(await p.vouchedPeopleItems(["p1"], live)).toBeNull();
    // the inserted item isn't in the library: its faces are left out, the rest decides
    expect([...(await p.vouchedPeopleItems(["p1"], new Set([id(1), id(3)])))!]).toEqual([id(1)]);
  });

  it("takes a photo once its entry is vouched", async () => {
    st.entries = [entryFor(id(1), 3, true), entryFor(id(2), 3, true), entryFor(id(3), 7, true)];
    vi.resetModules();
    const p = await import("./people");
    await p.refreshIndex(true);
    expect([...(await p.vouchedPeopleItems(["p1"], new Set([id(1), id(2), id(3)])))!].sort()).toEqual([id(1), id(2)]);
    expect([...(await p.vouchedPeopleItems(["nobody"], new Set([id(1), id(2), id(3)])))!]).toEqual([]);
  });

  it("an entry of another account's key isn't vouched here", async () => {
    const mine = st.master;
    // sealed to this account but tagged by someone else: as the server could, had it a tag key
    const e: IndexEntry = { v: 1, m: "laionb32+yunet23+sface21/1", faces: [{ box: [0.1, 0.1, 0.3, 0.3], score: 0.95, emb: b64(s, half(3)) }] };
    const other = vouchIndexEntry(s, e, indexAuthKey(s, new Uint8Array(32).fill(4)), id(2));
    const sealed = { item_id: id(2), data_enc: b64(s, sealIndexEntryV3(s, other, kemKeyPair(s, mine).pk, id(2))), updated_at: 1 };
    st.entries = [entryFor(id(1), 3, true), sealed];
    vi.resetModules();
    const p = await import("./people");
    await p.refreshIndex(true);
    expect(await p.vouchedPeopleItems(["p1"], new Set([id(1), id(2)]))).toBeNull();
  });
});
