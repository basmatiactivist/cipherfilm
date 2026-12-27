// The one row of memory cards at the top of the library (web: memories/ui.tsx, Android: MemoryRow.tsx): which cards it
// shows and in which order. The parts come from the existing rules: On this day (memories.ts), custom reviews
// (custom.ts), trips (trips.ts) and year recaps (recap.ts); this only puts them in one row. Shared through @memories.
import { highlights, type RecapItem } from "./recap";
import { captured, counts } from "./trips";

/** At most this many trips in the row, the newest; the others stay under Albums. */
export const ROW_TRIPS = 6;

export type RowEntry<M, R, Tr, Y> =
  | { kind: "memory"; key: string; v: M }
  | { kind: "review"; key: string; v: R }
  | { kind: "trip"; key: string; v: Tr }
  | { kind: "year"; key: string; v: Y };

/**
 * The cards in order: On this day first (1 year ago, then 2 …, as given), then the reviews that are due, the newest
 * trips (null while the place names load: none yet), the other reviews, and the year recaps (newest first, as given).
 * Empty when there is nothing: then the row isn't shown.
 */
export function composeRow<M extends { year: number }, R extends { key: string; due: boolean }, Tr extends { key: string }, Y extends { year: number }>(p: {
  memories: readonly M[]; reviews: readonly R[]; trips: readonly Tr[] | null; years: readonly Y[]; maxTrips?: number;
}): RowEntry<M, R, Tr, Y>[] {
  const out: RowEntry<M, R, Tr, Y>[] = [];
  for (const m of p.memories) out.push({ kind: "memory", key: `m${m.year}`, v: m });
  for (const r of p.reviews) if (r.due) out.push({ kind: "review", key: `r${r.key}`, v: r });
  for (const t of (p.trips ?? []).slice(0, p.maxTrips ?? ROW_TRIPS)) out.push({ kind: "trip", key: `t${t.key}`, v: t });
  for (const r of p.reviews) if (!r.due) out.push({ kind: "review", key: `r${r.key}`, v: r });
  for (const y of p.years) out.push({ kind: "year", key: `y${y.year}`, v: y });
  return out;
}

export interface YearCard<T> { year: number; cover: T; count: number }

/** A card per recap year: its cover (a favorite if there is one, else a highlight) and how many items it has. Years
 *  with nothing to show are left out. */
export function yearCards<T extends RecapItem>(items: readonly T[], years: readonly number[]): YearCard<T>[] {
  const byYear = new Map<number, T[]>();
  for (const it of items) {
    if (!counts(it)) continue;
    const y = new Date(captured(it)).getFullYear();
    (byYear.get(y) ?? byYear.set(y, []).get(y)!).push(it);
  }
  const out: YearCard<T>[] = [];
  for (const year of years) {
    const list = byYear.get(year) ?? [];
    const favs = list.filter((i) => i.favorite);
    const cover = highlights(favs.length ? favs : list, 1)[0] ?? list[0];
    if (cover) out.push({ year, cover, count: list.length });
  }
  return out;
}

/** A trip's cover: its best photo (recap.ts highlights), else its first item. */
export const tripCover = <T extends RecapItem>(items: readonly T[]): T | undefined => highlights(items, 1)[0] ?? items[0];
