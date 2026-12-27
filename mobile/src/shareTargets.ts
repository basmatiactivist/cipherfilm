// Share from the photo viewer (docs/SHARING.md): which shared albums a photo of one's own library can go into. The
// rules that already exist decide: one's own shared albums, and those joined with the right to add; never a view-only
// one, an invitation not accepted, a share that didn't check out, or a frozen one (canAdd is false then).
import type { Share } from "./shares";

export const addTargets = (shares: Share[] | null | undefined): Share[] =>
  (shares ?? []).filter((s) => s.kind === "album" && !s.problem && s.canAdd && (s.state === "owner" || s.state === "joined"))
    .sort((a, b) => a.name.localeCompare(b.name));

/** One's own albums that aren't shared yet: they can be shared from the viewer (the whole album). */
export const unsharedAlbums = <A extends { id: string; name: string; broken?: boolean }>(albums: A[] | null | undefined, shares: Share[] | null | undefined): A[] => {
  const shared = new Set((shares ?? []).map((s) => s.id));
  return (albums ?? []).filter((a) => !a.broken && !shared.has(a.id)).sort((a, b) => a.name.localeCompare(b.name));
};

/** Whether a shared album's photos (as loaded) hold this photo already: then the viewer has nothing to add. A photo
 *  added from one's library keeps its id in the shared album. */
export const holdsAlready = (inside: { id: string }[] | null | undefined, id: string): boolean => !!inside?.some((i) => i.id === id);
