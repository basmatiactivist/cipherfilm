import { describe, expect, it } from "vitest";
import {
  animLength, animSize, bitRate, canUse, canvasSize, cellAt, cellRects, CENTER, clampView, createdFields, encoderFps, FRAME_MS, frameTimes, gridCounts,
  layoutOf, layoutsFor, LIMITS, loops, MAX_ZOOM, metres, newest, normCreated, normCreatedIn, panBy, placeImage, refusal, resultLocked, resultName, shapeFor,
  sharedPlace, sourceCrop, spread, swapped, visible, withCreated, zoomTo, type Candidate, type Cell,
} from "./create";

const ID = (n: number) => n.toString(16).padStart(32, "0");
const photo = (n: number, meta: Candidate["meta"] = {}, more: Partial<Candidate> = {}): Candidate =>
  ({ id: ID(n), kind: "image", itemKey: new Uint8Array(32), has_thumb: true, has_preview: true, meta: { capture_ts: n * 1000, ...meta }, ...more });

const area = (cells: Cell[]) => cells.reduce((a, c) => a + c.w * c.h, 0);
const overlaps = (a: Cell, b: Cell) => a.x < b.x + b.w - 1e-9 && b.x < a.x + a.w - 1e-9 && a.y < b.y + b.h - 1e-9 && b.y < a.y + a.h - 1e-9;

describe("layouts", () => {
  it("has the fixed grids and balanced rows for the other counts", () => {
    expect(gridCounts(2)).toEqual([2]);
    expect(gridCounts(3)).toEqual([3]);
    expect(gridCounts(4)).toEqual([2, 2]);
    expect(gridCounts(6)).toEqual([3, 3]);
    expect(gridCounts(9)).toEqual([3, 3, 3]);
    expect(gridCounts(5)).toEqual([2, 3]);
    expect(gridCounts(7)).toEqual([2, 2, 3]);
    expect(gridCounts(8)).toEqual([2, 3, 3]);
    expect(spread(7, 3)).toEqual([2, 2, 3]);
  });

  it("gives every layout one cell per photo, tiling the canvas without overlap", () => {
    for (let n = LIMITS.collage.min; n <= LIMITS.collage.max; n++) {
      const ls = layoutsFor(n);
      expect(ls[0].id).toBe("grid");
      for (const l of ls) {
        expect(l.cells).toHaveLength(n);
        expect(area(l.cells)).toBeCloseTo(1, 9);
        for (const c of l.cells) {
          expect(c.x).toBeGreaterThanOrEqual(0); expect(c.y).toBeGreaterThanOrEqual(0);
          expect(c.x + c.w).toBeLessThanOrEqual(1 + 1e-9); expect(c.y + c.h).toBeLessThanOrEqual(1 + 1e-9);
        }
        for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) expect(overlaps(l.cells[i], l.cells[j])).toBe(false);
      }
    }
  });

  it("offers one big photo from three on, stacked for two", () => {
    expect(layoutsFor(2).map((l) => l.id)).toEqual(["grid", "stack"]);
    expect(layoutsFor(5).map((l) => l.id)).toEqual(["grid", "bigtop", "bigleft"]);
    const big = layoutOf(5, "bigtop").cells[0];
    expect(big).toEqual({ x: 0, y: 0, w: 1, h: 2 / 3 });
    expect(layoutOf(9, "bigleft").cells[0].w).toBeCloseTo(2 / 3);
    // a layout that doesn't fit the count falls back to the grid
    expect(layoutOf(4, "stack").id).toBe("grid");
  });

  it("sizes the canvas by shape, about 3000 px on the longer side", () => {
    expect(canvasSize("square")).toEqual({ w: 3000, h: 3000 });
    expect(canvasSize("portrait")).toEqual({ w: 2250, h: 3000 });
    expect(canvasSize("landscape")).toEqual({ w: 3000, h: 2250 });
  });

  it("puts even gaps around and between the cells", () => {
    const r = cellRects(layoutOf(4, "grid").cells, 1000, 1000, 20);
    expect(r[0]).toEqual({ x: 20, y: 20, w: 470, h: 470 });
    expect(r[1]).toEqual({ x: 510, y: 20, w: 470, h: 470 });
    expect(r[3]).toEqual({ x: 510, y: 510, w: 470, h: 470 });
    // no gap: the cells meet and fill the canvas
    const n = cellRects(layoutOf(3, "grid").cells, 900, 600, 0);
    expect(n.map((c) => c.w).reduce((a, b) => a + b)).toBe(900);
    expect(n[0]).toEqual({ x: 0, y: 0, w: 300, h: 600 });
  });

  it("finds the cell under a point and swaps two cells", () => {
    const cells = layoutOf(4, "grid").cells;
    expect(cellAt(cells, 0.1, 0.1)).toBe(0);
    expect(cellAt(cells, 0.9, 0.9)).toBe(3);
    expect(cellAt(cells, 1.2, 0.5)).toBe(-1);
    expect(swapped([0, 1, 2, 3], 0, 3)).toEqual([3, 1, 2, 0]);
    expect(swapped([0, 1, 2], 1, 1)).toEqual([0, 1, 2]);
    expect(swapped([0, 1, 2], 0, 5)).toEqual([0, 1, 2]);
  });
});

describe("a photo in its cell", () => {
  it("covers the cell at zoom 1", () => {
    // a 3:2 photo in a square cell: two thirds of its width show
    expect(visible(1.5, 1, 1)).toEqual({ vw: 2 / 3, vh: 1 });
    // a portrait photo in a wide cell: part of its height shows
    expect(visible(0.5, 2, 1)).toEqual({ vw: 1, vh: 0.25 });
    expect(visible(1, 1, 2)).toEqual({ vw: 0.5, vh: 0.5 });
    expect(visible(1, 1, 99).vw).toBeCloseTo(1 / MAX_ZOOM);
  });

  it("never shows anything outside the photo", () => {
    expect(clampView({ z: 1, cx: 0, cy: 0 }, 1.5, 1)).toEqual({ z: 1, cx: 1 / 3, cy: 0.5 });
    expect(clampView({ z: 0.2, cx: NaN, cy: 2 }, 1, 1)).toEqual({ z: 1, cx: 0.5, cy: 0.5 });
    const far = panBy(CENTER, 5, 5, 1.5, 1);
    expect(far.cx).toBeCloseTo(1 / 3); // dragged right: the photo's left edge shows, no further
    expect(far.cy).toBe(0.5); // no room to move up or down at zoom 1
  });

  it("pans with the finger and zooms around the middle", () => {
    const z = zoomTo(CENTER, 2, 1, 1);
    expect(z).toEqual({ z: 2, cx: 0.5, cy: 0.5 });
    // dragging a tenth of the cell to the left moves the view a tenth of what shows to the right
    const p = panBy(z, -0.1, 0, 1, 1);
    expect(p.cx).toBeCloseTo(0.55);
  });

  it("gives the source rectangle to draw and where to place the image on screen", () => {
    const r = (o: { x: number; y: number; w: number; h: number }) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 1000) / 1000 + 0]));
    expect(r(sourceCrop(3000, 2000, 500, 500, CENTER))).toEqual({ x: 500, y: 0, w: 2000, h: 2000 });
    expect(r(sourceCrop(2000, 2000, 400, 200, CENTER))).toEqual({ x: 0, y: 500, w: 2000, h: 1000 });
    expect(r(sourceCrop(2000, 2000, 500, 500, { z: 2, cx: 0, cy: 1 }))).toEqual({ x: 0, y: 1000, w: 1000, h: 1000 });
    expect(r(placeImage(200, 200, 1.5, CENTER))).toEqual({ x: -50, y: 0, w: 300, h: 200 });
    // the image placed on screen shows the same part as the source rectangle
    const v = { z: 1.7, cx: 0.3, cy: 0.6 };
    const s = sourceCrop(1500, 1000, 300, 200, v), q = placeImage(300, 200, 1.5, v);
    expect(-q.x / q.w).toBeCloseTo(s.x / 1500);
    expect(-q.y / q.h).toBeCloseTo(s.y / 1000);
    expect(300 / q.w).toBeCloseTo(s.w / 1500);
  });
});

describe("animation timing", () => {
  it("shows every frame equally long and loops at n × frame time", () => {
    expect(frameTimes(3, 500)).toEqual([{ ts: 0, dur: 500_000 }, { ts: 500_000, dur: 500_000 }, { ts: 1_000_000, dur: 500_000 }]);
    const t = frameTimes(30, 250);
    expect(t[29].ts + t[29].dur).toBe(animLength(30, 250) * 1000);
    expect(frameTimes(0, 500)).toEqual([]);
  });

  it("offers half a second first and tells encoders a whole frame rate", () => {
    expect(FRAME_MS[0]).toBe(500);
    expect(encoderFps(250)).toBe(4);
    expect(encoderFps(2000)).toBe(1);
    expect(bitRate(500)).toBe(4_000_000);
    expect(bitRate(2000)).toBe(1_000_000);
  });

  it("makes video sizes H.264 encoders take, in the shape most photos have", () => {
    for (const s of ["square", "portrait", "landscape"] as const) {
      const { w, h } = animSize(s);
      expect(w % 16).toBe(0); expect(h % 16).toBe(0);
      expect(Math.max(w, h)).toBeLessThanOrEqual(1280);
    }
    expect(shapeFor([1.5, 1.33, 0.75])).toBe("landscape");
    expect(shapeFor([0.75, 0.66, 1.5])).toBe("portrait");
    expect(shapeFor([1.5, 0.75])).toBe("square");
    expect(shapeFor([])).toBe("square");
  });
});

describe("which photos qualify", () => {
  it("takes readable photos only, never from the trash", () => {
    expect(canUse(photo(1))).toBe(true);
    expect(canUse(photo(1, {}, { kind: "video" }))).toBe(false);
    expect(canUse(photo(1, {}, { trashed_at: 5 }))).toBe(false);
    expect(canUse(photo(1, {}, { broken: true }))).toBe(false);
    expect(canUse(photo(1, {}, { stale: true }))).toBe(false);
    expect(canUse(photo(1, {}, { itemKey: undefined }))).toBe(false);
    expect(canUse(photo(1, {}, { has_thumb: false, has_preview: false }))).toBe(false);
    expect(canUse(photo(1, {}, { share: {} }))).toBe(false);
    expect(canUse(photo(1, {}, { src: {} }))).toBe(false);
    expect(canUse({ ...photo(1), meta: undefined })).toBe(false);
  });

  it("counts within the limits", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => photo(i + 1));
    expect(refusal(many(1), "collage")).toBe("few");
    expect(refusal(many(2), "collage")).toBe(null);
    expect(refusal(many(9), "collage")).toBe(null);
    expect(refusal(many(10), "collage")).toBe("many");
    expect(refusal(many(30), "animation")).toBe(null);
    expect(refusal(many(31), "animation")).toBe("many");
    expect(refusal([photo(1), photo(2, {}, { trashed_at: 1 })], "collage")).toBe("unusable");
  });

  it("keeps anything made from the locked folder in the locked folder", () => {
    expect(resultLocked([photo(1), photo(2)])).toBe(false);
    expect(resultLocked([photo(1), photo(2, { locked: true })])).toBe(true);
    expect(resultLocked([photo(1, { locked: "true" })])).toBe(false);
  });
});

describe("the new item's metadata", () => {
  const zurich = { lat: 47.3769, lon: 8.5417 }, near = { lat: 47.38, lon: 8.545 }, bern = { lat: 46.948, lon: 7.4474 };

  it("measures distances", () => {
    expect(metres(zurich, zurich)).toBe(0);
    expect(metres(zurich, near)).toBeLessThan(1000);
    expect(metres(zurich, bern)).toBeGreaterThan(90_000);
    expect(metres(zurich, bern)).toBeLessThan(100_000);
  });

  it("takes the newest source's date and the ids in order", () => {
    const src = [photo(3), photo(9), photo(5)];
    expect(newest(src)?.id).toBe(ID(9));
    const f = createdFields("collage", src, true);
    expect(f.capture_ts).toBe(9000);
    expect(f.created).toEqual({ kind: "collage", from: [ID(3), ID(9), ID(5)] });
    expect(f.gps_read).toBe(true);
    expect(f.gps).toBeUndefined();
    expect(f.locked).toBeUndefined();
  });

  it("keeps a place only when every source shares it and places are kept", () => {
    const same = [photo(1, { gps: zurich }), photo(2, { gps: near })];
    expect(sharedPlace(same)).toEqual(near); // the newest one's
    expect(createdFields("animation", same, true).gps).toEqual(near);
    expect(createdFields("animation", same, false).gps).toBeUndefined();
    expect(sharedPlace([photo(1, { gps: zurich }), photo(2, { gps: bern })])).toBeUndefined();
    expect(sharedPlace([photo(1, { gps: zurich }), photo(2)])).toBeUndefined();
    expect(sharedPlace([photo(1, { gps: { lat: 999, lon: 0 } }), photo(2, { gps: { lat: 999, lon: 0 } })])).toBeUndefined();
  });

  it("goes into the locked folder when any source is there", () => {
    expect(createdFields("collage", [photo(1), photo(2, { locked: true })], true).locked).toBe(true);
  });

  it("lays the fields over the file's own metadata, never archived, no camera", () => {
    const file = { name: "Collage 2026-12-27.jpg", mime: "image/jpeg", size: 10, lastModified: 77, capture_ts: 77, width: 3000, height: 3000, gps: zurich, archived: true as const, make: "x", sha256: "a".repeat(64) };
    const f = createdFields("collage", [photo(1, { locked: true }), photo(2)], false);
    const m = withCreated(file, f);
    expect(m).toEqual({ name: "Collage 2026-12-27.jpg", mime: "image/jpeg", size: 10, lastModified: 77, capture_ts: 2000, width: 3000, height: 3000, sha256: "a".repeat(64), gps_read: true, created: f.created, locked: true });
    // without any usable date among the sources, the file's own stays
    const none = withCreated(file, createdFields("collage", [{ id: ID(1), meta: {} } as Candidate], false));
    expect(none.capture_ts).toBe(77);
  });

  it("names the file after the day it was made", () => {
    const d = new Date(2026, 11, 27, 15, 0).getTime();
    expect(resultName("collage", d, "jpg")).toBe("Collage 2026-12-27.jpg");
    expect(resultName("animation", d, "mp4")).toBe("Animation 2026-12-27.mp4");
  });

  it("checks a note read from any device", () => {
    expect(normCreated({ kind: "collage", from: [ID(1), "nope", 5, ID(2)] })).toEqual({ kind: "collage", from: [ID(1), ID(2)] });
    expect(normCreated({ kind: "slideshow", from: [] })).toBeUndefined();
    expect(normCreated({ kind: "collage" })).toBeUndefined();
    expect(normCreated([])).toBeUndefined();
    expect(normCreated({ kind: "animation", from: Array.from({ length: 50 }, (_, i) => ID(i)) })!.from).toHaveLength(30);
    const m = normCreatedIn({ name: "a", created: "x" } as Record<string, unknown>);
    expect("created" in m).toBe(false);
    expect(normCreatedIn({ name: "a" })).toEqual({ name: "a" });
    expect(loops({ created: { kind: "animation", from: [] } })).toBe(true);
    expect(loops({ created: { kind: "collage", from: [] } })).toBe(false);
    expect(loops(undefined)).toBe(false);
  });
});
