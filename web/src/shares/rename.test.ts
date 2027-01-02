import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Renaming a shared album while its new key is due (someone lost access and still holds the current one): the new key
// is made first, so the new name never goes out under the key they kept; if it can't be made now, the rename waits.
const st = vi.hoisted(() => ({
  share: null as any,
  keys: new Map<number, Uint8Array>(),
  calls: [] as { m: string; p: string; body?: any }[],
  rotated: 0,
  rotateWorks: true,
}));
vi.mock("../api", () => ({
  ApiError: class extends Error {},
  api: async (m: string, p: string, body?: any) => { st.calls.push({ m, p, body }); return {}; },
}));
vi.mock("../sigkey", async () => {
  const { signingKeys } = await import("../crypto/sign");
  const { getSodium } = await import("../crypto/sodium");
  const s = await getSodium();
  const keys = signingKeys(s, new Uint8Array(32).fill(3));
  return { ownSigning: () => ({ keys, fp: new Uint8Array(32) }) };
});
vi.mock("../contacts", () => ({ ensureContacts: async () => {} }));
vi.mock("../items", () => ({ inBatches: () => [] }));
vi.mock("./rotate", () => ({
  rotate: async () => {
    st.rotated++;
    st.calls.push({ m: "ROTATE", p: "" });
    if (st.rotateWorks) st.share = { ...st.share, epoch: st.share.epoch + 1, keyDue: false, roster: { ...st.share.roster, epoch: st.share.epoch + 1 } };
  },
}));
vi.mock("./store", () => {
  class ShareError extends Error {}
  return {
    ShareError,
    items: new Map(),
    loadShares: async () => [st.share],
    markKeyDue: () => {},
    need: () => ({}),
    noteSeq: () => {},
    seqAbove: (_id: string, q: number) => q + 1,
    shareKeyOf: (sh: any) => { const k = st.keys.get(sh.epoch); if (!k) throw new ShareError("no key"); return k; },
  };
});

import { getSodium, unb64, type Sodium } from "../crypto/sodium";
import { decryptShareName } from "../crypto/share";
import { renameShare } from "./members";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const SHARE = "5e".repeat(16);

beforeEach(() => {
  st.calls = []; st.rotated = 0; st.rotateWorks = true;
  st.keys = new Map([[1, new Uint8Array(32).fill(1)], [2, new Uint8Array(32).fill(2)]]);
  st.share = {
    id: SHARE, kind: "album", state: "owner", epoch: 1, keyDue: true, links: [], members: [], raw: { members: [] },
    roster: { v: 1, shareId: SHARE, ownerId: "a".repeat(32), kind: "album", epoch: 1, seq: 4, nameHash: new Uint8Array(32), members: [], links: [] },
  };
});

describe("renaming a shared album while its new key is due", () => {
  it("makes the new key first and encrypts the name under it", async () => {
    await renameShare(st.share, "Summer");
    expect(st.calls.map((c) => c.m)).toEqual(["ROTATE", "PATCH"]);
    const enc = unb64(s, st.calls[1].body.name_enc);
    expect(decryptShareName(s, enc, st.keys.get(2)!, SHARE, 2)).toBe("Summer");
    expect(() => decryptShareName(s, enc, st.keys.get(1)!, SHARE, 1)).toThrow(); // the old key opens nothing new
  });

  it("waits when the new key couldn't be made: nothing goes out under the old key", async () => {
    st.rotateWorks = false;
    await expect(renameShare(st.share, "Summer")).rejects.toThrow(/key is being renewed/);
    expect(st.calls.some((c) => c.m === "PATCH")).toBe(false);
  });

  it("without a new key due: renamed at once", async () => {
    st.share = { ...st.share, keyDue: false };
    await renameShare(st.share, "Winter");
    expect(st.rotated).toBe(0);
    expect(decryptShareName(s, unb64(s, st.calls[0].body.name_enc), st.keys.get(1)!, SHARE, 1)).toBe("Winter");
  });
});
