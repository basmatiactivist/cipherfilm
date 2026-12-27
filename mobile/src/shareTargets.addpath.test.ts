import { describe, expect, it } from "vitest";
import { albumAddPath } from "./shareTargets";
import type { Share } from "./shares";

const share = (p: Partial<Share>) => ({ id: "a".repeat(32), name: "A", kind: "album", state: "owner", canAdd: true, ...p }) as unknown as Share;

describe("Add to album: one path for the grid and the viewer", () => {
  it("adds to an album that isn't shared the plain way", () => {
    expect(albumAddPath(undefined)).toBe("album");
  });
  it("shares what goes into the owner's own shared album, together with the album", () => {
    expect(albumAddPath(share({ state: "owner" }))).toBe("both");
  });
  it("adds to an album shared with this account only through its share, never as an own album", () => {
    expect(albumAddPath(share({ state: "joined" }))).toBe("share");
  });
  it("falls back to the album alone when the share can't take photos (frozen, or not checked out)", () => {
    expect(albumAddPath(share({ canAdd: false }))).toBe("album");
    expect(albumAddPath(share({ problem: "owner_changed" } as Partial<Share>))).toBe("album");
  });
});
