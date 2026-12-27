import { describe, expect, it, vi } from "vitest";

// "Include places" is remembered on this phone (off by default). Signing out deletes it, so the next account on the
// phone starts with places off and doesn't inherit the last person's choice. Files and session are stand-ins.
const t = vi.hoisted(() => ({ file: null as string | null, signOut: [] as (() => void)[] }));
vi.mock("expo-file-system", () => {
  class File {
    constructor(..._: unknown[]) {}
    get exists() { return t.file !== null; }
    textSync() { return t.file ?? ""; }
    write(s: string) { t.file = s; return Promise.resolve(); }
    delete() { t.file = null; }
  }
  return { File, Paths: { document: "doc" } };
});
vi.mock("./session", () => ({ onSignOut: (f: () => void) => { t.signOut.push(f); }, onWipe: () => {}, onOwnSignOut: () => {}, session: () => ({}) }));
vi.mock("./api", () => ({ api: async () => { throw new Error("no server here"); }, ApiError: class extends Error {} }));
vi.mock("./unlock", () => ({ currentUnlock: () => null }));
vi.mock("./sharesStore", () => ({ refreshShares: async () => {} }));
vi.mock("./i18n", () => ({ t: (s: string) => s }));

async function load(stored: string | null) {
  vi.resetModules();
  Object.assign(t, { file: stored, signOut: [] });
  return import("./shareAdd");
}

describe("Include places, remembered on this phone", () => {
  it("is off by default", async () => {
    const m = await load(null);
    expect(m.includePlacesPref()).toBe(false);
  });

  it("keeps what the person chose", async () => {
    const m = await load(null);
    m.setIncludePlacesPref(true);
    expect(m.includePlacesPref()).toBe(true);
    expect(JSON.parse(t.file!)).toEqual({ on: true });
  });

  it("goes back to off at sign-out, for the next account on this phone", async () => {
    const m = await load(JSON.stringify({ on: true }));
    expect(m.includePlacesPref()).toBe(true);
    expect(t.signOut).toHaveLength(1);
    t.signOut.forEach((f) => f());
    expect(t.file).toBeNull();
    expect(m.includePlacesPref()).toBe(false);
  });
});

describe("the owner's album and its share stay one list", () => {
  it("puts what goes into the owner's share into the album too, with what was already shared", async () => {
    const m = await load(null);
    const rows = [{ item: { id: "a" } }, { item: { id: "b" } }];
    expect(m.albumIdsFor({ state: "owner", kind: "album" }, rows, ["c", "a"])).toEqual(["a", "b", "c"]);
  });
  it("never touches albums for a share someone else owns, nor a shared library", async () => {
    const m = await load(null);
    const rows = [{ item: { id: "a" } }];
    expect(m.albumIdsFor({ state: "joined", kind: "album" }, rows)).toEqual([]);
    expect(m.albumIdsFor({ state: "owner", kind: "partner" }, rows)).toEqual([]);
  });
});
