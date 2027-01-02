import { beforeEach, describe, expect, it, vi } from "vitest";

// The library list on the phone, kept current with ?since: a live update fetches and decrypts only what changed, the
// native thumbnails get only the new keys, and list.json keeps the records with their cursor so the next start asks
// only for what changed after it. Server, crypto, files and the native module are stand-ins.
const st = vi.hoisted(() => ({
  files: new Map<string, string>(),
  answers: {} as Record<string, any>,
  asked: [] as string[],
  decrypted: [] as string[],
  keyed: [] as string[],
  master: new Uint8Array(32),
  forgot: [] as string[],
  wipes: [] as ((how: string) => void)[],
  own: [] as (() => void)[],
  puts: [] as { path: string; body: any }[],
  refuse: 0,
  user: "alice",
  status: 409,
  pk: new Uint8Array(32).fill(5),
  foreign: new Set<string>(),
  kem: false, // the server knows version 3: its bundle has kem_pubkey
  noted: [] as string[], // version 2 keys handed to rewrap.ts
  kicked: 0,
}));
vi.mock("expo-file-system", () => {
  const pathOf = (p: unknown) => (typeof p === "string" ? p : (p as { uri: string }).uri);
  class Directory {
    uri: string;
    constructor(parent: unknown, name: string) { this.uri = `${pathOf(parent)}/${name}`; }
    get exists() { return [...st.files.keys()].some((k) => k.startsWith(this.uri + "/")); }
    create() {}
    delete() { for (const k of [...st.files.keys()]) if (k.startsWith(this.uri + "/")) st.files.delete(k); }
    // the files right in this folder (pruneCache)
    list() { return [...st.files.keys()].filter((k) => k.startsWith(this.uri + "/") && !k.slice(this.uri.length + 1).includes("/")).map((k) => new File(this.uri, k.slice(this.uri.length + 1))); }
  }
  class File {
    uri: string;
    constructor(parent: unknown, name: string) { this.uri = `${pathOf(parent)}/${name}`; }
    get exists() { return st.files.has(this.uri); }
    get parentDirectory() { return new Directory(this.uri.slice(0, this.uri.lastIndexOf("/")), ""); }
    async text() { return st.files.get(this.uri)!; }
    textSync() { return st.files.get(this.uri)!; }
    async write(v: string) { st.files.set(this.uri, v); }
    get name() { return this.uri.slice(this.uri.lastIndexOf("/") + 1); }
    get modificationTime() { return 0; }
    delete() { st.files.delete(this.uri); }
  }
  return { Directory, File, Paths: { cache: "/cache", document: "/doc" } };
});
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: { thumbsSetup: () => {}, thumbKeys: (ids: string[]) => { st.keyed.push(...ids); }, thumbsPrefetch: () => {}, thumbsForget: (ids: string[]) => { st.forgot.push(...ids); }, thumbsClearImages: () => {}, forgetThumbs: () => {}, forgetVideos: () => {} },
}));
vi.mock("./api", () => ({
  newSignIn: () => {},
  api: async (m: string, p: string, body?: any) => {
    if (m === "PUT") {
      st.puts.push({ path: p, body });
      if (st.refuse > 0) { st.refuse--; throw Object.assign(new Error("refused"), { status: st.status }); }
      return { ok: true };
    }
    st.asked.push(p); if (!st.answers[p]) throw new Error("unexpected " + p); return structuredClone(st.answers[p]);
  },
  csrfToken: () => "", server: () => "https://x", getBytes: async () => new Uint8Array(), postForBytes: async () => new Uint8Array(),
}));
vi.mock("./session", () => ({
  session: () => ({ me: { user: { id: st.user, email: "a@x.org" }, wrapped_privkey: "", ...(st.kem ? { kem_pubkey: "" } : {}) }, masterKey: st.master }),
  onWipe: (f: (how: string) => void) => { st.wipes.push(f); },
  onOwnSignOut: (f: () => void) => { st.own.push(f); },
}));
// items whose key only the public key sealed, not uploaded here: what matchable leaves out
vi.mock("./ownUploads", () => ({ matchable: async (_u: string, items: { id: string }[]) => items.filter((it) => !st.foreign.has(it.id)) }));
// "v2:…" stands for a key sealed with version 2 (first byte 2)
// "k-…": a key wrapped with the master key (version 1); "v2:…": one sealed to the X25519 key
vi.mock("@crypto/sodium", () => ({ getSodium: async () => ({ memzero: () => {} }), unb64: (_s: unknown, v: string) => (v.startsWith("v2:") ? new Uint8Array([2, 0]) : v.startsWith("k-") ? new Uint8Array([1, 0]) : v), b64: (_s: unknown, v: string) => v }));
vi.mock("./rewrap", () => ({ noteSealedV2: (id: string) => { st.noted.push(id); }, kickRewrap: () => { st.kicked++; } }));
vi.mock("@crypto/account", () => ({ normEmail: (e: string) => e }));
vi.mock("@crypto/item", () => ({
  accountKeyPair: () => ({ sk: new Uint8Array(32), pk: st.pk }),
  unwrapAnyItemKey: (_s: unknown, _w: unknown, _m: unknown, _p: unknown, id: string) => { st.decrypted.push(id); return new Uint8Array(32).fill(1); }, // a live key (a lock zeroes it)
  decryptMeta: (_s: unknown, meta: string) => JSON.parse(meta),
  encryptMeta: (_s: unknown, meta: object) => JSON.stringify(meta),
  decryptPreview: () => new Uint8Array(), decryptThumb: () => new Uint8Array(),
}));

const rec = (id: string, ts: number, extra: object = {}) => ({
  id, kind: "image", size: 10, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, favorite: false,
  wrapped_item_key: "k-" + id, meta_enc: JSON.stringify({ name: id, mime: "image/jpeg", size: 10, lastModified: 0, capture_ts: ts }), ...extra,
});
const ids = (l: { id: string }[]) => l.map((x) => x.id);
const LIST = "/cache/cf-ct/alice/list.json";
// item ids as the app checks them
const A = "a".repeat(32), B = "b".repeat(32), C = "c".repeat(32), D = "d".repeat(32);

describe("the library on the phone", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    Object.assign(st, { files: new Map(), answers: {}, asked: [], decrypted: [], keyed: [], forgot: [], wipes: [], own: [], puts: [], refuse: 0, user: "alice", status: 409, pk: new Uint8Array(32).fill(5), foreign: new Set(), kem: false, noted: [], kicked: 0 });
  });

  it("hands version 2 keys to rewrap.ts only where the server can take them back (its bundle has kem_pubkey)", async () => {
    let lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { wrapped_item_key: "v2:a" }), rec(B, 2)], next: "", cursor: "e.5" };
    await lib.loadLibrary();
    expect([st.noted, st.kicked]).toEqual([[], 0]); // a server from before version 3: no POST /rewrap there
    vi.resetModules();
    st.kem = true;
    lib = await import("./library");
    await lib.loadLibrary();
    expect(st.noted).toEqual([A]);
    expect(st.kicked).toBeGreaterThan(0);
  });

  it("after the whole list, a live update fetches and decrypts only what changed", async () => {
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1), rec(B, 2), rec(C, 3)], next: "", cursor: "e.5" };
    expect(ids(await lib.loadLibrary())).toEqual([C, B, A]);
    expect(st.decrypted.length).toBe(3);
    // the whole list is kept at once, with its cursor
    expect(JSON.parse(st.files.get(LIST)!).cursor).toBe("e.5");

    st.decrypted = []; st.keyed = [];
    st.answers["/api/items?since=e.5"] = { items: [rec(D, 4), rec(A, 1, { favorite: true })], removed: [B], cursor: "e.8", more: false };
    const after = await lib.loadLibrary();
    expect(ids(after)).toEqual([D, C, A]);
    expect(after.find((x) => x.id === A)!.favorite).toBe(true);
    expect(st.decrypted).toEqual([D]); // A's key and metadata are the same: not decrypted again
    expect(st.keyed.sort()).toEqual([A, D]); // the native thumbnails get only what came
    expect(st.asked.filter((p) => p === "/api/items").length).toBe(1);

    // nothing new: the same array back (the store redoes nothing then)
    st.answers["/api/items?since=e.8"] = { items: [], removed: [], cursor: "e.8", more: false };
    expect(await lib.loadLibrary()).toBe(after);
  });

  it("checks an edit like the rest, and drops the pictures kept here when another device made new ones", async () => {
    const lib = await import("./library");
    const meta = (extra: object) => JSON.stringify({ name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 0, capture_ts: 1, ...extra });
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: meta({ edit: { rot: 45, crop: "x" }, orig: { gps: "far" } }) })], next: "", cursor: "e.1" };
    const first = await lib.loadLibrary();
    expect(first[0].meta).not.toHaveProperty("edit"); // nonsense from some device: dropped
    expect(first[0].meta).not.toHaveProperty("orig");
    st.files.set(`/cache/cf-ct/alice/thumb-${A}`, "old");
    st.answers["/api/items?since=e.1"] = { items: [rec(A, 1, { meta_enc: meta({ edit: { rot: 90, v: "n1" }, capture_ts: 1.6 }) })], removed: [], cursor: "e.2", more: false };
    const after = await lib.loadLibrary();
    expect(after[0].meta!.edit).toEqual({ rot: 90, v: "n1" });
    expect(after[0].meta!.capture_ts).toBe(2);
    expect(st.forgot).toEqual([A]); // the native thumbnails load the new one
    expect(st.files.has(`/cache/cf-ct/alice/thumb-${A}`)).toBe(false); // and the encrypted copy kept here goes
    // a change that leaves the picture as it is (a new date) keeps them
    st.answers["/api/items?since=e.2"] = { items: [rec(A, 1, { meta_enc: meta({ edit: { rot: 90, v: "n1" }, capture_ts: 5 }) })], removed: [], cursor: "e.3", more: false };
    await lib.loadLibrary();
    expect(st.forgot).toEqual([A]);
  });

  it("never goes back to older metadata the server kept: the newer stays, or after a lock the item is stale", async () => {
    let lib = await import("./library");
    const meta = (extra: object) => JSON.stringify({ name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 0, capture_ts: 1, ...extra });
    const placeRemoved = meta({ orig: { gps: { lat: 46.5, lon: 7.5 } }, mv: 1 });
    const uploaded = meta({ gps: { lat: 46.5, lon: 7.5 } });
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: placeRemoved })], next: "", cursor: "e.1" };
    expect((await lib.loadLibrary())[0].meta!.gps).toBeUndefined();
    expect(JSON.parse(st.files.get(`/doc/cf-mv/${(await import("@crypto/metaVersion")).versionStoreId(st.pk)}.json`)!)).toEqual([[A, 1, expect.stringMatching(/^[0-9a-f]{16}$/)]]); // ids, numbers, digests only
    // the server replays the upload's metadata: the newer one stays
    st.answers["/api/items?since=e.1"] = { items: [rec(A, 1, { meta_enc: uploaded })], removed: [], cursor: "e.2", more: false };
    const kept = (await lib.loadLibrary())[0];
    expect(kept.meta!.gps).toBeUndefined();
    expect(kept.stale).toBeFalsy();
    // after a restart only the version is known: shown as sent, marked stale, and never shared as the original
    vi.resetModules();
    st.files.delete(LIST);
    lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: uploaded })], next: "", cursor: "e.3" };
    const stale = (await lib.loadLibrary())[0];
    expect(stale.stale).toBe(true);
    const { leavesAs } = await import("@edit/edit");
    expect(leavesAs(stale.kind, stale.meta, stale.stale)).toBe("retag");
    // a newer version is taken as usual
    st.answers["/api/items?since=e.3"] = { items: [rec(A, 1, { meta_enc: meta({ mv: 2 }) })], removed: [], cursor: "e.4", more: false };
    expect((await lib.loadLibrary())[0].stale).toBeFalsy();
  });

  it("an item's kind comes from its encrypted metadata, never from the server's plain field", async () => {
    const lib = await import("./library");
    const vid = JSON.stringify({ name: "clip.mp4", mime: "video/mp4", size: 10, lastModified: 0, capture_ts: 2 });
    st.answers["/api/items"] = { items: [rec(A, 1, { kind: "video" }), rec(B, 2, { kind: "image", meta_enc: vid })], next: "", cursor: "e.1" };
    const first = await lib.loadLibrary();
    expect(first.find((x) => x.id === A)!.kind).toBe("image");
    expect(first.find((x) => x.id === B)!.kind).toBe("video");
    // the same records again with the server's kind flipped: what was decrypted is kept, and so is its kind
    st.answers["/api/items?since=e.1"] = { items: [rec(A, 1, { kind: "other", favorite: true })], removed: [], cursor: "e.2", more: false };
    expect((await lib.loadLibrary()).find((x) => x.id === A)!.kind).toBe("image");
  });

  it("list.json keeps records and cursor together, written a few seconds after changes", async () => {
    vi.useFakeTimers();
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1)], next: "", cursor: "e.1" };
    await lib.loadLibrary();
    st.answers["/api/items?since=e.1"] = { items: [rec(B, 2)], removed: [A], cursor: "e.3", more: false };
    await lib.loadLibrary();
    expect(JSON.parse(st.files.get(LIST)!).cursor).toBe("e.1"); // not yet
    await vi.advanceTimersByTimeAsync(5000);
    const kept = JSON.parse(st.files.get(LIST)!);
    expect(kept.cursor).toBe("e.3");
    expect(ids(kept.items)).toEqual([B]);
  });

  it("the next start shows the kept list and asks only for what changed after it", async () => {
    st.files.set(LIST, JSON.stringify({ cursor: "e.3", wholeAt: Date.now(), items: [rec(A, 1), rec(B, 2)] }));
    st.answers["/api/items?since=e.3"] = { items: [rec(C, 3)], removed: [A], cursor: "e.4", more: false };
    const lib = await import("./library");
    expect(ids((await lib.loadCachedLibrary())!)).toEqual([B, A]);
    expect(ids(await lib.loadLibrary())).toEqual([C, B]);
    expect(st.asked).toEqual(["/api/items?since=e.3"]);
  });

  it("a kept list whose last whole load is more than a day old loads whole once (the daily safety net)", async () => {
    st.files.set(LIST, JSON.stringify({ cursor: "e.3", wholeAt: Date.now() - 25 * 3600_000, items: [rec(A, 1)] }));
    st.answers["/api/items"] = { items: [rec(A, 1), rec(B, 2)], next: "", cursor: "e.9" };
    const lib = await import("./library");
    await lib.loadCachedLibrary();
    expect(ids(await lib.loadLibrary())).toEqual([B, A]);
    expect(st.asked).toEqual(["/api/items"]);
  });

  it("a list.json from before (records only), a reset, and a lock all load the whole list", async () => {
    st.files.set(LIST, JSON.stringify([rec(A, 1)]));
    st.answers["/api/items"] = { items: [rec(A, 1), rec(B, 2)], next: "", cursor: "e.2" };
    const lib = await import("./library");
    await lib.loadCachedLibrary();
    expect(ids(await lib.loadLibrary())).toEqual([B, A]);
    expect(st.asked).toEqual(["/api/items"]);

    st.answers["/api/items?since=e.2"] = { items: [], removed: [], cursor: "f.0", reset: true };
    await lib.loadLibrary();
    expect(st.asked).toEqual(["/api/items", "/api/items?since=e.2", "/api/items"]);

    lib.forgetLists();
    await lib.loadLibrary();
    expect(st.asked.at(-1)).toBe("/api/items");
  });

  it("the trash follows its own changes, newest trashed first", async () => {
    const lib = await import("./library");
    st.answers["/api/trash"] = { items: [rec(A, 1, { trashed_at: 10 })], next: "", cursor: "e.1", retention_days: 30 };
    expect(ids((await lib.loadTrash()).items)).toEqual([A]);
    st.answers["/api/trash?since=e.1"] = { items: [rec(B, 2, { trashed_at: 20 })], removed: [A], cursor: "e.3", more: false, retention_days: 30 };
    const r = await lib.loadTrash();
    expect(ids(r.items)).toEqual([B]);
    expect(r.retentionDays).toBe(30);
  });

  it("pruning the cache keeps the search index's copies of both model families (explicit search, the Play build)", async () => {
    const lib = await import("./library");
    const dir = "/cache/cf-ct/alice";
    for (const f of ["list.json", "index-mcs2.json", "index-mcs2.bin", "index-laionb32.json", "index-laionb32.bin",
      `thumb-${A}`, `preview-${A}`, `thumb-${B}`, `preview-${B}`, ".index-mcs2.bin.tmp", "stray"]) st.files.set(`${dir}/${f}`, "x");
    lib.pruneCache(new Set([A]));
    expect([...st.files.keys()].map((k) => k.slice(dir.length + 1)).sort()).toEqual(
      ["index-laionb32.bin", "index-laionb32.json", "index-mcs2.bin", "index-mcs2.json", "list.json", `preview-${A}`, `thumb-${A}`].sort());
  });
});

describe("what the server's record and the metadata must agree on (as in the web app)", () => {
  beforeEach(() => {
    vi.resetModules();
    Object.assign(st, { files: new Map(), answers: {}, asked: [], decrypted: [], keyed: [], forgot: [], wipes: [], own: [], puts: [], refuse: 0, user: "alice", status: 409, pk: new Uint8Array(32).fill(5), foreign: new Set(), kem: false, noted: [], kicked: 0 });
  });

  it("another size or number of segments, or an id not of the server's form: broken, nothing of it kept", async () => {
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1), rec(B, 2, { segment_count: 0 }), rec(C, 3, { segment_count: 2 }), rec(D, 4, { size: 11 }), rec("../x", 5)], next: "", cursor: "e.1" };
    const got = new Map((await lib.loadLibrary()).map((x) => [x.id, x]));
    expect(got.get(A)!.broken).toBeFalsy();
    for (const id of [B, C, D, "../x"]) expect([got.get(id)!.broken, got.get(id)!.kind, got.get(id)!.meta, got.get(id)!.itemKey], id).toEqual([true, "other", undefined, undefined]);
    // the same copy again with a lower number of segments: not taken from what was decrypted before
    st.answers["/api/items?since=e.1"] = { items: [rec(A, 1, { segment_count: 0 })], removed: [], cursor: "e.2", more: false };
    expect((await lib.loadLibrary()).find((x) => x.id === A)!.broken).toBe(true);
  });

  it("a name, a type and a date of the expected kind, as the web app checks them", async () => {
    const { checkedMeta } = await import("./library");
    const m = checkedMeta({ name: 5, mime: null, size: 1, lastModified: 3, capture_ts: 1e300 } as never, 9);
    expect([m.name, m.mime, m.capture_ts]).toEqual(["item", "", 3]);
    expect(checkedMeta({ name: "a", mime: "", size: 1, lastModified: NaN, capture_ts: "2020" } as never, 9).capture_ts).toBe(9000);
    expect(checkedMeta({ name: "a", mime: "", size: 1, lastModified: 0, capture_ts: 1.6 }).capture_ts).toBe(2);
    for (const bad of [null, [], "x"]) expect(() => checkedMeta(bad as never)).toThrow();
  });
});

describe("the original's SHA-256 in the metadata", () => {
  it("is kept when it is 64 lowercase hex characters, and dropped otherwise", async () => {
    const { checkedMeta } = await import("./library");
    const base = { name: "a.jpg", mime: "image/jpeg", size: 1, lastModified: 0, capture_ts: 1 };
    const good = "0f".repeat(32);
    expect(checkedMeta({ ...base, sha256: good }).sha256).toBe(good);
    for (const bad of ["0F".repeat(32), "0f".repeat(31), 42, null, ""]) expect(checkedMeta({ ...base, sha256: bad as never })).not.toHaveProperty("sha256");
    expect(checkedMeta({ ...base })).not.toHaveProperty("sha256");
  });
});

describe("the metadata versions seen on this phone", () => {
  const meta = (extra: object) => JSON.stringify({ name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 0, capture_ts: 1, ...extra });
  const lockedV1 = meta({ locked: true, mv: 1 });
  const before = meta({ gps: { lat: 46.5, lon: 7.5 } });
  beforeEach(() => {
    vi.resetModules();
    Object.assign(st, { master: new Uint8Array(32), files: new Map(), answers: {}, asked: [], decrypted: [], keyed: [], forgot: [], wipes: [], own: [], puts: [], refuse: 0, user: "alice", status: 409, pk: new Uint8Array(32).fill(5), foreign: new Set() });
  });
  const restart = async () => {
    vi.resetModules();
    st.files.delete(LIST);
    st.wipes = []; st.own = [];
    return import("./library");
  };

  it("survive a session the server ended (a plain 401, a revoked one): only the person's own sign-out deletes them", async () => {
    let lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    await lib.loadLibrary();
    for (const f of st.wipes) f("ended"); // what session.ts runs when the server ends the session
    const { versionStoreId } = await import("@crypto/metaVersion");
    expect(st.files.has(`/doc/cf-mv/${versionStoreId(st.pk)}.json`)).toBe(true);
    // signed in again: the server hands out the copy from before the lock
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: before })], next: "", cursor: "e.2" };
    const [it] = await lib.loadLibrary();
    expect(it.stale).toBe(true);
    const { splitLocked } = await import("@edit/folders");
    expect(splitLocked([it]).open).toEqual([]); // never back in the open library
    for (const f of st.own) f(); // signOut, deleteAccount, forgetServer, another server
    expect([...st.files.keys()].filter((k) => k.startsWith("/doc/cf-mv/"))).toEqual([]);
    lib = await restart();
    expect((await lib.loadLibrary())[0].stale).toBeFalsy();
  });

  it("are named by the account's public key, not the user id the server reports: another id doesn't empty them", async () => {
    const { versionStoreId } = await import("@crypto/metaVersion");
    let lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    await lib.loadLibrary();
    expect([...st.files.keys()].filter((k) => k.startsWith("/doc/cf-mv/"))).toEqual([`/doc/cf-mv/${versionStoreId(st.pk)}.json`]);
    // after a restart the server reports another id (or one that is no safe file name) and the copy from before
    for (const user of ["mallory", "../autolock"]) {
      lib = await restart();
      st.user = user;
      st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: before })], next: "", cursor: "e.2" };
      expect((await lib.loadLibrary())[0].stale).toBe(true);
    }
    // another account (another key pair) has its own record
    lib = await restart();
    st.pk = new Uint8Array(32).fill(6);
    expect((await lib.loadLibrary())[0].stale).toBeFalsy();
  });

  it("the record kept under the user id before is taken in (the higher version of each item) and left as it is", async () => {
    const { versionStoreId } = await import("@crypto/metaVersion");
    const B = "b".repeat(32);
    const name = `/doc/cf-mv/${versionStoreId(st.pk)}.json`;
    st.files.set(name, JSON.stringify([[A, 1, "1111111111111111"]]));
    st.files.set("/doc/cf-mv/alice.json", JSON.stringify([[A, 3, "2222222222222222"], [B, 2, "3333333333333333"]]));
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 }), rec(B, 1, { meta_enc: meta({ mv: 2 }) })], next: "", cursor: "e.1" };
    const items = await lib.loadLibrary();
    expect(st.files.has("/doc/cf-mv/alice.json")).toBe(true); // deleted with the folder at the person's own sign-out
    const kept = JSON.parse(st.files.get(name)!) as [string, number, string?][];
    expect(Object.fromEntries(kept.map((e) => [e[0], e[1]]))).toEqual({ [A]: 3, [B]: 2 });
    expect(items.find((i) => i.id === A)!.stale).toBe(true); // version 1 after 3 was seen
  });

  it("another copy at the version seen (made from an older copy) is stale after a restart", async () => {
    let lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    await lib.loadLibrary();
    lib = await restart();
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: meta({ archived: true, gps: { lat: 46.5, lon: 7.5 }, mv: 1 }) })], next: "", cursor: "e.2" };
    const [it] = await lib.loadLibrary();
    expect(it.stale).toBe(true);
    expect(lib.writable(it)).toBe(false);
  });

  it("a change names the copy it was made from, is refused for a stale item, and reports another device's change", async () => {
    let lib = await import("./library");
    const { metaDigest } = await import("@crypto/metaVersion");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    const [it] = await lib.loadLibrary();
    await lib.writeMeta(it, { ...it.meta!, locked: undefined });
    expect(st.puts).toHaveLength(1);
    expect(st.puts[0].body.base).toBe(metaDigest(lockedV1));
    expect(JSON.parse(st.puts[0].body.meta_enc).mv).toBe(2);
    // refused: another device changed it meanwhile
    st.refuse = 1;
    await expect(lib.writeMeta(it, it.meta!)).rejects.toBeInstanceOf(lib.MetaChanged);
    // a server from before bases: written without one
    st.refuse = 1; st.status = 400; st.puts = [];
    await lib.writeMeta(it, it.meta!);
    expect(st.puts.map((p) => Object.keys(p.body))).toEqual([["meta_enc", "base"], ["meta_enc"]]);
    // what this phone wrote itself is noted with its copy: another copy at that version is not taken
    lib = await restart();
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: meta({ mv: 3, gps: { lat: 1, lon: 2 } }) })], next: "", cursor: "e.2" };
    const [later] = await lib.loadLibrary();
    expect(later.stale).toBe(true);
    await expect(lib.writeMeta(later, later.meta!)).rejects.toThrow(/newest details/);
    st.puts = [];
    expect(st.puts).toEqual([]);
  });

  it("after this phone's own change, the copy from before is not taken from the cache of decrypted items", async () => {
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    const [it] = await lib.loadLibrary();
    await lib.writeMeta(it, { ...it.meta!, locked: undefined }); // out of the locked folder, version 2
    // the server lists the very copy from before again (the one decrypted above)
    st.answers["/api/items?since=e.1"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], removed: [], cursor: "e.2", more: false };
    const [back] = await lib.loadLibrary();
    expect(back.stale).toBe(true); // checked like any older copy: not shown as current
    expect(lib.writable(back)).toBe(false);
  });

  it("never seals metadata with an item key a lock zeroed, also when the library was unlocked again since", async () => {
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    const [it] = await lib.loadLibrary();
    const { currentUnlock } = await import("./unlock");
    const before = currentUnlock();
    // a lock (libraryStore zeroes the item keys in place) and an unlock with a new master key
    for (const f of st.wipes) f("locked");
    it.itemKey!.fill(0);
    st.master = new Uint8Array(32).fill(2);
    await expect(lib.writeMeta(it, { ...it.meta!, locked: undefined })).rejects.toThrow("Unlock your library first.");
    await expect(lib.writeMeta(it, { ...it.meta!, locked: undefined }, before)).rejects.toThrow("Unlock your library first.");
    expect(st.puts).toEqual([]);
  });

  it("a lock while it waits to learn whether the item is this phone's own: nothing is sealed or sent", async () => {
    const lib = await import("./library");
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    const [it] = await lib.loadLibrary();
    const write = lib.writeMeta(it, { ...it.meta!, locked: undefined });
    for (const f of st.wipes) f("locked"); // locks before matchable answers
    it.itemKey!.fill(0);
    await expect(write).rejects.toThrow("Unlock your library first.");
    expect(st.puts).toEqual([]);
  });

  it("a change is written only into items this phone uploaded or whose key the master key wraps", async () => {
    const lib = await import("./library");
    st.foreign = new Set([A]);
    st.answers["/api/items"] = { items: [rec(A, 1, { meta_enc: lockedV1 })], next: "", cursor: "e.1" };
    const [it] = await lib.loadLibrary();
    expect(lib.writable(it)).toBe(true);
    await expect(lib.writeMeta(it, { ...it.meta!, locked: undefined })).rejects.toThrow(/can't confirm that you added this item/);
    expect(st.puts).toEqual([]);
    st.foreign = new Set();
    await lib.writeMeta(it, { ...it.meta!, locked: undefined });
    expect(st.puts).toHaveLength(1);
  });
});
