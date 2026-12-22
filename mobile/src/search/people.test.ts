import { beforeEach, describe, expect, it, vi } from "vitest";

// Explicit search on or off changes only what search shows (docs/SEARCH.md "Explicit content"): nothing on the server
// is deleted either way.
const st = vi.hoisted(() => ({
  doc: {} as Record<string, unknown>, calls: [] as string[], keys: [] as number[][],
  // what the server does while it holds a request (a lock, say), and what it answers then
  onGet: null as (() => void) | null, getStatus: 0, onPut: null as (() => void) | null, putStatus: 0,
  wipes: [] as (() => void)[],
}));
vi.mock("../../modules/cf-native/src/CfNativeModule", () => ({ default: {} }));
vi.mock("@crypto/search", () => ({ decryptPeople: () => st.doc, encryptPeople: (_s: unknown, d: Record<string, unknown>, key: Uint8Array) => { st.keys.push([...key]); st.doc = d; return new Uint8Array(41); } }));
vi.mock("../api", () => {
  class ApiError extends Error { constructor(public status: number) { super(String(status)); } }
  return {
    ApiError,
    api: async (method: string, path: string) => {
      st.calls.push(`${method} ${path}`);
      if (method === "GET") {
        const f = st.onGet; st.onGet = null; f?.();
        if (st.getStatus) { const c = st.getStatus; st.getStatus = 0; throw new ApiError(c); }
        return { data_enc: "AAAA", version: 1 };
      }
      const f = st.onPut; st.onPut = null; f?.();
      if (st.putStatus) { const c = st.putStatus; st.putStatus = 0; throw new ApiError(c); }
      return { version: 2 };
    },
  };
});
const key = vi.hoisted(() => ({ master: new Uint8Array(32).fill(1) }));
vi.mock("../session", () => ({ onWipe: (f: () => void) => { st.wipes.push(f); }, session: () => ({ me: { user: { id: "alice", nsfw: true } }, masterKey: key.master }) }));
vi.mock("../libraryStore", () => ({ libraryItems: () => [] }));
vi.mock("../library", () => ({ thumbBytes: async () => null }));
vi.mock("./engine", () => ({ indexVersion: () => 0, searchReady: () => false }));
vi.mock("./settings", () => ({ loadSettings: async () => ({}) }));

const { setExplicit, sameFaces } = await import("./people");
const deletes = () => st.calls.filter((c) => c.startsWith("DELETE"));

describe("explicit search on and off", () => {
  beforeEach(() => { st.doc = { v: 1, people: [] }; st.calls = []; });

  it("on: nothing is deleted on the server", async () => {
    await setExplicit(true);
    expect(st.doc.explicit).toBe(true);
    expect(deletes()).toEqual([]);
  });

  it("off: nothing is deleted either (one model and one index for everyone; only what search shows changes)", async () => {
    st.doc = { v: 1, people: [], explicit: true };
    await setExplicit(false);
    expect(st.doc.explicit).toBeUndefined();
    expect(deletes()).toEqual([]);
  });

  it("unchanged: nothing is deleted", async () => {
    st.doc = { v: 1, people: [], explicit: true };
    await setExplicit(true);
    expect(deletes()).toEqual([]);
  });
});

describe("a change while the library locks", () => {
  /** What a lock does: every wipe handler, and the master key zeroed in place. */
  const lock = () => { st.wipes.forEach((f) => f()); key.master.fill(0); };
  beforeEach(() => {
    st.wipes.forEach((f) => f()); // read again from the server
    Object.assign(st, { doc: { v: 1, people: [] }, calls: [], keys: [], onGet: null, getStatus: 0, onPut: null, putStatus: 0 });
    key.master = new Uint8Array(32).fill(1);
  });

  it("locked while the document is read (and none there yet): nothing is sealed with the zeroed key, nothing sent", async () => {
    st.onGet = lock; st.getStatus = 404;
    await expect(setExplicit(true)).rejects.toThrow("Unlock your library first.");
    expect(st.keys).toEqual([]);
    expect(st.calls.filter((c) => c.startsWith("PUT"))).toEqual([]);
  });

  it("locked and unlocked again while the save is held, then a conflict: never sealed again with the old key", async () => {
    st.onPut = () => { lock(); key.master = new Uint8Array(32).fill(2); };
    st.putStatus = 409;
    await expect(setExplicit(true)).rejects.toThrow("Unlock your library first.");
    expect(st.calls.filter((c) => c.startsWith("PUT"))).toHaveLength(1);
    expect(st.keys.some((k) => k.every((b) => b === 0))).toBe(false);
  });
});

describe("following a person across a regrouping", () => {
  it("picks the group that shares the most faces, and nothing when none is shared", () => {
    const gs = [{ key: "a", faces: ["x1", "y1"] }, { key: "b", faces: ["x2", "x3", "x4"] }, { key: "c", faces: ["z1"] }];
    expect(sameFaces(gs, new Set(["x2", "x3", "y1"]))?.key).toBe("b");
    expect(sameFaces(gs, new Set(["q"]))).toBeUndefined();
  });
});
