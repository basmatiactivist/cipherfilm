import { describe, expect, it } from "vitest";
import { emptyCommentState, fetchComments, type CommentsPage } from "./commentview";

// Loading a shared album's comments, page after page: the rule both apps use (web comments.ts, the phone's
// comments.ts). The server is a stand-in answering by path.
const SHARE = "a".repeat(32);
const path = `/api/shares/${SHARE}/comments`;
const page = (o: Partial<CommentsPage>): CommentsPage => ({ comments: [], hearts: [], removed: [], chain: {}, cursor: "", more: false, reset: false, ...o }) as CommentsPage;
const opts = { failed: "failed", badId: () => new Error("bad id") };
const server = (pages: Record<string, CommentsPage | (() => CommentsPage)>) => {
  const asked: string[] = [];
  const get = async (p: string) => { asked.push(p); const x = pages[p]; if (!x) throw new Error("unexpected " + p); return typeof x === "function" ? x() : x; };
  return { asked, get };
};

describe("comment pages", () => {
  it("follows the cursor while there is more", async () => {
    const s = server({ [path]: page({ cursor: "1", more: true }), [`${path}?since=1`]: page({ cursor: "2" }) });
    expect((await fetchComments(SHARE, emptyCommentState(), s.get, opts)).cursor).toBe("2");
    expect(s.asked).toEqual([path, `${path}?since=1`]);
  });
  it("stops when a page says more but the cursor doesn't move", async () => {
    const s = server({ [path]: page({ cursor: "1", more: true }), [`${path}?since=1`]: page({ cursor: "1", more: true }) });
    await fetchComments(SHARE, emptyCommentState(), s.get, opts);
    expect(s.asked).toHaveLength(2);
  });
  it("starts again at a reset, and gives up after the second", async () => {
    let resets = 0;
    const s = server({ [`${path}?since=9`]: page({ reset: true }), [path]: () => (resets++ < 2 ? page({ reset: true }) : page({ cursor: "3" })) });
    await expect(fetchComments(SHARE, { ...emptyCommentState(), cursor: "9" }, s.get, opts)).rejects.toThrow("failed");
    resets = 1;
    const t = server({ [`${path}?since=9`]: page({ reset: true }), [path]: () => (resets++ < 2 ? page({ reset: true }) : page({ cursor: "3" })) });
    expect((await fetchComments(SHARE, { ...emptyCommentState(), cursor: "9" }, t.get, opts)).cursor).toBe("3");
  });
  it("never puts a share id that isn't one into the path", async () => {
    const s = server({});
    for (const bad of ["../items", "A".repeat(32), "a".repeat(31), ""]) await expect(fetchComments(bad, emptyCommentState(), s.get, opts)).rejects.toThrow("bad id");
    expect(s.asked).toEqual([]);
  });
  it("keeps nothing when stopped after a page", async () => {
    let stop = false;
    const s = server({ [path]: () => { stop = true; return page({ cursor: "1" }); } });
    expect(await fetchComments(SHARE, emptyCommentState(), s.get, { ...opts, stopped: () => stop })).toBeNull();
  });
});
