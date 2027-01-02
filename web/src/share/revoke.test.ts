import { beforeEach, describe, expect, it, vi } from "vitest";

// Revoking a link (linkowner.ts revokeLink) when the server leaves the share out of GET /api/shares: an album's new
// key is noted as due before anything is asked of the server, and the revoke fails instead of saying it worked.
const st = vi.hoisted(() => ({
  listed: [] as any[],
  stored: [] as any[],
  calls: [] as string[],
  due: [] as [string, number][],
  checked: [] as any[],
  checkFails: false,
}));
vi.mock("../api", () => ({
  api: async (m: string, p: string) => {
    st.calls.push(`${m} ${p}`);
    if (m === "GET" && p === "/api/shares") return { shares: st.listed };
    throw new Error(`unexpected ${m} ${p}`);
  },
}));
vi.mock("../sigkey", () => ({ signingReady: async () => { throw new Error("no roster is signed here"); } }));
vi.mock("../contacts", () => ({ ensureContacts: async () => {} }));
vi.mock("../state", () => ({ mem: { masterKey: new Uint8Array(32), me: { user: { id: "a".repeat(32) } } } }));
vi.mock("../shares", () => ({
  addPlanned: async () => 0, createShare: async () => {}, noteSeq: () => {}, planAdd: () => ({}), rotateShareById: async () => ({}),
  seenSeq: () => 0, seqAbove: () => 1,
  markKeyDue: (_s: unknown, id: string, epoch: number) => { st.due.push([id, epoch]); st.calls.push("MARK"); },
  sharesNow: () => st.stored,
  // the store's checked load: what checked out now
  loadShares: async () => { st.calls.push("CHECKED"); if (st.checkFails) throw new Error("offline"); st.stored = st.checked; return st.checked; },
}));

import { revokeLink } from "./linkowner";

const ALBUM = "5e".repeat(16), LINK = "1c".repeat(16);
beforeEach(() => { st.listed = []; st.stored = []; st.calls = []; st.due = []; st.checked = []; st.checkFails = false; });

describe("revoking a link of a share the server doesn't list", () => {
  it("an album: notes the new key due first, then fails instead of reporting the link revoked", async () => {
    st.stored = [{ id: ALBUM, kind: "album", state: "owner", epoch: 3 }];
    await expect(revokeLink(ALBUM, LINK)).rejects.toThrow(/couldn't be revoked/);
    expect(st.due).toEqual([[ALBUM, 3]]);
    expect(st.calls).toEqual(["MARK", "GET /api/shares"]);
  });

  it("nothing checked here yet: the checked load runs first and gives the kind and epoch", async () => {
    st.checked = [{ id: ALBUM, kind: "album", state: "owner", epoch: 4 }];
    await expect(revokeLink(ALBUM, LINK)).rejects.toThrow(/couldn't be revoked/);
    expect(st.calls).toEqual(["CHECKED", "MARK", "GET /api/shares"]);
    expect(st.due).toEqual([[ALBUM, 4]]);
  });

  it("a share that didn't check out is never taken for a selection: it fails, not 'revoked'", async () => {
    st.stored = [{ id: ALBUM, kind: "selection", state: "owner", epoch: 1, problem: "unverified" }];
    st.checked = [{ id: ALBUM, kind: "selection", state: "owner", epoch: 1, problem: "unverified" }];
    await expect(revokeLink(ALBUM, LINK)).rejects.toThrow(/couldn't be revoked/);
    st.checkFails = true; st.stored = [];
    await expect(revokeLink(ALBUM, LINK)).rejects.toThrow(/couldn't be revoked/);
    expect(st.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("a checked selection whose last link took it along: done, no key noted", async () => {
    st.stored = [{ id: ALBUM, kind: "selection", state: "owner", epoch: 1 }];
    const r = await revokeLink(ALBUM, LINK);
    expect(r.rotated).toBe(true);
    expect(st.due).toEqual([]);
  });
});
