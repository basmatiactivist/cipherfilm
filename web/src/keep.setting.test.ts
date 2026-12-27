import { beforeEach, describe, expect, it, vi } from "vitest";

// Switching "Stay unlocked when this tab reloads" under Account (auth.setStayUnlocked): the setting itself and what is
// kept are keep.ts's (keep.test.ts); here, that switching on keeps the key open now, and switching off keeps nothing.
const k = vi.hoisted(() => ({ on: false, kept: [] as string[], setTo: [] as boolean[] }));
vi.mock("./keep", () => ({
  keepOn: () => k.on,
  setKeepOn: (on: boolean) => { k.on = on; k.setTo.push(on); if (!on) k.kept = []; },
  keepKey: async (u: string) => { if (k.on) k.kept.push(u); },
  keptKey: async () => null,
  forgetKeptForGood: async () => { k.kept = []; },
}));
vi.mock("./api", () => ({ setCsrf: () => {}, dropRequests: () => {}, api: async () => ({}) }));
vi.mock("./cache", () => ({ clearCaches: () => {} }));
vi.mock("./player", () => ({ clearPlayer: () => {} }));
vi.mock("./items", () => ({ clearUploadMemory: () => {}, forgetDecrypted: () => {}, forgetVersions: () => {} }));

describe("switching staying unlocked across a reload", () => {
  beforeEach(() => { k.on = false; k.kept = []; k.setTo = []; vi.resetModules(); });

  it("on while unlocked: the open key is kept at once, for the next reload", async () => {
    const { mem } = await import("./state");
    const auth = await import("./auth");
    mem.me = { user: { id: "u1" } } as typeof mem.me;
    mem.masterKey = new Uint8Array([1]);
    await auth.setStayUnlocked(true);
    expect(k.setTo).toEqual([true]);
    expect(k.kept).toEqual(["u1"]);
  });

  it("on while locked: nothing to keep until the next unlock", async () => {
    const { mem } = await import("./state");
    const auth = await import("./auth");
    mem.me = { user: { id: "u1" } } as typeof mem.me;
    mem.masterKey = null;
    await auth.setStayUnlocked(true);
    expect(k.kept).toEqual([]);
  });

  it("off: what was kept goes, and the open key is not kept again", async () => {
    const { mem } = await import("./state");
    const auth = await import("./auth");
    mem.me = { user: { id: "u1" } } as typeof mem.me;
    mem.masterKey = new Uint8Array([1]);
    await auth.setStayUnlocked(true);
    await auth.setStayUnlocked(false);
    expect(k.setTo).toEqual([true, false]);
    expect(k.kept).toEqual([]);
  });
});
