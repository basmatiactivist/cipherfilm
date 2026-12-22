import { beforeEach, describe, expect, it, vi } from "vitest";

// Saving a turn or crop while the server holds a request and the library locks: a lock zeroes the item key in place,
// so nothing more may be encrypted with it (whatever is sealed with zeros anyone can open), and nothing is written.
// The pictures, files, the server and the session are stand-ins; edit.ts and unlock.ts are the real ones.
const st = vi.hoisted(() => ({
  master: new Uint8Array(32).fill(1) as Uint8Array | null,
  wipes: [] as (() => void)[],
  sent: [] as string[],
  sealed: [] as { kind: string; key: number[] }[],
  metaWritten: 0,
  onPut: null as ((path: string) => void) | null,
}));
vi.mock("expo-file-system", () => {
  class File { uri: string; constructor(...p: unknown[]) { this.uri = p.map((x) => (typeof x === "string" ? x : (x as { uri?: string }).uri ?? "")).join("/"); }
    exists = true; create() {} write() {} delete() {} async bytes() { return new Uint8Array([9, 9, 9]); } }
  class Directory { uri = "/d"; exists = true; create() {} delete() {} }
  return { File, Directory, Paths: {} };
});
vi.mock("expo-image-manipulator", () => {
  const ctx = { rotate: () => ctx, crop: () => ctx, resize: () => ctx, renderAsync: async () => ({ saveAsync: async () => ({ uri: "/d/out.jpg" }) }) };
  return { ImageManipulator: { manipulate: () => ctx }, SaveFormat: { JPEG: "jpeg" } };
});
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: { jpeg: async () => ({ bytes: new Uint8Array(4), width: 100, height: 80 }) } }));
vi.mock("./api", () => ({
  ApiError: class extends Error {},
  putBytes: async (path: string) => { st.sent.push(path.split("/").pop()!); st.onPut?.(path); },
}));
vi.mock("@crypto/item", () => ({
  encryptThumb: (_s: unknown, _b: unknown, key: Uint8Array) => { st.sealed.push({ kind: "thumb", key: [...key] }); return new Uint8Array(1); },
  encryptPreview: (_s: unknown, _b: unknown, key: Uint8Array) => { st.sealed.push({ kind: "preview", key: [...key] }); return new Uint8Array(1); },
}));
vi.mock("./session", () => ({
  session: () => ({ me: st.master ? { user: { id: "alice" } } : { user: { id: "alice" } }, masterKey: st.master }),
  onWipe: (f: () => void) => { st.wipes.push(f); },
}));
vi.mock("./library", () => ({
  forgetPictures: () => {}, NOT_OWNED: () => "not owned", ownedHere: async () => true,
  writable: (it: { itemKey?: Uint8Array; meta?: object }) => !!it.itemKey && !!it.meta,
  writeMeta: async (_it: unknown, _m: unknown, u: { check: (...k: unknown[]) => void }) => { u.check(); st.metaWritten++; },
}));
vi.mock("./outbox", () => ({ decryptTo: async () => ({}), OUT: () => ({}), safeName: (s: string) => s, sweepLater: () => {} }));
vi.mock("./upload", () => ({ THUMB_PX: 640, PREVIEW_PX: 2048 }));

const { saveEdit } = await import("./edit");
await import("./unlock");

/** What a lock does: every wipe handler, the item keys and the master key zeroed in place. */
function lock(itemKey: Uint8Array) {
  st.wipes.forEach((f) => f());
  itemKey.fill(0);
  st.master!.fill(0);
  st.master = null;
}

const item = () => ({
  id: "a".repeat(32), kind: "image" as const, size: 10, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, favorite: false,
  itemKey: new Uint8Array(32).fill(7), meta: { name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 1, mv: 1 },
});
const opened = { dir: { uri: "/d" }, orig: { uri: "/d/orig" }, n: 0 } as never;

describe("an edit saved while the library locks", () => {
  beforeEach(() => {
    Object.assign(st, { master: new Uint8Array(32).fill(1), sent: [], sealed: [], metaWritten: 0, onPut: null });
  });

  it("saves the pictures and the metadata when nothing locks", async () => {
    const it = item();
    await saveEdit(it as never, { ...it.meta, edit: { rot: 90 } } as never, undefined, opened);
    expect(st.sent).toEqual(["thumb", "preview"]);
    expect(st.sealed.every((x) => x.key.some((b) => b !== 0))).toBe(true);
    expect(st.metaWritten).toBe(1);
  });

  it("locked while the thumbnail is on its way: the preview is never encrypted with the zeroed key, nor sent", async () => {
    const it = item();
    st.onPut = () => { st.onPut = null; lock(it.itemKey); };
    await expect(saveEdit(it as never, { ...it.meta, edit: { rot: 90 } } as never, undefined, opened)).rejects.toThrow("Unlock your library first.");
    expect(st.sent).toEqual(["thumb"]);
    expect(st.sealed.map((x) => x.kind)).toEqual(["thumb"]);
    expect(st.metaWritten).toBe(0);
  });

  it("locked and unlocked again meanwhile: still nothing sealed with the old item's zeroed key", async () => {
    const it = item();
    st.onPut = () => { st.onPut = null; lock(it.itemKey); st.master = new Uint8Array(32).fill(2); };
    await expect(saveEdit(it as never, { ...it.meta, edit: { rot: 90 } } as never, undefined, opened)).rejects.toThrow("Unlock your library first.");
    expect(st.sealed.map((x) => x.kind)).toEqual(["thumb"]);
    expect(st.sealed.some((x) => x.key.every((b) => b === 0))).toBe(false);
    expect(st.metaWritten).toBe(0);
  });
});
