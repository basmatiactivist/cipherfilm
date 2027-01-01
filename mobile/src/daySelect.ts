// Selecting a whole day of the timeline at once (Gallery.tsx): the day's check selects all of its photos, or none.

/** Selecting a day: all of its photos, or none of them when all are selected already. */
export function toggleDay(selected: Set<string>, ids: string[]): Set<string> {
  const all = ids.every((id) => selected.has(id));
  const n = new Set(selected);
  for (const id of ids) all ? n.delete(id) : n.add(id);
  return n;
}
export const dayState = (selected: Set<string>, ids: string[]): "none" | "some" | "all" => {
  let k = 0;
  for (const id of ids) if (selected.has(id)) k++;
  return k === 0 ? "none" : k === ids.length ? "all" : "some";
};
