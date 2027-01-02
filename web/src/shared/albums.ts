// Albums, the parts both apps share (web/src/albums.ts, mobile/src/albums.ts: @shared/albums): names encrypted under
// the master key and bound to the album id, the ids that may go into a request path, and the album list kept current
// with ?since like the library (sync.ts): after the whole list, a change asks the server only for the albums that
// changed (each whole) and those deleted, and decrypts only their names. The list's names are decrypted, so each app
// drops it at every lock and sign-out, and it goes when the master key it was made with is no longer the one in use.
import { unb64, type Sodium } from "../crypto/sodium";
import { decryptAlbumName } from "../crypto/item";
import { isHexId } from "./ids";
import { ListSync, type Page } from "./sync";

export interface Album { id: string; name: string; itemIds: string[]; created_at: number; broken?: boolean }
export interface RawAlbum { id: string; name_enc: string; created_at: number; item_ids: string[] }

/** The longest album name kept (longer ones are cut). */
export const MAX_NAME = 100;
/** The most items one request adds to an album (server/albums.go). */
export const ALBUM_BATCH = 500;

/** The request path of an album (or one of its items): only ids as the server makes them go in; anything else (say
 *  from a link) throws `notFound`. */
export function albumPath(id: string, item: string | undefined, notFound: string): string {
  if (!isHexId(id) || (item !== undefined && !isHexId(item))) throw new Error(notFound);
  return item === undefined ? `/api/albums/${id}` : `/api/albums/${id}/items/${item}`;
}

/** The names decrypted; an album whose name doesn't open is kept, named `unreadable` and marked broken. */
export function decryptAlbums(s: Sodium, master: Uint8Array, raw: RawAlbum[], unreadable: string): Album[] {
  return raw.map((a) => {
    try {
      return { id: a.id, name: decryptAlbumName(s, unb64(s, a.name_enc), master, a.id), itemIds: a.item_ids, created_at: a.created_at };
    } catch {
      return { id: a.id, name: unreadable, itemIds: a.item_ids, created_at: a.created_at, broken: true };
    }
  });
}

export interface AlbumListOptions {
  get: (path: string) => Promise<Page & { albums?: RawAlbum[] }>;
  sodium: () => Promise<Sodium>;
  /** the master key; throws while the library is locked */
  master: () => Uint8Array;
  order: (a: Album, b: Album) => number;
  unreadable: () => string;
  endless?: () => string;
}

/** The album list of one app. */
export function albumList(o: AlbumListOptions) {
  let sodium: Sodium | undefined;
  let listKey: Uint8Array | null = null;
  const list = new ListSync<Album>({
    path: "/api/albums",
    // the server's answers name the list "albums"; ListSync reads "items"
    get: async (p) => { const r = await o.get(p); return { ...r, items: r.albums ?? [] }; },
    decrypt: (raw) => decryptAlbums(sodium!, o.master(), raw as RawAlbum[], o.unreadable()),
    order: o.order,
    endless: o.endless,
  });
  return {
    /** Drops the list and its cursor: the next load is a whole one. */
    forget() { list.forget(); listKey = null; },
    async load(): Promise<Album[]> {
      sodium = await o.sodium();
      const master = o.master();
      if (listKey !== master) { list.forget(); listKey = master; }
      return [...(await list.load()).items];
    },
  };
}
