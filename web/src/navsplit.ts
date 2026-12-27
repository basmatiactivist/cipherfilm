// The phone's bottom bar (library.tsx): room for four destinations and More. Which four is decided by how often
// people go there (rank, lowest first) among the ones shown; the rest go to the More sheet. The bar keeps the
// sidebar's order, so the same places stay in the same sequence on every screen size.

export interface NavEntry { key: string; rank: number }

/** The entries for the bar and for the More sheet, each in the given (sidebar) order. With five or fewer there is no
 *  More: everything fits. */
export function splitNav<T extends NavEntry>(entries: T[], slots = 4): { bar: T[]; more: T[] } {
  if (entries.length <= slots + 1) return { bar: entries, more: [] };
  const keep = new Set([...entries].sort((a, b) => a.rank - b.rank).slice(0, slots).map((e) => e.key));
  return { bar: entries.filter((e) => keep.has(e.key)), more: entries.filter((e) => !keep.has(e.key)) };
}

/** The page shown when it is one of More's: More then wears the current state and says where you are. */
export function currentInMore<T extends NavEntry & { current: boolean }>(more: T[]): T | undefined {
  return more.find((e) => e.current);
}
