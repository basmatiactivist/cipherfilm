// Where an item's files come from (docs/SHARING.md §7.2 point 4). The grid, the viewer, the video player, downloads
// and the Service Worker's key hand-off work on an Item and ask its source for the addresses: the account's own
// library (as always), a shared album (shares.ts: the item key opened with the album's share key, the shared copy of
// the metadata, the files under /api/shares/<id>/items), or a share link (WP5: /api/link/items with its own token, no
// cookies). The item key and metadata are on the Item itself; the source only says where its bytes are and how they
// are fetched.
import { getBytes, postForBytes } from "./api";

export interface ItemSource {
  /** Names the source in the in-memory and stored image caches: "" for the library, "s:<share id>" for a share. */
  key: string;
  /** The item's files are at `${files}/${id}/thumb`, `/preview` and `/segments/<n>`. */
  files: string;
  /** Many thumbnails in one request (POST {item_ids}), as POST /api/items/thumbs. */
  thumbs: string;
  /** How the bytes are fetched; the account's session by default. A link page passes its own (its token, no cookies). */
  get?: (path: string) => Promise<Uint8Array>;
  post?: (path: string, body: unknown) => Promise<Uint8Array>;
  /** The encrypted thumbnails and previews may be kept in the browser's Cache Storage (not for a link: it keeps nothing). */
  keep: boolean;
  /** What the Service Worker is told for videos and big downloads: the base path of the files (it checks it). */
  sw: string;
}

export const LIBRARY: ItemSource = { key: "", files: "/api/items", thumbs: "/api/items/thumbs", keep: true, sw: "/api/items" };

const ID = /^[0-9a-f]{32}$/;

/** The source of a shared album's photos (shares.ts). */
export function shareSource(shareId: string): ItemSource {
  if (!ID.test(shareId)) throw new Error("bad share id");
  const files = `/api/shares/${shareId}/items`;
  return { key: `s:${shareId}`, files, thumbs: `/api/shares/${shareId}/thumbs`, keep: true, sw: files };
}

export { SW_BASE } from "./swbase";

export const srcOf = (it: { src?: ItemSource }): ItemSource => it.src ?? LIBRARY;
export const fetchFile = (src: ItemSource, path: string): Promise<Uint8Array> => (src.get ?? getBytes)(path);
export const fetchThumbs = (src: ItemSource, ids: string[]): Promise<Uint8Array> => (src.post ?? postForBytes)(src.thumbs, { item_ids: ids });
