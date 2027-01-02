import { beforeEach, describe, expect, it, vi } from "vitest";

// After an unlock, search works from the encrypted copy on the phone before anything comes from the server, and then
// only entries that changed are opened again. The copy is bound to the account and model, and a lock drops it.
const st = vi.hoisted(() => ({
  copy: null as string | null, // what indexLoad gives back (the copy's list), null: none
  loads: [] as { path: string; key: Uint8Array; ad: string }[],
  saves: [] as { path: string; extra: string }[],
  calls: [] as string[], // network, in order, with the native loads
  opened: 0, // entries opened (decrypted)
  vision: { clip: null as string | null, dir: null as string | null, text: false, image: false, faces: false},
  visionOpens: [] as boolean[],
  wipe: (() => {}) as (how?: "locked" | "ended") => void,
  have: true, // the models are on the phone
  download: null as Promise<void> | null, // a model download, until it resolves
  downloads: 0, // downloadModels calls
  unagreed: [] as string[], // files the person hasn't agreed to download (models.ts)
  holds: [] as string[], // the foreground service: "hold search", "let go search"
  master: new Uint8Array(32).fill(7) as Uint8Array | null,
  gate: null as Promise<void> | null, // holds indexLoad until released
  entries: [] as { item_id: string; data_enc: string; updated_at: number }[],
  entry: { v: 1, m: "laionb32/1", clip: "AAAA" } as Record<string, unknown>, // what opening an entry gives
}));
vi.mock("expo-file-system", () => {
  const uri = (p: unknown) => (typeof p === "string" ? p : (p as { uri: string }).uri);
  class Directory { uri: string; constructor(...p: unknown[]) { this.uri = p.map(uri).join("/"); } get exists() { return false; } create() {} delete() {} }
  class File {
    uri: string;
    constructor(...p: unknown[]) { this.uri = p.map(uri).join("/"); }
    get exists() { return false; }
    get parentDirectory() { return new Directory("/"); }
    async text() { return "{}"; }
    async write() {}
    delete() {}
  }
  return { Directory, File, Paths: { cache: "file:///cache", document: "file:///doc" } };
});
vi.mock("../../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    indexLoad: async (path: string, key: Uint8Array, ad: Uint8Array) => {
      st.calls.push("load copy");
      st.loads.push({ path, key: new Uint8Array(key), ad: new TextDecoder().decode(ad) });
      if (st.gate) await st.gate;
      return st.copy;
    },
    indexSave: async (path: string, _key: Uint8Array, _ad: Uint8Array, extra: string) => { st.saves.push({ path, extra }); },
    indexClear: () => { st.calls.push("clear"); },
    indexPut: async () => {},
    indexRemove: () => {},
    indexSearch: async () => [{ id: "a", score: 0.3 }],
    indexConcepts: async () => {},
    visionText: async () => new Uint8Array(4),
    visionState: () => st.vision,
    visionOpen: async (dir: string, faces: boolean, clip: string, all: boolean) => { st.visionOpens.push(all); Object.assign(st.vision, { dir, clip, text: true, image: all || st.vision.image, faces }); },
    visionClose: () => {},
    backupState: () => ({ unmetered: true }),
    backupNotify: () => {},
  },
}));
vi.mock("@crypto/item", () => ({ accountKeyPair: () => ({ pk: new Uint8Array(32), sk: new Uint8Array(32) }) }));
vi.mock("@crypto/search", () => ({
  indexAuthKey: () => new Uint8Array(32),
  indexEntryVouched: (_s: unknown, e: { a?: string }) => e.a === "ok",
  vouchIndexEntry: (_s: unknown, e: object) => ({ ...e, a: "ok" }),
  openIndexEntry: () => { st.opened++; return { ...st.entry }; },
  entryText: (e: { t?: string }) => (e.t ?? "").trim(),
  OCR_TAG: "ppocr3det+ppocr5latin/1",
  textSlot: (x: string) => x.padEnd(1022, " "),
  decryptPeople: () => ({}),
}));
vi.mock("../api", () => ({
  api: async (_m: string, path: string) => {
    st.calls.push(path.split("?")[0]);
    if (path.startsWith("/api/index")) return { entries: st.entries, next: "", now: 1 };
    return {};
  },
  ApiError: class extends Error {},
  server: () => "https://a.test",
}));
vi.mock("../ownUploads", () => ({ matchable: async () => [] }));
vi.mock("../session", () => ({
  onWipe: (f: (how?: "locked" | "ended") => void) => { st.wipe = (how = "locked") => f(how); },
  refreshMe: async () => null,
  session: () => ({ me: { user: { id: "alice", email: "alice@x.test" }, wrapped_privkey: "", pubkey: "", session_id: "s", indexer: "" }, masterKey: st.master }),
}));
vi.mock("../library", () => ({ imageBytes: async () => new Uint8Array(0) }));
vi.mock("../prints", () => ({ fingerprint: async () => "" }));
vi.mock("../keepAlive", () => ({
  keepRunning: (h: string) => { st.holds.push(`hold ${h}`); return true; },
  letGo: (h: string) => { st.holds.push(`let go ${h}`); },
  onlyHolder: () => true,
}));
vi.mock("./settings", () => ({
  loadSettings: async () => ({ enabled: true, faces: false, background: false, wifiOnly: false, chargingOnly: false, asked: true, indexes: true }),
  saveSettings: async () => {}, settingsDir: () => ({}),
}));
vi.mock("./models", () => ({
  haveModels: async () => st.have, modelPath: () => "/doc/models", family: () => "laionb32", modelTag: (_c: string, f: boolean) => (f ? "laionb32+faces/1" : "laionb32/1"),
  dropOtherModels: () => [], downloadModels: async () => { st.downloads++; await st.download; st.have = true; }, downloadSize: () => 207e6,
  unagreed: () => st.unagreed, NeedsConsent: class extends Error {}, tokenizerFile: () => ({ text: async () => "{}" }),
  CLIP: "clip-b32", LEGACY_FAMILY: "mcs2", legacyFaces: () => false, toCompute: () => [],
}));
vi.mock("./tokenizer", () => ({ Tokenizer: class { encode() { return [1]; } } }));

const engine = await import("./engine");
const lookup = await import("./lookup");
const lib = (ids: string[]) => ids.map((id) => ({ id, kind: "image", size: 1, segment_count: 1, created_at: 0, has_thumb: true, has_preview: true })) as never[];

describe("search after unlocking", () => {
  beforeEach(() => {
    st.wipe(); // as a lock does
    Object.assign(st, { copy: null, loads: [], saves: [], calls: [], opened: 0, visionOpens: [], master: new Uint8Array(32).fill(7), gate: null, entries: [], have: true, download: null, holds: [], downloads: 0, unagreed: [], entry: { v: 1, m: "laionb32/1", clip: "AAAA" } });
    st.vision = { clip: null, dir: null, text: false, image: false, faces: false };
  });

  it("searches from the copy on the phone before anything comes from the server, with the text model only", async () => {
    st.copy = JSON.stringify({ v: 1, items: { a: ["laionb32/1", "x"], b: ["laionb32/1", "y"] } });
    await engine.warmSearch();
    expect(st.calls).toEqual(["load copy"]); // nothing over the network yet
    expect(engine.searchReady()).toBe(true);
    expect(engine.searchProgress().phase).toBe("ready");
    expect(st.visionOpens).toEqual([false]); // not the image or face models
    expect(await lookup.textSearch("dog")).toEqual([{ id: "a", score: 0.3 }]);
    // bound to this account and model, under a key derived from the master key (not the master key itself)
    expect(st.loads[0].path).toBe("/cache/cf-ct/alice/index-laionb32.bin");
    expect(st.loads[0].ad).toBe("cipherfilm search index copy v1|alice|laionb32");
    expect(st.loads[0].key).toHaveLength(32);
    expect([...st.loads[0].key]).not.toEqual([...st.master!]);
  });

  it("then opens only the entries that changed since, and keeps the copy up to date", async () => {
    const enc = (s: string) => `AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA${s}`;
    st.copy = JSON.stringify({ v: 3, items: { a: ["laionb32/1", enc("aaaaaaaaaaaaaaaaaaaaaaaa").slice(-24)], b: ["laionb32/1", enc("bbbbbbbbbbbbbbbbbbbbbbbb").slice(-24)] } });
    st.entries = [
      { item_id: "a", data_enc: enc("aaaaaaaaaaaaaaaaaaaaaaaa"), updated_at: 1 }, // unchanged
      { item_id: "b", data_enc: enc("BBBBBBBBBBBBBBBBBBBBBBBB"), updated_at: 2 }, // made again on another device
      { item_id: "c", data_enc: enc("cccccccccccccccccccccccc"), updated_at: 3 }, // new
    ];
    await engine.startSearch(lib(["a", "b", "c"]));
    expect(st.opened).toBe(2);
    const saved = JSON.parse(st.saves.at(-1)!.extra);
    expect(Object.keys(saved.items).sort()).toEqual(["a", "b", "c"]);
    expect(saved.items.b[1]).toBe("BBBBBBBBBBBBBBBBBBBBBBBB");
    // a second start opens nothing again
    st.opened = 0;
    await engine.startSearch(lib(["a", "b", "c"]));
    expect(st.opened).toBe(0);
  });

  it("keeps the text in photos in the copy, and a copy from before it (v 1) opens every entry once for their text", async () => {
    const enc = (s: string) => `AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA${s}`;
    st.copy = JSON.stringify({ v: 1, items: { a: ["laionb32/1", enc("aaaaaaaaaaaaaaaaaaaaaaaa").slice(-24)] } }); // an older app's
    st.entries = [{ item_id: "a", data_enc: enc("aaaaaaaaaaaaaaaaaaaaaaaa"), updated_at: 1 }];
    st.entry = { v: 1, m: "laionb32/1", clip: "AAAA", o: "ppocr3det+ppocr5latin/1", t: "BAKERY OPEN Zürich".padEnd(1022, " ") }; // read on another device
    await engine.warmSearch();
    expect(engine.searchReady()).toBe(true); // search works from the old copy meanwhile
    await engine.startSearch(lib(["a"]));
    expect(st.opened).toBe(1); // unchanged on the server, but opened again for its text
    expect(engine.photoText("a")).toBe("BAKERY OPEN Zürich");
    expect(engine.textHits(["a", "b"], "zurich bake")).toEqual([{ id: "a", snippet: "BAKERY OPEN Zürich" }]);
    const saved = JSON.parse(st.saves.at(-1)!.extra);
    expect(saved.v).toBe(3);
    expect(saved.items.a).toEqual(["laionb32/1", "aaaaaaaaaaaaaaaaaaaaaaaa", "ppocr3det+ppocr5latin/1", "BAKERY OPEN Zürich", ""]);
    // after a lock, the new copy brings the text back without opening anything
    st.wipe(); st.master = new Uint8Array(32).fill(7); st.opened = 0;
    expect(engine.photoText("a")).toBe("");
    st.copy = st.saves.at(-1)!.extra;
    await engine.startSearch(lib(["a"]));
    expect(st.opened).toBe(0);
    expect(engine.photoText("a")).toBe("BAKERY OPEN Zürich");
  });

  it("keeps which entries are vouched and have faces, and a copy from before that (v 2) opens every entry once", async () => {
    const enc = (s: string) => `AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA${s}`;
    st.copy = JSON.stringify({ v: 2, items: { a: ["laionb32/1", enc("aaaaaaaaaaaaaaaaaaaaaaaa").slice(-24)] } });
    st.entries = [{ item_id: "a", data_enc: enc("aaaaaaaaaaaaaaaaaaaaaaaa"), updated_at: 1 }];
    st.entry = { v: 1, m: "laionb32/1", clip: "AAAA", a: "ok" };
    await engine.startSearch(lib(["a"]));
    expect(st.opened).toBe(1);
    const saved = JSON.parse(st.saves.at(-1)!.extra);
    expect(saved.items.a).toEqual(["laionb32/1", "aaaaaaaaaaaaaaaaaaaaaaaa", "", "", "v"]);
    // after a lock, the copy says so without opening anything
    st.wipe(); st.master = new Uint8Array(32).fill(7); st.opened = 0;
    st.copy = st.saves.at(-1)!.extra;
    await engine.startSearch(lib(["a"]));
    expect(st.opened).toBe(0);
    expect(engine.vouchedFaced(["a"])).toEqual([]); // vouched, no faces (faces are off here)
  });

  it("a copy still loading when the library locks is dropped", async () => {
    st.copy = JSON.stringify({ v: 1, items: { a: ["laionb32/1", "x"] } });
    let release = () => {};
    st.gate = new Promise((r) => { release = r; });
    const warm = engine.warmSearch();
    await new Promise((r) => setTimeout(r, 0));
    st.master = null; st.wipe(); // locked
    release();
    await warm;
    expect(engine.searchReady()).toBe(false);
    expect(st.calls.at(-1)).toBe("clear");
  });

  it("without a copy (first start, or another account's) everything is opened, as before", async () => {
    st.entries = [{ item_id: "a", data_enc: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", updated_at: 1 }];
    await engine.warmSearch();
    expect(engine.searchReady()).toBe(false);
    await engine.startSearch(lib(["a"]));
    expect(st.opened).toBe(1);
    expect(engine.searchReady()).toBe(true);
    expect(st.saves).toHaveLength(1);
  });

  it("without the yes nothing is downloaded: search waits for it, and goes on after it", async () => {
    st.have = false;
    st.unagreed = ["clip-b32-vision.onnx"];
    await engine.startSearch(lib(["a"]));
    expect(st.downloads).toBe(0);
    expect(st.holds).toEqual([]);
    expect(engine.searchProgress()).toMatchObject({ phase: "consent", total: 207e6 });
    st.unagreed = [];
    await engine.startSearch(lib(["a"]));
    expect(st.downloads).toBe(1);
    expect(engine.searchProgress().phase).not.toBe("consent");
  });

  it("a lock doesn't end a model download: the service is held until it is done", async () => {
    st.have = false;
    let done = () => {};
    st.download = new Promise((r) => { done = r; });
    const started = engine.startSearch(lib(["a"]));
    await new Promise((r) => setTimeout(r, 0));
    expect(st.holds).toEqual(["hold search"]);
    st.master = null; st.wipe("locked");
    expect(st.holds).toEqual(["hold search"]); // still downloading
    done();
    await started;
    expect(st.holds).toEqual(["hold search", "let go search"]);
    expect(st.have).toBe(true);
  });

  it("signing out lets the service go at once", async () => {
    st.have = false;
    let done = () => {};
    st.download = new Promise((r) => { done = r; });
    const started = engine.startSearch(lib(["a"]));
    await new Promise((r) => setTimeout(r, 0));
    st.master = null; st.wipe("ended");
    expect(st.holds).toEqual(["hold search", "let go search"]);
    done();
    await started;
    expect(st.holds).toEqual(["hold search", "let go search"]);
  });
});
