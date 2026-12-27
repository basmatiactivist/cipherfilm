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
    for (const f of ["./app/photo/[id].tsx", "./Gallery.tsx", "./ShareFromViewer.tsx"]) {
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
