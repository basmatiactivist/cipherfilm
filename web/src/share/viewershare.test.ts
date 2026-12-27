import { describe, expect, it } from "vitest";
import { addTargets } from "./ui";
import type { Share } from "../shares";

// Share from the viewer, "Add to shared album…": the albums offered follow the rules that already exist (§3)
const sh = (o: Partial<Share>): Share => ({ id: "x", kind: "album", state: "owner", role: "owner", canAdd: true, problem: undefined, name: "A", ...o } as Share);

describe("Add to shared album from the viewer", () => {
  it("offers own shared albums and joined ones with the right to add, by name", () => {
    const list = addTargets([
      sh({ id: "1", name: "Zoo" }),
      sh({ id: "2", name: "Beach", state: "joined", role: "add" }),
      sh({ id: "3", name: "View only", state: "joined", role: "view", canAdd: false }),
      sh({ id: "4", name: "Invite", state: "invited", role: "add" }),
      sh({ id: "5", name: "Broken", problem: "unverified" }),
      sh({ id: "6", name: "Frozen", canAdd: false, frozen: true }),
      sh({ id: "7", name: "Some photos", kind: "selection" as Share["kind"] }),
    ]);
    expect(list.map((s) => s.id)).toEqual(["2", "1"]);
  });
  it("nothing when the shares aren't loaded", () => {
    expect(addTargets(null)).toEqual([]);
  });
});
