// Which way "Add to album" takes photos of one's own library into an album and its share (docs/SHARING.md).
import type { Share } from "./shares";

/** Where "Add to album" puts photos (the grid's and the viewer's, the same everywhere): an album not shared goes the
 *  plain way; the owner's own shared album asks first (places, originals) and then takes them into the album and its
 *  share together; an album shared with this account goes only into the share (it isn't one of this account's albums).
 *  A frozen or view-only share takes nothing: the owner's album still does, the plain way. */
export function albumAddPath(sh: Share | undefined): "album" | "both" | "share" {
  if (!sh || sh.problem || !sh.canAdd) return "album";
  return sh.state === "owner" ? "both" : "share";
}
