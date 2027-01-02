import { beforeEach, describe, expect, it, vi } from "vitest";

// The partner share limited to people takes its photos from vouched faces only (docs/SEARCH.md "Vouched faces"):
// an index entry sealed to the public key could be the server's own, made with a chosen person's face vector.
const st = vi.hoisted(() => ({
  clusters: [] as unknown[][],
  groups: [] as { person: string | null; faces: string[]; items: string[]; cover: null }[],
  vouched: null as string[] | null,
  library: [] as { id: string }[],
  settings: { enabled: true, faces: true } as Record<string, unknown>,
  session: { me: { user: { id: "alice" } }, masterKey: new Uint8Array(32).fill(1) },
}));
vi.mock("../../modules/cf-native/src/CfNativeModule", () => ({ default: { indexCluster: async (...a: unknown[]) => { st.clusters.push(a); return st.groups; } } }));
vi.mock("@crypto/search", () => ({ decryptPeople: () => ({ v: 1, people: [{ id: "p1", name: "Anna", anchors: ["a:0"], rejects: [] }] }), encryptPeople: () => new Uint8Array(41) }));
vi.mock("../api", () => ({ ApiError: class extends Error {}, api: async () => ({ data_enc: "AAAA", version: 1 }) }));
vi.mock("../session", () => ({ onWipe: () => {}, session: () => st.session }));
vi.mock("../libraryStore", () => ({ libraryItems: () => st.library }));
vi.mock("../library", () => ({ thumbBytes: async () => null }));
vi.mock("./engine", () => ({ indexVersion: () => 0, searchReady: () => true, searchProgress: () => ({ phase: "ready" }), vouchedFaced: () => st.vouched }));
vi.mock("./settings", () => ({ loadSettings: async () => st.settings }));

const { photosOfPeople } = await import("./people");

describe("photosOfPeople", () => {
  beforeEach(() => { Object.assign(st, { clusters: [], groups: [], vouched: null, library: [{ id: "a" }, { id: "b" }, { id: "c" }], settings: { enabled: true, faces: true } }); });

  it("can't tell while a library photo has faces only in an entry that isn't vouched: nothing grouped", async () => {
    st.vouched = null;
    expect(await photosOfPeople(["p1"])).toBeNull();
    expect(st.clusters).toEqual([]);
  });

  it("groups only the vouched items' faces, and takes only the chosen people's photos in the library", async () => {
    st.vouched = ["a", "c"];
    st.groups = [{ person: "p1", faces: ["a:0", "x:0"], items: ["a", "x"], cover: null }, { person: null, faces: ["c:0"], items: ["c"], cover: null }];
    expect([...(await photosOfPeople(["p1"]))!]).toEqual(["a"]);
    expect(st.clusters).toHaveLength(1);
    expect(st.clusters[0][4]).toEqual(["a", "c"]);
  });

  it("nothing vouched with faces: no photo, without grouping", async () => {
    st.vouched = [];
    expect([...(await photosOfPeople(["p1"]))!]).toEqual([]);
    expect(st.clusters).toEqual([]);
  });

  it("faces off: can't tell", async () => {
    st.vouched = ["a"]; st.settings = { enabled: true, faces: false };
    expect(await photosOfPeople(["p1"])).toBeNull();
  });
});
