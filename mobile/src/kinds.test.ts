import { beforeEach, describe, expect, it } from "vitest";
import { byKind, forgetKinds, kindFor, rememberKind } from "./kinds";
import { dayState, toggleDay } from "./daySelect";

type K = { id: string; kind: "image" | "video" | "other"; broken?: boolean };
const list: K[] = [
  { id: "p1", kind: "image" },
  { id: "v1", kind: "video" },
  { id: "live", kind: "image" }, // a Live Photo: its video part is not in the list (motionParts.ts)
  { id: "x", kind: "other", broken: true },
  { id: "doc", kind: "other" },
  { id: "bv", kind: "video", broken: true },
];
const ids = (l: K[] | null) => l?.map((i) => i.id);

describe("filtering a gallery by kind", () => {
  it("shows everything under All, as the same list", () => {
    expect(byKind(list, "all")).toBe(list);
  });
  it("shows only photos, a Live Photo among them", () => {
    expect(ids(byKind(list, "image"))).toEqual(["p1", "live"]);
  });
  it("shows only videos", () => {
    expect(ids(byKind(list, "video"))).toEqual(["v1"]);
  });
  it("keeps broken and other items under All only", () => {
    for (const f of ["image", "video"] as const) {
      expect(ids(byKind(list, f))).not.toContain("x");
      expect(ids(byKind(list, f))).not.toContain("doc");
      expect(ids(byKind(list, f))).not.toContain("bv");
    }
  });
  it("keeps the order and passes a list still loading through", () => {
    expect(byKind(null, "video")).toBeNull();
    expect(ids(byKind([{ id: "b", kind: "video" }, { id: "a", kind: "video" }], "video"))).toEqual(["b", "a"]);
  });
  it("a day's check selects only the items the filter shows", () => {
    const day: K[] = [{ id: "a", kind: "image" }, { id: "b", kind: "video" }, { id: "c", kind: "image" }];
    const shown = byKind(day, "image").map((i) => i.id);
    const sel = toggleDay(new Set(), shown);
    expect([...sel].sort()).toEqual(["a", "c"]);
    expect(dayState(sel, shown)).toBe("all");
  });
});

describe("remembering the filter", () => {
  beforeEach(() => forgetKinds());
  it("starts at All and keeps a choice per screen", () => {
    expect(kindFor("library")).toBe("all");
    rememberKind("library", "video");
    expect(kindFor("library")).toBe("video");
    expect(kindFor("favorites")).toBe("all");
  });
  it("forgets everything at sign-out", () => {
    rememberKind("favorites", "image");
    forgetKinds();
    expect(kindFor("favorites")).toBe("all");
  });
});
