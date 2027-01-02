import { describe, expect, it } from "vitest";

// One Share entry everywhere, read from the source (the tests run without a DOM): an album, the viewer and the selection
// each have one "Share" that opens one dialog with both ways (people or a shared album, and links); the steps behind
// them stay the ones they were (the places question before anything is shared, the album's links).
const files = import.meta.glob<string>(["../library.tsx", "../library/albums.tsx", "../lightbox.tsx", "./ui.tsx", "./sharedlg.tsx", "./links.tsx"], { query: "?raw", import: "default", eager: true });
const library = files["../library.tsx"];
const libraryAlbums = files["../library/albums.tsx"];
const lightbox = files["../lightbox.tsx"];
const ui = files["./ui.tsx"];
const dlg = files["./sharedlg.tsx"];
const links = files["./links.tsx"];
const between = (s: string, a: string, b: string) => { const i = s.indexOf(a); expect(i, a).toBeGreaterThan(-1); const j = s.indexOf(b, i); expect(j, b).toBeGreaterThan(i); return s.slice(i, j); };

describe("one Share", () => {
  it("leaves no separate share-by-link or add-to-shared-album entries", () => {
    for (const src of [library, libraryAlbums, lightbox, ui]) {
      expect(src).not.toContain('"Share by link…"');
      expect(src).not.toContain('"Add to shared album…"');
      expect(src).not.toContain("ShareAlbumButton");
      expect(src).not.toContain("ShareTargetDialog");
    }
    expect(links).not.toContain("export function LinksDialog(");
  });

  it("gives an album one Share button, which opens the album's Share dialog", () => {
    const head = between(libraryAlbums, "function AlbumHeader(", "\n}\n");
    expect(head.match(/<button[^>]*>.*?<\/button>/g)!.filter((b) => b.includes("Share")).length).toBe(1);
    expect(head).toContain('onClick={p.onShare}><Icon name="share" size={18} />Share…</button>');
    // the album's context menu: the same
    expect(between(library, 'if (ctx.kind === "album") {', "const ids = ")).toContain('{ label: "Share…", icon: "share", run: () => shareAlbum(al) }');
    // a shared one opens its page with its Share dialog, one not shared yet the dialog of both ways
    const share = between(library, "const shareAlbum = (al: Album) => {", "};");
    expect(share).toContain('if (ownShare(al.id)) { setInviteNext(al.id); go({ n: "shared", id: al.id }); return; }');
    expect(share).toContain("setShareAlbumFor(al)");
    // only with the library loaded: sharing adds the album's photos
    expect(share.indexOf("if (!items)")).toBeLessThan(share.indexOf("setShareAlbumFor(al)"));
  });

  it("asks about places before an album with photos is shared to invite people", () => {
    const invite = between(library, "const inviteToAlbum = (al: Album) =>", "\n  });");
    expect(invite).toContain("if (inAlbum.length) { setShareOwn({ album: al, items: inAlbum }); return; }");
    expect(invite).toContain("setInviteNext(sh.id)");
    // setShareOwn is the AddDialog of sharing (places off by default, videos with a place asked about)
    expect(between(library, "{shareOwn && (", ")}")).toContain("<AddDialog share={{ id: shareOwn.album.id, name: shareOwn.album.name } as Share} items={shareOwn.items} sharing");
  });

  it("offers both ways in the album's dialog, titled as a shared album's", () => {
    const album = between(dlg, "export function ShareAlbumDialog(", "\n}\n");
    expect(album).toContain("title={`Share “${p.album.name}”`}");
    expect(album).toContain("Invite people…");
    expect(album).toContain("const invite = sharingOn();");
    expect(album).toContain("<AlbumLinksPanel album={p.album} items={p.items} />");
    // a shared album's owner: the people panel, with the invite form and the links, under the same title
    const people = between(ui, "export function PeoplePanel(", "\n}\n");
    expect(people).toContain('share.kind === "album" ? `Share “${share.name}”` : "People"');
    expect(people).toContain("<InviteForm share={share}");
    expect(people).toContain("<AlbumLinksPanel album={{ id: share.id, name: share.name }}");
    expect(between(ui, "export function SharedAlbum(", "\n}\n")).toContain('{owner ? (partner ? "People" : "Share…") : "Who\'s in it"}');
  });

  it("gives photos one Share: a shared album or a link", () => {
    const photos = between(dlg, "export function SharePhotosDialog(", "\n}\n");
    expect(photos).toContain("<ShareTargets shares={p.shares} albums={p.albums}");
    expect(photos).toContain("<SelectionLinkPanel items={p.items} />");
    // the viewer: one button straight to the dialog, no menu in between, never for someone else's photo
    expect(lightbox).toContain("const shareable = !!p.onShare && !it.broken && !it.theirs;");
    expect(lightbox).toContain('aria-label="Share" aria-haspopup="dialog"');
    expect(library).toContain('onShare={view.n === "trash" || view.n === "locked" || !sharingOn() ? undefined : (it) => setSharePhotos([it])}');
    // the selection's More: the same dialog
    expect(between(library, '{selMore && selectMode && libraryView', "]} />}")).toContain('{ label: "Share…", icon: "share", run: () => setSharePhotos(pickedItems()) }');
    // albums only where they can go: sharing on, and a shared album that takes them or an own album to share
    expect(library).toContain("albums={sharingOn() && (addTargets(shares).length || albums.some((a) => !ownShare(a.id))) ? albums : false}");
  });
});

// The album's list of photos comes from the server unauthenticated: photos go into a share only as the person selects
// them on screen, and archived ones are never offered from it.
describe("photos are shared only as selected on screen", () => {
  it("shows each photo in AddDialog, all selected, and plans only those still selected", () => {
    const add = between(ui, "export function AddDialog(", "\n}\n");
    expect(add).toContain("usePicked(p.items)");
    expect(add).toContain("<PickPhotos items={choosable} picked={picked} onPicked={setPicked}");
    expect(add).toContain("planAdd(chosen, places, videos)");
    expect(add).not.toContain("planAdd(p.items");
    // a change of the list (a refresh, a live update) keeps what was left out and selects nothing new
    const hook = between(ui, "export function usePicked(", "\n}\n");
    expect(hook).toContain("setPicked((prev) => keepPicked(prev, choosable.map((i) => i.id)))");
    expect(hook.match(/setPicked\(new Set\(choosable/g)).toBeNull();
  });

  it("offers an own album's photos as the server lists them only through albumPhotos", () => {
    expect(between(library, "const inviteToAlbum = (al: Album) =>", "\n  });")).toContain("const inAlbum = albumPhotos(al.itemIds, items);");
    expect(between(library, "const shareOwnAlbum = async", "\n  };")).toContain("albumPhotos(al?.itemIds ?? [], items ?? [])");
    expect(library).toContain("items={albumPhotos(shareAlbumFor.itemIds, items ?? [])}");
    expect(library).not.toContain("shareAlbumFor.itemIds.includes");
  });

  it("shows an album's photos before its first link shares it, and links only those selected", () => {
    const form = between(links, "function NewLinkForm(", "\n}\n");
    expect(form).toContain('const first = p.target.kind === "album" && p.target.items.length > 0;');
    expect(form).toContain("<PickPhotos items={pick.choosable} picked={pick.picked} onPicked={pick.setPicked}");
    expect(form).toContain("createAlbumLink(target.album, first ? pick.chosen : [], o, setBusy)");
  });
});
