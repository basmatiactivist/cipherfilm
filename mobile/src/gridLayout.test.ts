import { describe, expect, it } from "vitest";
import { GridLayout, keepGridPositions, metricsOf, type GridSection, type ListMetrics } from "./gridLayout";

// The photo grid jumped between two places without a touch: the list measured the lines on screen again when the cards
// above them appeared, but not the ones it had already replaced by an empty box, and took the box's height from both.
const LINE = 121, HEAD = 49, CARDS = 207;
const day = (title: string, lines: number): GridSection => ({ title, data: Array.from({ length: lines }, (_, i) => i) });

/** The list's measuring, as React Native does it: a line's position stays as it was when the line was last drawn. */
function measuring(): ListMetrics {
  const seen = new Map<number, { index: number; length: number; offset: number; isMounted: boolean }>();
  return {
    getCellMetrics: (i) => seen.get(i) ?? null,
    getCellMetricsApprox: (i) => seen.get(i) ?? { index: i, length: 100, offset: 100 * i, isMounted: false },
    notifyCellLayout: (c) => { seen.set(c.cellIndex, { index: c.cellIndex, length: c.layout.height, offset: c.layout.y, isMounted: true }); return true; },
  };
}
/** Lays out the lines from..to as they stand below something `top` high. */
function draw(m: ListMetrics, sections: GridSection[], top: number, from: number, to: number) {
  let i = 0, y = top;
  sections.forEach((s, n) => {
    const put = (key: string, height: number) => {
      if (i >= from && i <= to) m.notifyCellLayout({ cellIndex: i, cellKey: key, orientation: {}, layout: { x: 0, y, width: 360, height } });
      i++; y += height;
    };
    put(`${n}:header`, HEAD);
    s.data.forEach((_, k) => put(`${n}:p${k}`, LINE));
    put(`${n}:footer`, 0);
  });
}
/** The height of the empty box for the lines first..last, as VirtualizedList works it out. */
const box = (m: ListMetrics, first: number, last: number) => {
  const a = m.getCellMetricsApprox(first, {}), b = m.getCellMetricsApprox(last, {});
  return b.offset + b.length - a.offset;
};

describe("the grid's positions", () => {
  const sections = [day("Sunday", 6), day("Saturday", 9), day("Friday", 12)];
  // lines 4..14: 3 of Sunday's, its footer, Saturday's heading and 5 of its lines
  const real = 9 * LINE + HEAD;

  it("the empty box keeps its height when the cards appear above it", () => {
    for (const fixed of [false, true]) {
      const m = measuring();
      const grid = new GridLayout();
      grid.set(sections, LINE);
      if (fixed) keepGridPositions(m, grid);
      draw(m, sections, 0, 0, 30);        // all drawn once, no cards yet
      draw(m, sections, CARDS, 0, 3);     // the cards are there: only what is drawn now is measured again
      draw(m, sections, CARDS, 14, 30);
      // without the grid's own positions the box is wrong by the height of the cards: the jump
      expect(box(m, 4, 14) - (box(m, 4, 13) + (fixed ? LINE : 0))).toBe(fixed ? 0 : CARDS + LINE);
      if (fixed) expect(box(m, 4, 14)).toBe(real);
      if (fixed) expect(m.getCellMetricsApprox(0, {}).offset).toBe(CARDS);
    }
  });

  it("new photos on top move everything by just their height", () => {
    const m = measuring();
    const grid = new GridLayout();
    grid.set(sections, LINE);
    keepGridPositions(m, grid);
    draw(m, sections, 0, 0, 30);
    const before = m.getCellMetricsApprox(20, {}).offset;
    const more = [day("Monday", 2), ...sections];
    grid.set(more, LINE);
    draw(m, more, 0, 0, 3);
    expect(m.getCellMetricsApprox(20 + 4, {}).offset).toBe(before + HEAD + 2 * LINE);
  });

  it("a measurement for a line that has moved is not taken for a heading's", () => {
    const grid = new GridLayout();
    grid.set(sections, LINE);
    grid.measured(0, "0:header", 0, HEAD);
    grid.measured(8, "0:p3", 500, LINE); // 8 is Saturday's heading now
    expect(grid.at(8)).toEqual({ offset: HEAD + 6 * LINE, length: HEAD });
  });

  it("a heading that wraps, the split search results and another tile size are followed", () => {
    const grid = new GridLayout();
    const parts: GridSection[] = [{ title: "", data: [1, 2] }, { title: "", data: [3], heading: true }];
    grid.set(parts, LINE);
    expect(grid.at(0)).toBeNull(); // nothing measured: the list's own estimate
    grid.measured(0, "0:header", 10, 8);
    grid.measured(4, "1:header", 10 + 8 + 2 * LINE, 70);
    expect(grid.at(5)).toEqual({ offset: 10 + 8 + 2 * LINE + 70, length: LINE });
    grid.set(parts, 90);
    expect(grid.at(5)).toEqual({ offset: 10 + 8 + 180 + 70, length: 90 });
    expect(grid.at(7)).toBeNull();
  });

  it("React Native still has what this reaches for", async () => {
    // @ts-ignore: runs in Node (vitest), where the app's types have no node:fs
    const { readFileSync } = await import("node:fs");
    const read = (p: string): string => readFileSync(new URL(`../node_modules/${p}`, import.meta.url), "utf8");
    const lists = "@react-native/virtualized-lists/Lists/";
    expect(read("react-native/Libraries/Lists/SectionList.js")).toContain("this._wrapperListRef = ref");
    expect(read(`${lists}VirtualizedSectionList.js`)).toMatch(/getListRef\(\)[^{]*\{\s*return this\._listRef/);
    expect(read(`${lists}VirtualizedSectionList.js`)).toContain("key + ':header'");
    expect(read(`${lists}VirtualizedList.js`)).toMatch(/__getListMetrics\(\)[^{]*\{\s*return this\._listMetrics/);
    expect(read(`${lists}VirtualizedList.js`)).toMatch(/this\._listMetrics\.notifyCellLayout\(/);
    expect(read(`${lists}VirtualizedList.js`)).toMatch(/this\._listMetrics\.getCellMetricsApprox\(/);
    const m = measuring();
    expect(metricsOf({ _wrapperListRef: { getListRef: () => ({ __getListMetrics: () => m }) } })).toBe(m);
    expect(metricsOf(null)).toBeUndefined();
    expect(metricsOf({})).toBeUndefined();
  });
});
