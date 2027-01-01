// Where an item's files are on the server: the library's, or a shared album's for a photo seen through it
// (docs/SHARING.md section 3.4). A shared one's ids are checked: nothing else goes into that path.
const ID = /^[0-9a-f]{32}$/;
/** An item id as the server makes them (32 lowercase hex): checked when a record is decrypted, before it goes anywhere. */
export const isItemId = (id: unknown): id is string => typeof id === "string" && ID.test(id);

export function itemBase(it: { id: string; share?: { id: string } }): string {
  if (!it.share) return `/api/items/${it.id}`; // the library's, as before
  if (!ID.test(it.id) || !ID.test(it.share.id)) throw new Error("bad item id");
  return `/api/shares/${it.share.id}/items/${it.id}`;
}
