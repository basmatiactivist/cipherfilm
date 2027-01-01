import { describe, expect, it } from "vitest";
import { groupState, rangeIds, toggleGroup } from "./select";

describe("selection helpers", () => {
  const order = ["a", "b", "c", "d", "e"];

  it("a range covers both ends, in either direction", () => {
    expect(rangeIds(order, "b", "d")).toEqual(["b", "c", "d"]);
    expect(rangeIds(order, "d", "b")).toEqual(["b", "c", "d"]);
    expect(rangeIds(order, "c", "c")).toEqual(["c"]);
  });

  it("no range without a start, or with an id that is not on screen", () => {
    expect(rangeIds(order, null, "c")).toEqual([]);
    expect(rangeIds(order, "x", "c")).toEqual([]);
    expect(rangeIds(order, "a", "x")).toEqual([]);
  });

  it("a day is selected whole, and deselected only when all of it was selected", () => {
    const day = ["b", "c"];
    expect([...toggleGroup(new Set(["a"]), day)].sort()).toEqual(["a", "b", "c"]);
    expect([...toggleGroup(new Set(["a", "b"]), day)].sort()).toEqual(["a", "b", "c"]);
    expect([...toggleGroup(new Set(["a", "b", "c"]), day)]).toEqual(["a"]);
    expect(toggleGroup(new Set(["a"]), []).size).toBe(1);
  });

  it("tells none, some and all apart", () => {
    expect(groupState(new Set(), ["a", "b"])).toBe("none");
    expect(groupState(new Set(["a"]), ["a", "b"])).toBe("some");
    expect(groupState(new Set(["a", "b", "x"]), ["a", "b"])).toBe("all");
  });
});
