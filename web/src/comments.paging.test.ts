import { describe, expect, it, vi } from "vitest";

// Paging through a shared album's comments: a server that keeps saying "more" without moving the cursor on is not
// followed a thousand times (the phone and sync.ts stop the same way). The server and the rest of the app are stand-ins.
const st = vi.hoisted(() => ({ asked: [] as string[], pages: {} as Record<string, unknown> }));
vi.mock("./api", () => ({
  ApiError: class extends Error { status = 0; },
  api: async (_m: string, p: string) => { st.asked.push(p); if (!(p in st.pages)) throw new Error("unexpected " + p); return st.pages[p]; },
}));
vi.mock("./crypto/sodium", () => ({ getSodium: async () => ({}), b64: () => "" }));
vi.mock("./crypto/comment", () => ({}));
vi.mock("./contacts", () => ({ deviceName: () => "", pinnedIdentity: async () => null }));
vi.mock("./sigkey", () => ({ ownSigning: () => null }));
vi.mock("./shares", () => ({ loadShares: async () => [], shareById: () => undefined, shareKeyOf: () => null, ShareError: class extends Error {} }));
vi.mock("./share/safety", () => ({ loadStanding: async () => {}, standingNow: () => ({ blocked: [] }) }));
vi.mock("./items", () => ({ isItemId: () => true }));
vi.mock("./state", () => ({ mem: { masterKey: new Uint8Array(32), me: { user: { id: "f".repeat(32) } } } }));

import { loadComments } from "./comments";
import type { Share } from "./shares";

const share = { id: "a".repeat(32), kind: "album", state: "owner", owner: { userId: "f".repeat(32) }, members: [] } as unknown as Share;
const path = `/api/shares/${share.id}/comments`;

describe("comment paging on the web", () => {
  it("stops when a page says more but the cursor doesn't move", async () => {
    st.pages[path] = { comments: [], cursor: "c.1", more: true };
    st.pages[`${path}?since=c.1`] = { comments: [], cursor: "c.1", more: true };
    await loadComments(share);
    expect(st.asked).toEqual([path, `${path}?since=c.1`]);
  });
});
