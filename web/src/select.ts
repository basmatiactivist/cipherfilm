/** Selection helpers of the photo grid: a day at once, a range from the last pick, the next selection after a toggle. */

/** The ids between `from` and `to` in `order`, both included; empty when either is missing. */
export function rangeIds(order: readonly string[], from: string | null | undefined, to: string): string[] {
  if (!from) return [];
  const a = order.indexOf(from), b = order.indexOf(to);
  if (a < 0 || b < 0) return [];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** Selects every id of a day, or, when all of them are selected already, none of them. */
export function toggleGroup(selected: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const n = new Set(selected);
  if (ids.length && ids.every((id) => n.has(id))) for (const id of ids) n.delete(id);
  else for (const id of ids) n.add(id);
  return n;
}

/** How much of a day is selected: drives its heading's check. */
export function groupState(selected: ReadonlySet<string>, ids: readonly string[]): "none" | "some" | "all" {
  let k = 0;
  for (const id of ids) if (selected.has(id)) k++;
  return k === 0 ? "none" : k === ids.length ? "all" : "some";
}
