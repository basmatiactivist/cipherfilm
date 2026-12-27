import { describe, expect, it } from "vitest";
import { addTargets, holdsAlready, unsharedAlbums } from "./shareTargets";
import type { Share } from "./shares";

// Share from the photo viewer: only where the existing rules allow adding
const sh = (o: Partial<Share>): Share => ({ id: "x", kind: "album", state: "owner", role: "owner", canAdd: true, name: "A", ...o } as Share);

describe("shared albums offered in the viewer", () => {
  it("own shared albums and joined ones with the right to add, by name", () => {
    const list = addTargets([
      sh({ id: "1", name: "Zoo" }),
      sh({ id: "2", name: "Beach", state: "joined", role: "add" }),
      sh({ id: "3", name: "View only", state: "joined", role: "view", canAdd: false }),
      sh({ id: "4", name: "Invitation", state: "invited", role: "add" }),
      sh({ id: "5", name: "Unchecked", problem: "unverified" as Share["problem"] }),
      sh({ id: "6", name: "Frozen", canAdd: false, frozen: true }),
      sh({ id: "7", name: "Some photos", kind: "selection" as Share["kind"] }),
    ]);
    expect(list.map((s) => s.id)).toEqual(["2", "1"]);
    expect(addTargets(null)).toEqual([]);
  });
  it("own albums not shared yet can be shared from there; unreadable ones not", () => {
    const albums = [{ id: "1", name: "B" }, { id: "2", name: "A" }, { id: "3", name: "Bad", broken: true }];
    expect(unsharedAlbums(albums, [sh({ id: "1" })]).map((a) => a.id)).toEqual(["2"]);
    expect(unsharedAlbums(null, null)).toEqual([]);
  });

  it("knows when the photo is in the shared album already (nothing to add)", () => {
    expect(holdsAlready([{ id: "a" }, { id: "b" }], "b")).toBe(true);
    expect(holdsAlready([{ id: "a" }], "b")).toBe(false);
    expect(holdsAlready(null, "b")).toBe(false);
  });
});
