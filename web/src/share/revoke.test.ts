import { beforeEach, describe, expect, it, vi } from "vitest";

// Revoking a link (linkowner.ts revokeLink) when the server leaves the share out of GET /api/shares: an album's new
// key is noted as due before anything is asked of the server, and the revoke fails instead of saying it worked.
const st = vi.hoisted(() => ({
  listed: [] as any[],
  stored: [] as any[],
  calls: [] as string[],
  due: [] as [string, number][],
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
  addPlanned: async () => 0, createShare: async () => {}, loadShares: async () => [], noteSeq: () => {}, planAdd: () => ({}), rotateShareById: async () => ({}),
  seenSeq: () => 0, seqAbove: () => 1,
  markKeyDue: (_s: unknown, id: string, epoch: number) => { st.due.push([id, epoch]); st.calls.push("MARK"); },
  sharesNow: () => st.stored,
}));

import { revokeLink } from "./linkowner";

const ALBUM = "5e".repeat(16), LINK = "1c".repeat(16);
beforeEach(() => { st.listed = []; st.stored = []; st.calls = []; st.due = []; });

describe("revoking a link of an album the server doesn't list", () => {
  it("notes the new key due first, then fails instead of reporting the link revoked", async () => {
    st.stored = [{ id: ALBUM, kind: "album", state: "owner", epoch: 3 }];
    await expect(revokeLink(ALBUM, LINK, undefined, { kind: "album", epoch: 9 })).rejects.toThrow(/couldn't be revoked/);
    expect(st.due).toEqual([[ALBUM, 3]]); // the checked epoch, not the listed one
    expect(st.calls).toEqual(["MARK", "GET /api/shares"]);
  });

  it("with no checked share here, from the link as listed", async () => {
    await expect(revokeLink(ALBUM, LINK, undefined, { kind: "album", epoch: 2 })).rejects.toThrow(/couldn't be revoked/);
    expect(st.due).toEqual([[ALBUM, 2]]);
  });

  it("a share that didn't check out here isn't taken for the epoch", async () => {
    st.stored = [{ id: ALBUM, kind: "album", state: "owner", epoch: 7, problem: "unverified" }];
    await expect(revokeLink(ALBUM, LINK, undefined, { kind: "album", epoch: 2 })).rejects.toThrow();
    expect(st.due).toEqual([[ALBUM, 2]]);
  });

  it("a selection whose last link took it along: done, no key noted", async () => {
    const r = await revokeLink(ALBUM, LINK, undefined, { kind: "selection", epoch: 1 });
    expect(r.rotated).toBe(true);
    expect(st.due).toEqual([]);
  });
});
