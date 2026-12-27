import { describe, expect, it, vi } from "vitest";

// the app's files, in memory
const files = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-file-system", () => {
  const pathOf = (p: unknown) => (typeof p === "string" ? p : (p as { uri: string }).uri);
  class Directory {
    uri: string;
    constructor(parent: unknown, name: string) { this.uri = `${pathOf(parent)}/${name}`; }
    get exists() { return [...files.keys()].some((k) => k.startsWith(this.uri + "/")); }
    create() {}
    delete() { for (const k of [...files.keys()]) if (k.startsWith(this.uri + "/")) files.delete(k); }
  }
  class File {
    uri: string;
    constructor(parent: unknown, name: string) { this.uri = `${pathOf(parent)}/${name}`; }
    get exists() { return files.has(this.uri); }
    async text() { return files.get(this.uri)!; }
    async write(v: string) { files.set(this.uri, v); }
  }
  return { Directory, File, Paths: { document: "/doc", cache: "/cache" } };
});
vi.mock("expo-asset", () => ({ Asset: { fromModule: () => ({}) } }));
// the phone: whole library readable; what Android reads of each file, by its uri
const phone = vi.hoisted(() => ({ media: [] as unknown[], info: new Map<string, unknown>(), read: [] as string[] }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: {
  backupState: () => ({ media: "full" }), mediaLocationAllowed: () => true,
  phoneMedia: async () => phone.media, mediaInfo: async (uri: string) => { phone.read.push(uri); return phone.info.get(uri) ?? {}; },
  readRange: async () => new Uint8Array(0),
} }));
const puts = vi.hoisted(() => [] as { path: string; body: { meta_enc: string } }[]);
vi.mock("./api", () => ({ newSignIn: () => {}, api: async (method: string, path: string, body: { meta_enc: string }) => { if (method === "PUT") puts.push({ path, body }); return {}; } }));
const lib = vi.hoisted(() => ({ items: [] as unknown[] }));
const acct = vi.hoisted(() => ({ me: { user: { id: "u1", email: "a@x.org" }, wrapped_privkey: "" }, master: new Uint8Array(32), wipes: [] as ((how: string) => void)[] }));
vi.mock("./session", () => ({ session: () => ({ me: acct.me, masterKey: acct.master }), onOwnSignOut: () => {}, onWipe: (f: (how: string) => void) => { acct.wipes.push(f); }, onSignOut: () => {} }));
vi.mock("./libraryStore", () => ({ libraryItems: () => lib.items, refreshLibrary: async () => {} }));

const { datedByUpload, undated, redate } = await import("./redate");
const { noteOwnUpload } = await import("./ownUploads");
const { getSodium, b64 } = await import("@crypto/sodium");
const { decryptMeta, newItemKey, unwrapAnyItemKey } = await import("@crypto/item");
const { sealItemKey } = await import("@crypto/v2fixture");
const { seal, LABEL } = await import("@crypto/wrap");
type Item = Parameters<typeof undated>[0][number];

const UPLOADED = Date.UTC(2026, 11, 27, 8, 0, 0), SAVED = Date.UTC(2023, 8, 14, 9, 30, 0);
const meta = (name: string, size: number, extra: object = {}) => ({ name, mime: "image/jpeg", size, lastModified: UPLOADED, capture_ts: UPLOADED, ...extra });
const item = (id: string, name: string, size: number, extra: Partial<Item> = {}): Item => ({
  id, kind: "image", size, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, itemKey: new Uint8Array(32), meta: meta(name, size), ...extra,
});
const media = (id: number, name: string, size: number) => ({ id, uri: `content://media/external/images/media/${id}`, name, size, mime: "image/jpeg", bucket: "b", folder: "Download", taken: 1 });

describe("setting the date of uploads dated by the upload", () => {
  it("knows an upload's date from the file's own: only capture_ts equal to the upload time (lastModified), never edited", () => {
    expect(datedByUpload(meta("a.jpg", 1))).toBe(true);
    expect(datedByUpload(meta("a.jpg", 1, { capture_ts: SAVED }))).toBe(false); // the file's (or the phone's) date
    expect(datedByUpload(meta("a.jpg", 1, { orig: { capture_ts: 5 } }))).toBe(false); // the person set this date
    expect(datedByUpload(meta("a.jpg", 1, { orig: { gps: null } }))).toBe(true); // only the place was changed
    expect(datedByUpload(meta("a.jpg", 1, { capture_ts: 0, lastModified: 0 }))).toBe(false);
    expect(datedByUpload(undefined)).toBe(false);
  });

  it("looks only at this phone's own finished photos and videos dated by their upload, not looked at before", () => {
    const items = [
      item("a", "a.jpg", 10),
      item("b", "b.jpg", 10, { meta: meta("b.jpg", 10, { capture_ts: SAVED }) }),
      item("c", "c.jpg", 10, { broken: true }),
      item("d", "d.jpg", 10, { trashed_at: 5 }),
      item("e", "e.pdf", 10, { kind: "other" }),
      item("f", "f.mp4", 10, { kind: "video" }),
      item("g", "g.jpg", 10),
      item("s", "s.jpg", 10, { stale: true }),
    ];
    const own = new Set(items.map((i) => i.id));
    expect(undated(items, new Set(["g"]), own).map((i) => i.id)).toEqual(["a", "f"]);
    own.delete("a");
    expect(undated(items, new Set(["g"]), own).map((i) => i.id)).toEqual(["f"]);
  });

  it("sets the phone's date once, only on this phone's own uploads, never where nothing knows better", async () => {
    const s = await getSodium();
    const pair = s.crypto_box_keypair();
    const kp = { pk: pair.publicKey, sk: pair.privateKey };
    acct.me.wrapped_privkey = b64(s, seal(s, kp.sk, acct.master, LABEL.privkey, "a@x.org"));
    const id = (n: number) => n.toString(16).padStart(32, "0");
    const sealed = async (n: number, name: string, size: number, own: boolean, extra: Partial<Item> = {}) => {
      const key = newItemKey(s);
      const wrapped = b64(s, sealItemKey(s, key, kp.pk, id(n)));
      if (own) await noteOwnUpload("u1", id(n), wrapped);
      return { item: item(id(n), name, size, { itemKey: unwrapAnyItemKey(s, s.from_base64(wrapped, s.base64_variants.URLSAFE_NO_PADDING), new Uint8Array(32), () => kp, id(n)), wrapped, ...extra }), key };
    };
    const saved = await sealed(1, "saved.jpg", 100, true); // backed up from this phone, no EXIF date: the saved date
    const planted = await sealed(2, "other.jpg", 200, false); // added by someone else, naming a file on this phone
    const fromFile = await sealed(3, "IMG_3.jpg", 300, true, { meta: meta("IMG_3.jpg", 300, { capture_ts: Date.UTC(2020, 0, 1) }) });
    const unknown = await sealed(4, "x.jpg", 400, true); // the phone knows nothing either
    const edited = await sealed(5, "y.jpg", 500, true, { meta: meta("y.jpg", 500, { orig: { capture_ts: 7 } }) });
    lib.items = [saved.item, planted.item, fromFile.item, unknown.item, edited.item];
    phone.media = [media(1, "saved.jpg", 100), media(2, "other.jpg", 200), media(3, "IMG_3.jpg", 300), media(4, "x.jpg", 400), media(5, "y.jpg", 500)];
    for (const n of [1, 2, 3, 5]) phone.info.set(`content://media/external/images/media/${n}`, { exif: {}, phone: { modified: SAVED, added: UPLOADED - 1000 } });
    // after the upload: a file can't have been saved then, so this is no better date
    phone.info.set("content://media/external/images/media/4", { exif: {}, phone: { modified: UPLOADED + 5 * 86_400_000 } });

    expect(await redate({ force: true })).toBe(1);
    expect(puts.map((p) => p.path)).toEqual([`/api/items/${id(1)}/meta`]);
    const m = decryptMeta<{ capture_ts: number; lastModified: number; name: string }>(s, s.from_base64(puts[0].body.meta_enc, s.base64_variants.URLSAFE_NO_PADDING), saved.key, id(1));
    expect(m).toMatchObject({ capture_ts: SAVED, lastModified: UPLOADED, name: "saved.jpg" });
    // the planted item's and the edited item's files were never read
    expect(phone.read.sort()).toEqual(["content://media/external/images/media/1", "content://media/external/images/media/4"]);

    // once: the next run (even forced) looks at nothing again, and without force not at all in this unlock
    phone.read.length = 0;
    expect(await redate({ force: true })).toBe(0);
    expect(phone.read).toEqual([]);
    expect(await redate()).toBe(0);
    expect(puts).toHaveLength(1);
  });
});
