// Where every line of the photo grid is, worked out instead of remembered.
//
// React Native's list replaces the lines far from the screen with an empty box, as high as the lines were: it takes the
// box's height from the positions it measured while they were shown. Those go stale. When something above them changes
// its height ("On this day", "Your reviews" or "Your years" appears once the library is worked out, or new photos come
// in on top), the lines on screen are measured again, the ones already replaced are not, and the box is wrong by just
// that height. The content jumps, other lines come into range, their measuring puts it right, they leave again, and so
// on: the grid jumped between two places about 20 times a second, without a touch, until it was scrolled away.
//
// All heights are known here: a line of tiles is always the same, and a heading is measured by its text. So the list is
// given positions added up from them, which depend on nothing it has drawn, and has nothing left to correct.

/** What the list asks for and is told (ListMetricsAggregator of @react-native/virtualized-lists). */
interface Cell { index: number; length: number; offset: number; isMounted: boolean }
export interface ListMetrics {
  getCellMetrics(index: number, props: unknown): Cell | null | undefined;
  getCellMetricsApprox(index: number, props: unknown): Cell;
  notifyCellLayout(cell: { cellIndex: number; cellKey: string; orientation: unknown; layout: { x: number; y: number; width: number; height: number } }): boolean;
}
export interface GridSection { title: string; data: readonly unknown[]; heading?: boolean }

const headingId = (s: GridSection) => (s.heading ? "\0heading" : s.title);

/** The grid's lines in the list's order: for each section its heading, its lines of tiles and an (empty) footer. */
export class GridLayout {
  private sections: readonly GridSection[] = [];
  private line = 0;
  private first: number[] = []; // each section's heading: its index in the list
  private count = 0;
  private headings = new Map<string, number>();
  private usual = 0; // a heading not shown yet: as high as the last one measured
  private top = 0; // what is above the grid (the cards)
  private starts: number[] | null = null; // each section's position from the grid's own top

  /** The grid as it is drawn now; line: the height of a line of tiles with its gap. */
  set(sections: readonly GridSection[], line: number) {
    if (sections === this.sections && line === this.line) return;
    this.sections = sections;
    this.line = line;
    this.first = [];
    this.count = 0;
    for (const s of sections) { this.first.push(this.count); this.count += s.data.length + 2; }
    this.starts = null;
  }

  private sectionOf(index: number): number {
    let lo = 0, hi = this.first.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.first[mid] <= index) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  private heading(s: GridSection): number { return this.headings.get(headingId(s)) ?? this.usual; }

  /** A line was laid out: the first one says where the grid starts, a heading how high it is. key: the list's name for
   *  it (a measurement can still be on its way when new photos have moved the lines). */
  measured(index: number, key: string, y: number, height: number) {
    if (index === 0) this.top = y;
    if (!key.endsWith(":header") || index < 0 || index >= this.count) return;
    const n = this.sectionOf(index);
    if (index !== this.first[n]) return;
    const s = this.sections[n];
    if (this.headings.get(headingId(s)) === height) return;
    this.headings.set(headingId(s), height);
    if (s.title) this.usual = height;
    this.starts = null;
  }

  /** Where a line is and how high; null before any heading was measured, or outside the grid. */
  at(index: number): { offset: number; length: number } | null {
    if (!this.headings.size || index < 0 || index >= this.count) return null;
    if (!this.starts) {
      let y = 0;
      this.starts = this.sections.map((s) => { const at = y; y += this.heading(s) + s.data.length * this.line; return at; });
    }
    const n = this.sectionOf(index), s = this.sections[n], k = index - this.first[n];
    const start = this.top + this.starts[n], head = this.heading(s);
    if (k === 0) return { offset: start, length: head };
    if (k <= s.data.length) return { offset: start + head + (k - 1) * this.line, length: this.line };
    return { offset: start + head + s.data.length * this.line, length: 0 };
  }
}

const done = new WeakSet<object>();

/** Has a list use the grid's positions. The list's own measuring goes on (it says which lines are drawn). */
export function keepGridPositions(metrics: ListMetrics, grid: GridLayout) {
  if (done.has(metrics)) return;
  done.add(metrics);
  const cell = metrics.getCellMetrics.bind(metrics);
  const approx = metrics.getCellMetricsApprox.bind(metrics);
  const notify = metrics.notifyCellLayout.bind(metrics);
  metrics.notifyCellLayout = (c) => { grid.measured(c.cellIndex, c.cellKey, c.layout.y, c.layout.height); return notify(c); };
  metrics.getCellMetrics = (index, props) => { const c = cell(index, props), p = c && grid.at(index); return p ? { ...c, ...p } : c; };
  metrics.getCellMetricsApprox = (index, props) => { const p = grid.at(index); return p ? { index, isMounted: cell(index, props)?.isMounted ?? false, ...p } : approx(index, props); };
}

/** The list inside a SectionList, by the way React Native itself reaches it; undefined if a later version changes it
 *  (the grid then works as the list does on its own; gridLayout.test.ts checks the names against the version in use). */
export function metricsOf(list: unknown): ListMetrics | undefined {
  type Inner = { __getListMetrics?: () => ListMetrics };
  const wrapper = (list as { _wrapperListRef?: { getListRef?: () => Inner | null } | null } | null)?._wrapperListRef;
  return wrapper?.getListRef?.()?.__getListMetrics?.();
}
