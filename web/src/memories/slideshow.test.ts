import { describe, expect, it } from "vitest";
import { advanceOn, ahead, DEFAULT_INTERVAL, eligible, fadeMs, INTERVALS, MAX_FADE_MS, normInterval, rng, slideMs, slideOrder, step, type SlideItem } from "./slideshow";

const img = (id: string, extra: Partial<SlideItem> = {}): SlideItem => ({ id, kind: "image", has_preview: true, has_thumb: true, meta: {}, ...extra });
const ids = (l: { id: string }[]) => l.map((i) => i.id);

describe("eligible", () => {
  it("keeps photos and videos in the list's order", () => {
    const l = [img("a"), img("v", { kind: "video" }), img("f", { kind: "file" }), img("b")];
    expect(ids(eligible(l))).toEqual(["a", "v", "b"]);
  });

  it("leaves out unreadable, trashed and pictureless items", () => {
    const l = [img("ok"), img("broken", { broken: true }), img("trash", { trashed_at: 1700000000 }), img("nopic", { has_preview: false, has_thumb: false }), img("thumbonly", { has_preview: false })];
    expect(ids(eligible(l))).toEqual(["ok", "thumbonly"]);
  });

  it("shows locked items only inside the locked folder, and only those there", () => {
    const l = [img("open"), img("locked", { meta: { locked: true } }), img("stale", { stale: true }), img("arch", { meta: { archived: true } })];
    expect(ids(eligible(l))).toEqual(["open", "arch"]);
    expect(ids(eligible(l, { locked: true }))).toEqual(["locked", "stale"]);
  });

  it("keeps archived items exactly when the source list has them", () => {
    const timeline = [img("a")];
    const album = [img("a"), img("arch", { meta: { archived: true } })];
    expect(ids(eligible(timeline))).toEqual(["a"]);
    expect(ids(eligible(album))).toEqual(["a", "arch"]);
  });

  it("a video without a still still plays", () => {
    expect(ids(eligible([img("v", { kind: "video", has_preview: false, has_thumb: false })]))).toEqual(["v"]);
  });
});

describe("slideOrder", () => {
  const l = ["a", "b", "c", "d", "e", "f"].map((id) => img(id));

  it("as listed: the list itself, starting at the start item", () => {
    expect(slideOrder(l, { start: "c" })).toEqual({ list: l, index: 2 });
    expect(slideOrder(l).index).toBe(0);
    expect(slideOrder(l, { start: "gone" }).index).toBe(0);
    expect(slideOrder([])).toEqual({ list: [], index: 0 });
  });

  it("shuffled: the start item first, every item once", () => {
    const s = slideOrder(l, { start: "d", shuffle: true, seed: 42 });
    expect(s.index).toBe(0);
    expect(s.list[0].id).toBe("d");
    expect(ids(s.list).sort()).toEqual(ids(l));
  });

  it("the same seed gives the same order, another seed (usually) another", () => {
    const a = ids(slideOrder(l, { shuffle: true, seed: 7 }).list);
    expect(ids(slideOrder(l, { shuffle: true, seed: 7 }).list)).toEqual(a);
    const others = [1, 2, 3, 4, 5].map((seed) => ids(slideOrder(l, { shuffle: true, seed }).list).join(""));
    expect(new Set(others).size).toBeGreaterThan(1);
  });

  it("doesn't change the source list", () => {
    const copy = [...l];
    slideOrder(l, { shuffle: true, seed: 3 });
    expect(l).toEqual(copy);
  });

  it("spreads positions over many shuffles (no item stuck in place)", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 50; seed++) seen.add(slideOrder(l, { start: "a", shuffle: true, seed }).list[1].id);
    expect(seen.size).toBe(5);
  });

  it("rng stays in [0, 1)", () => {
    const r = rng(123);
    for (let i = 0; i < 1000; i++) { const v = r(); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThan(1); }
  });
});

describe("stepping and timing", () => {
  it("goes round both ways", () => {
    expect(step(0, 1, 3)).toBe(1);
    expect(step(2, 1, 3)).toBe(0);
    expect(step(0, -1, 3)).toBe(2);
    expect(step(0, 1, 0)).toBe(0);
    expect(step(0, 1, 1)).toBe(0);
  });

  it("intervals are 3, 5 and 10 seconds, 5 by default", () => {
    expect([...INTERVALS]).toEqual([3, 5, 10]);
    expect(DEFAULT_INTERVAL).toBe(5);
    expect(normInterval(10)).toBe(10);
    expect(normInterval(7)).toBe(5);
    expect(normInterval("3")).toBe(5);
    expect(normInterval(undefined)).toBe(5);
    expect(slideMs(3)).toBe(3000);
  });

  it("crossfades at most MAX_FADE_MS, a quarter of the interval, and cuts with reduced motion", () => {
    expect(fadeMs(10, false)).toBe(MAX_FADE_MS);
    expect(fadeMs(3, false)).toBe(750);
    expect(fadeMs(5, true)).toBe(0);
  });

  it("a playable video moves on when it ends, anything else by the timer", () => {
    expect(advanceOn(img("v", { kind: "video" }), true)).toBe("ended");
    expect(advanceOn(img("v", { kind: "video" }), false)).toBe("timer");
    expect(advanceOn(img("p"), true)).toBe("timer");
  });

  it("loads the next one ahead (two on a short interval)", () => {
    expect(ahead(0, 5, 5)).toEqual([1]);
    expect(ahead(4, 5, 3)).toEqual([0, 1]);
    expect(ahead(0, 2, 3)).toEqual([1]);
    expect(ahead(0, 1, 3)).toEqual([]);
  });
});
