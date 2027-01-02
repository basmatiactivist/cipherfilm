import { describe, expect, it } from "vitest";

// The simplified screens, read from the source as the other layout tests do (no React Native runtime here).
declare global { interface ImportMeta { glob(pattern: string[], o: { query: "?raw"; import: "default"; eager: true }): Record<string, string> } }
const files = import.meta.glob(["./**/*.tsx"], { query: "?raw", import: "default", eager: true });
const src = (path: string) => { const s = files[path]; if (!s) throw new Error(`no ${path}`); return s; };

describe("Admin: the disk's free space only under Storage", () => {
  it("leaves the disk out of Server and keeps it in Storage", () => {
    expect(src("./app/admin/server.tsx")).not.toMatch(/disk_free_bytes/);
    expect(src("./app/admin/storage.tsx")).toMatch(/disk_free_bytes/);
  });
});

describe("one Share, one Add to album", () => {
  it("has no second share path (Share by link…, Add to shared album…) in the viewer or the grid", () => {
    for (const f of ["./app/photo/[id].tsx", "./viewer/Page.tsx", "./viewer/Info.tsx", "./Gallery.tsx", "./ShareFromViewer.tsx"]) {
      expect(src(f)).not.toMatch(/Share by link…|Add to shared album…|SharedAlbumPicker/);
    }
  });
  it("adds to albums through the one path in the grid and the viewer", () => {
    for (const f of ["./app/photo/[id].tsx", "./Gallery.tsx"]) {
      expect(src(f)).toMatch(/useAddToAlbum\(/);
      expect(src(f)).not.toMatch(/addToAlbum\(/);
    }
  });
  it("names People and links once on an album, and the owner's shared album hands over to the shared album's screen", () => {
    const album = src("./app/album/[id].tsx");
    expect(album).not.toMatch(/People and links/);
    expect(album).toMatch(/router\.replace\(\{ pathname: "\/shared\/\[id\]"/);
  });
  it("asks the video-place question in the same dialog, never as a second step", () => {
    expect(src("./ShareAddDialog.tsx")).not.toMatch(/setStep|"ask"\)/);
  });
});

describe("photos go into a share only as the person selects them on screen", () => {
  it("shows each photo in the add dialog, all selected, and plans only those still selected", () => {
    const dlg = src("./ShareAddDialog.tsx");
    expect(dlg).toMatch(/<PickGrid items=\{choosable\} picked=\{picked\} onPicked=\{setPicked\}/);
    expect(dlg).toMatch(/planAdd\(chosen, places/);
    expect(dlg).not.toMatch(/planAdd\(items, places/);
    // a change of the list while shown keeps what was left out and selects nothing new; all only when it opens
    const hook = dlg.slice(dlg.indexOf("export function usePicked("), dlg.indexOf("export function ShareAddDialog("));
    expect(hook).toMatch(/setPicked\(\(prev\) => keepPicked\(prev, choosable\.map\(\(i\) => i\.id\)\)\)/);
    expect(hook).not.toMatch(/setPicked\(new Set\(choosable/);
    expect(dlg).toMatch(/if \(visible\) \{[^}]*setPicked\(new Set\(choosable\.map/);
  });
  it("offers an album's photos as the server lists them only through albumPhotos (archived ones left out)", () => {
    expect(src("./app/shared/[id].tsx")).toMatch(/const notShared = useMemo\(\(\) => \(album && list \? albumPhotos\(album\.itemIds, lib \?\? \[\], inShare\)/);
    expect(src("./app/shared/people.tsx")).toMatch(/const albumItems = useMemo\(\(\) => \(album && items \? albumPhotos\(album\.itemIds, items\)/);
    for (const f of ["./app/shared/[id].tsx", "./app/shared/people.tsx"]) expect(src(f)).not.toMatch(/filter\(\(i\) => album\.itemIds\.includes\(i\.id\)|new Set\(album\.itemIds\)/);
  });
});

describe("one Passkeys page", () => {
  it("lists the account's passkeys once, in Account, and Two-step sign-in only points to it", () => {
    expect(src("./app/account.tsx")).not.toMatch(/t\("Sign in with passkey"\)/);
    const two = src("./app/two-step.tsx");
    expect(two).not.toMatch(/pk\.add\(|pk\.remove\(/);
    expect(two).toMatch(/router\.push\("\/signin-passkeys"\)/);
  });
  it("asks what a new passkey is for, and keeps the proof for every second-step change", () => {
    const p = src("./app/signin-passkeys.tsx");
    expect(p).toMatch(/What is it for\?/);
    expect(p).toMatch(/const proving = adding \|\| alsoStep \|\| \(removing && goes !== "signin"\)/);
  });
});

describe("asked once, said once", () => {
  it("offers removing uploaded photos from the phone only when asked, never after every upload", () => {
    expect(src("./app/share.tsx")).not.toMatch(/from === "picker" && removable/);
  });
  it("lets Android's own confirmation be the only one in Free up space", () => {
    expect(src("./app/free-space.tsx")).not.toMatch(/setAsking/);
  });
  it("has one help entry in search", () => {
    expect(src("./app/search.tsx")).not.toMatch(/t\("Search tips"\)/);
  });
  it("keeps the rare actions under More: Save to phone leaves the library's selection bar and the viewer's bottom bar", () => {
    expect(src("./Gallery.tsx").match(/<Action icon="download"/g)).toHaveLength(2); // shared album and locked folder
    expect(src("./app/photo/[id].tsx").match(/<Action icon="download"/g)).toHaveLength(1); // locked folder only
  });
});
