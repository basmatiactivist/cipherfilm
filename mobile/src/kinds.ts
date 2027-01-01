// Showing only photos or only videos on a gallery screen (Photos, Favorites; KindFilter.tsx). Plain logic, no React:
// the grid, its day checks and "Select all" get the filtered list, so a selection is always about what is seen.
// The kind is the item's own, from its decrypted metadata (library.ts kindOf), never the server's plain kind.

export type KindFilter = "all" | "image" | "video";
export const KIND_FILTERS: readonly KindFilter[] = ["all", "image", "video"];

interface Kinded { kind: "image" | "video" | "other"; broken?: boolean }

/** What a screen shows under a filter. All is the list itself (the same array); Photos and Videos only items of that
 *  kind whose metadata opened, so a broken or unverified item (kind "other" until then) and any other file show under
 *  All only. A motion photo's or Live Photo's video is not in the list (motionParts.ts): its photo counts as a photo. */
export function byKind<T extends Kinded>(items: T[], f: KindFilter): T[];
export function byKind<T extends Kinded>(items: T[] | null, f: KindFilter): T[] | null;
export function byKind<T extends Kinded>(items: T[] | null, f: KindFilter): T[] | null {
  if (!items || f === "all") return items;
  return items.filter((i) => i.kind === f && !i.broken);
}

/** The screens that remember their filter. */
export type KindScreen = "library" | "favorites";

// Remembered per screen while the app runs, a lock included, and cleared at sign-out (KindFilter.tsx); not across
// restarts: a filter found on again days later would look like missing photos.
let chosen = new Map<KindScreen, KindFilter>();
export const kindFor = (screen: KindScreen): KindFilter => chosen.get(screen) ?? "all";
export function rememberKind(screen: KindScreen, f: KindFilter) {
  chosen = new Map(chosen);
  if (f === "all") chosen.delete(screen); else chosen.set(screen, f);
}
export const forgetKinds = () => { chosen = new Map(); };
