// Albums as the web app keeps them: names encrypted under the master key, bound to the album id.
import { getSodium, b64 } from "@crypto/sodium";
import { encryptAlbumName } from "@crypto/item";
import { albumList, albumPath as sharedPath, ALBUM_BATCH, MAX_NAME, type Album as SharedAlbum, type RawAlbum } from "@shared/albums";
import { isHexId } from "@shared/ids";
import type { Page } from "@shared/sync";
import { api } from "./api";
import { onWipe, session } from "./session";
import { t } from "./i18n";

/** Album and item ids as the server makes and accepts them; nothing else goes into a request path. */
export const isAlbumId = isHexId;
const albumPath = (id: string, item?: string) => sharedPath(id, item, t("This album couldn't be found."));

/** created_at: absent on an album made on this phone until the list loads again */
export interface Album extends Omit<SharedAlbum, "created_at"> { created_at?: number }

const need = () => {
  const k = session().masterKey;
  if (!k) throw new Error(t("Unlock your library first."));
  return k;
};

const albumOrder = (a: Album, b: Album) => (a.created_at ?? 0) - (b.created_at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const albums = albumList({
  get: (p) => api<Page & { albums?: RawAlbum[] }>("GET", p),
  sodium: getSodium, master: need, order: albumOrder,
  unreadable: () => t("Unreadable album"), endless: () => t("The server's list doesn't end."),
});

/** Drops the album list and its cursor: the next load is a whole one. */
export function forgetAlbumList() { albums.forget(); }
onWipe(() => forgetAlbumList());

export const loadAlbums = (): Promise<Album[]> => albums.load();

export async function createAlbum(name: string): Promise<Album> {
  const s = await getSodium();
  const id = s.to_hex(s.randombytes_buf(16));
  const clean = name.trim().slice(0, MAX_NAME);
  await api("POST", "/api/albums", { id, name_enc: b64(s, encryptAlbumName(s, clean, need(), id)) });
  return { id, name: clean, itemIds: [] };
}

/** The server takes at most ALBUM_BATCH items per request. */
export async function addToAlbum(id: string, itemIds: string[]) {
  const path = `${albumPath(id)}/items`;
  for (let i = 0; i < itemIds.length; i += ALBUM_BATCH) await api("PUT", path, { item_ids: itemIds.slice(i, i + ALBUM_BATCH) });
}

export async function renameAlbum(id: string, name: string): Promise<string> {
  const path = albumPath(id);
  const s = await getSodium();
  const clean = name.trim().slice(0, MAX_NAME);
  await api("PATCH", path, { name_enc: b64(s, encryptAlbumName(s, clean, need(), id)) });
  return clean;
}

/** Removes the album only; its photos stay in the library. */
export const deleteAlbum = async (id: string) => api("DELETE", albumPath(id));

export async function removeFromAlbum(id: string, itemIds: string[]) {
  const paths = itemIds.map((item) => albumPath(id, item));
  for (const p of paths) await api("DELETE", p);
}
