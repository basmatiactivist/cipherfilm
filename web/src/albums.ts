import { api } from "./api";
import { getSodium, b64 } from "./crypto/sodium";
import { encryptAlbumName } from "./crypto/item";
import { mem } from "./state";
import { inBatches } from "./items";
import type { Page } from "./shared/sync";
import { albumList, albumPath as sharedPath, MAX_NAME, type Album, type RawAlbum } from "./shared/albums";
import { randomHex } from "./shared/ids";

export type { Album };

const need = () => {
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  return mem.masterKey;
};
const albumPath = (id: string, item?: string) => sharedPath(id, item, "This album couldn't be found.");

const albumOrder = (a: Album, b: Album) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const albums = albumList({
  get: (p) => api<Page & { albums?: RawAlbum[] }>("GET", p),
  sodium: getSodium, master: need, order: albumOrder, unreadable: () => "Unreadable album",
});

/** Drops the album list and its cursor: the next load is a whole one. */
export const forgetAlbums = () => albums.forget();
export const loadAlbums = (): Promise<Album[]> => albums.load();

export async function createAlbum(name: string): Promise<Album> {
  const s = await getSodium();
  const id = randomHex(16);
  const clean = name.trim().slice(0, MAX_NAME);
  await api("POST", "/api/albums", { id, name_enc: b64(s, encryptAlbumName(s, clean, need(), id)) });
  return { id, name: clean, itemIds: [], created_at: Math.floor(Date.now() / 1000) };
}

export async function renameAlbum(id: string, name: string): Promise<string> {
  const s = await getSodium();
  const clean = name.trim().slice(0, MAX_NAME);
  await api("PATCH", albumPath(id), { name_enc: b64(s, encryptAlbumName(s, clean, need(), id)) });
  return clean;
}

export const deleteAlbum = async (id: string) => api("DELETE", albumPath(id));
export const addToAlbum = async (id: string, itemIds: string[]) => { const path = `${albumPath(id)}/items`; return inBatches(itemIds, (part) => api("PUT", path, { item_ids: part })); };
export const removeFromAlbum = async (id: string, itemId: string) => api("DELETE", albumPath(id, itemId));
