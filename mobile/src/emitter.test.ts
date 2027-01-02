import { describe, expect, it } from "vitest";
import { emitter, signal } from "./emitter";

describe("the stores' listeners", () => {
  it("tells every listener until it is removed", () => {
    const e = emitter();
    let a = 0, b = 0;
    const offA = e.subscribe(() => a++);
    e.subscribe(() => b++);
    e.emit();
    offA();
    e.emit();
    expect([a, b]).toEqual([1, 2]);
  });

  it("a signal keeps its value and tells its listeners when set", () => {
    const s = signal(1);
    const seen: number[] = [];
    s.subscribe(() => seen.push(s.get()));
    s.set(2);
    s.set(3);
    expect(s.get()).toBe(3);
    expect(seen).toEqual([2, 3]);
  });
});
