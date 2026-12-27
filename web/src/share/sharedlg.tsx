// The one Share dialog (docs/SHARING.md §3.4, §4): for an own album that isn't shared yet, invite people or make a link;
// for photos (the viewer's Share, the selection's Share…), add them to a shared album or make a link. A shared album's
// owner gets the same two ways in its PeoplePanel (share/ui.tsx), titled the same. Every step behind these choices is
// the one it was before: the places and videos question (AddDialog), sharing the album first, the links' expiry and
// password. Loaded lazily by the library.
import type { Item } from "../items";
import { Icon } from "../icons";
import type { Share } from "../shares";
import { AlbumLinksPanel, SelectionLinkPanel } from "./links";
import { Dialog, ShareTargets, sharingHere, sharingOn } from "./ui";

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** The Share dialog of an own album not shared yet: who sees it (only the owner so far), invite people (the album is
 *  shared first, after the question about places), and its links. */
export function ShareAlbumDialog(p: { album: { id: string; name: string }; items: Item[]; onInvite: () => void; onClose: () => void }) {
  const invite = sharingOn();
  return (
    <Dialog title={`Share “${p.album.name}”`} icon="share" cols onClose={p.onClose}>
      <div class="sharecols">
        <section class="colmain" aria-label="People in this album">
          <h3><Icon name="users" size={18} />People</h3>
          <p class="small">{invite ? "Only you see this album so far. People you invite see it on this server, encrypted for them." : sharingHere() ? "Only you see this album. Sharing with people is turned off on this server." : "Only you see this album."}</p>
        </section>
        <section class="colside" aria-label="Invite and links">
          {invite && (
            <>
              <h3><Icon name="user" size={18} />Invite someone</h3>
              <p class="small">{p.items.length ? `The album and its ${plural(p.items.length, "photo")} are shared first (you choose whether places go with them), then you choose whom to invite.` : "The album is shared first, then you choose whom to invite."}</p>
              <div class="row"><button class="btn" onClick={p.onInvite}><Icon name="user" size={18} />Invite people…</button></div>
            </>
          )}
          <AlbumLinksPanel album={p.album} items={p.items} />
        </section>
      </div>
    </Dialog>
  );
}

/** The Share dialog of photos: into a shared album (or an own album that is then shared), or a link of their own.
 *  `albums` false: no album to add them to here (sharing off, or none that takes them); then only the link. */
export function SharePhotosDialog(p: { items: Item[]; shares: Share[] | null; albums: { id: string; name: string }[] | false; onShared: (s: Share) => void; onAlbum: (a: { id: string; name: string }) => void; onClose: () => void }) {
  const n = p.items.length;
  const title = n === 1 ? (p.items[0].kind === "video" ? "Share this video" : "Share this photo") : `Share ${plural(n, "photo")}`;
  const link = <SelectionLinkPanel items={p.items} />;
  return (
    <Dialog title={title} icon="share" cols={!!p.albums} onClose={p.onClose}>
      {p.albums ? (
        <div class="sharecols">
          <section class="colmain" aria-label="Add to a shared album">
            <h3><Icon name="users" size={18} />Add to a shared album</h3>
            <ShareTargets shares={p.shares} albums={p.albums} onShared={p.onShared} onAlbum={p.onAlbum} />
          </section>
          <section class="colside" aria-label="Share by link">{link}</section>
        </div>
      ) : link}
    </Dialog>
  );
}
