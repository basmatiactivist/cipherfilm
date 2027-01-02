import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coalesce, type Topic } from "./live";

describe("coalesce", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("runs once for a burst, with everything it named", async () => {
    const runs: Topic[][] = [];
    const c = coalesce(async (w) => { runs.push([...w].sort()); }, { delay: 300, gap: 1500 });
    c.ping(["items"]); c.ping(["albums"]); c.ping(["items"]);
    await vi.advanceTimersByTimeAsync(299);
    expect(runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toEqual([["albums", "items"]]);
  });

  it("never runs twice at once, and leaves the gap between runs", async () => {
    let busy = 0, most = 0;
    const at: number[] = [];
    const c = coalesce(async () => { busy++; most = Math.max(most, busy); at.push(Date.now()); await new Promise((r) => setTimeout(r, 1000)); busy--; }, { delay: 100, gap: 1500 });
    const t0 = Date.now();
    c.ping(["items"]);
    await vi.advanceTimersByTimeAsync(200); // running now
    c.ping(["trash"]); c.ping(["items"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(most).toBe(1);
    expect(at.map((t) => t - t0)).toEqual([100, 100 + 1000 + 2000]); // the run took 1 s: twice that, more than the gap
  });

  it("stops", async () => {
    const run = vi.fn(async () => {});
    const c = coalesce(run);
    c.ping(["items"]);
    c.stop();
    c.ping(["items"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();
  });
});
