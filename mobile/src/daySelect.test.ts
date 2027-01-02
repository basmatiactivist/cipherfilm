import { describe, expect, it } from "vitest";
import { dayState, toggleDay } from "./daySelect";

describe("selecting a day", () => {
  it("selects every photo of the day, keeping the rest", () => {
    const n = toggleDay(new Set(["x"]), ["a", "b"]);
    expect([...n].sort()).toEqual(["a", "b", "x"]);
  });
  it("deselects the day when all of it was selected", () => {
    expect([...toggleDay(new Set(["a", "b", "x"]), ["a", "b"])]).toEqual(["x"]);
  });
  it("a day partly selected becomes wholly selected", () => {
    expect([...toggleDay(new Set(["a"]), ["a", "b"])].sort()).toEqual(["a", "b"]);
  });
  it("tells none, some and all", () => {
    expect(dayState(new Set(), ["a", "b"])).toBe("none");
    expect(dayState(new Set(["a"]), ["a", "b"])).toBe("some");
    expect(dayState(new Set(["a", "b"]), ["a", "b"])).toBe("all");
  });
});
