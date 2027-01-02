import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A backup run uploads only into the account it was turned on for, and only to its server, and never moves the app's
// own server. Real backup, upload, api and session code; the server, the phone's storage and native modules are stand-ins.
const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (k: string) => store.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { store.set(k, v); },
  deleteItemAsync: async (k: string) => { store.delete(k); },
  canUseBiometricAuthentication: () => false,
}));
// files in memory, by path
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
vi.mock("expo-background-task", () => ({ registerTaskAsync: async () => {}, unregisterTaskAsync: async () => {}, BackgroundTaskResult: { Success: 1, Failed: 2 } }));
vi.mock("expo-task-manager", () => ({ defineTask: () => {} }));
vi.mock("react-native", () => ({ Platform: { constants: { Model: "Test" } }, AppState: { currentState: "active" } }));
// which runs asked for the foreground service, and which build this is (Google Play or GitHub)
const held = vi.hoisted(() => ({ runs: [] as string[], play: false }));
vi.mock("./keepAlive", () => ({ keepRunning: (h: string) => { held.runs.push(h); return false; }, letGo: () => {}, onlyHolder: () => false }));
vi.mock("./store", () => ({ isPlayBuild: () => held.play }));
// search indexing of uploaded files: noted in the server's log, to see when it happens
vi.mock("./search/background", () => ({ indexUploaded: async (_s: unknown, id: string) => { srv.log.push(`index ${id.slice(-2)}`); }, rememberUploaded: async () => {}, runBackgroundIndex: async () => 0 }));
vi.mock("./search/settings", () => ({ loadSettings: async () => ({ enabled: false, background: false }), forgetSettings: () => {} }));
// sign-in without Argon2: the proof and the master key are fixed stand-ins
vi.mock("@crypto/account", () => ({
  normEmail: (e: string) => e.trim().toLowerCase(),
  loginProof: async () => ({ auth: "proof", kek: new Uint8Array(32) }),
  loginProofs: async () => ({ auth: "proof", kek: new Uint8Array(32), raise: null }),
  unlockMasterKey: () => new Uint8Array(32).fill(1),
}));
// what the notification showed: [title, text, ongoing]
const notes = vi.hoisted(() => [] as [string, string, boolean][]);
// three 10-byte photos in one folder, MediaStore ids 1..3 (reset before each test)
const media = vi.hoisted(() => [] as { id: number; uri: string; name: string; size: number; mime: string }[]);
// a file's bytes, by uri, when a test gives them (else zeros)
const contents = vi.hoisted(() => new Map<string, Uint8Array>());
// files whose reads longer than this fail (by uri)
const unreadable = vi.hoisted(() => new Map<string, number>());
// what the phone's network is like, over the defaults below (roaming tests), and what watchNewMedia was told
const device = vi.hoisted(() => ({} as Record<string, unknown>));
const watched = vi.hoisted(() => [] as [boolean, boolean | undefined][]);
vi.mock("../modules/cf-native/src/CfNativeModule", () => {
  return {
    default: {
      backupState: () => ({ media: "all", online: true, unmetered: true, charging: true, ...device }),
      countFolderAfter: async (_b: string, after: number) => media.filter((m) => m.id > after).length,
      folderMedia: async (_b: string, after: number, n: number) => media.filter((m) => m.id > after).slice(0, n),
      readRange: async (u: string, o: number, len: number) => {
        if (len > (unreadable.get(u) ?? Infinity)) throw new Error("ERR_SHORT_READ");
        return contents.get(u)?.slice(o, o + len) ?? new Uint8Array(len);
      },
      jpeg: async () => null,
      mediaInfo: async () => ({}),
      backupNotify: (title: string, text: string, _p: number, ongoing: boolean) => { notes.push([title, text, ongoing]); }, backupNotifyCancel: () => {}, retryBackupSoon: () => {}, watchNewMedia: (on: boolean, notRoaming?: boolean) => { watched.push([on, notRoaming]); },
      keepRunningLost: () => false, clearCookies: () => {},
    },
  };
});

const KDF = vi.hoisted(() => ({ alg: "argon2id13", v: 1, ops: 2, mem: 64 * 1024 * 1024, salt: "AAAAAAAAAAAAAAAAAAAAAA" }));

// The server(s): one cookie jar, as on the phone. A sign-in replaces the session cookie.
const srv = vi.hoisted(() => ({
  cookie: "", // whose session the cookie holds
  alive: new Set<string>(), // sessions the server still accepts
  log: [] as string[],
  hook: (_method: string, _path: string, _who: string): Response | void | Promise<Response | void> => {},
  items: 0,
  wraps: [] as string[], // the wrapped item keys sent with finalize
  fins: [] as { id: string; wrapped: string; meta: string }[], // every finalize, in order
  kem: true, // the server knows version 3: its bundle has kem_pubkey
}));
vi.mock("expo/fetch", () => ({
  fetch: async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const method = init.method ?? "GET";
    const u = new URL(url);
    const path = u.pathname;
    const json = (status: number, v: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers });
    const who = srv.alive.has(srv.cookie) ? srv.cookie : "";
    const hooked = await srv.hook(method, path, who);
    if (hooked) return hooked;
    if (path === "/api/setup/status") return json(200, {});
    if (path === "/api/auth/params") { srv.log.push(`${u.origin} params`); return json(200, KDF); }
    if (path === "/api/auth/login") {
      const user = JSON.parse(init.body!).email.split("@")[0];
      srv.log.push(`${u.origin} login ${user}`);
      srv.cookie = user; srv.alive.add(user);
      return json(200, me(user));
    }
    if (!who) return json(401, { error: "signed out" });
    if (path === "/api/me") return json(200, me(who));
    if (method === "POST" && path === "/api/items") { srv.items++; const id = srv.items.toString(16).padStart(32, "0"); srv.log.push(`create ${id.slice(-2)} as ${who}`); return json(200, { id }); }
    const fin = path.match(/^\/api\/items\/0*([0-9a-f]+)\/finalize$/);
    if (fin) {
      srv.log.push(`finalize ${fin[1].padStart(2, "0")} as ${who}`);
      const b = JSON.parse(init.body!);
      srv.wraps.push(b.wrapped_item_key);
      srv.fins.push({ id: path.split("/")[3], wrapped: b.wrapped_item_key, meta: b.meta_enc });
      return json(200, {});
    }
    return json(200, {});
  },
}));
const me = (user: string) => ({ user: { id: user, email: `${user}@x.test`, role: "user" }, csrf: `csrf-${user}`, kdf: KDF, wrapped_master_pw: "", wrapped_privkey: "", pubkey: "", ...(srv.kem ? { kem_pubkey: "" } : {}) });

async function load() {
  vi.resetModules();
  const session = await import("./session");
  const backup = await import("./backup");
  const api = await import("./api");
  const { getSodium, b64 } = await import("@crypto/sodium");
  const s = await getSodium();
  const pubkey = b64(s, s.crypto_box_keypair().publicKey);
  const { kemKeyPair } = await import("@crypto/sealed");
  KEM_PK = b64(s, kemKeyPair(s, new Uint8Array(32).fill(5)).pk);
  return { session, backup, api, pubkey };
}
/** The X-Wing key the backup has pinned (crypto/sealed3.ts): every 2.15+ app pins one at unlock. */
let KEM_PK = "";

const SERVER = "https://a.test";
const photos = (n: number) => Array.from({ length: n }, (_, k) => ({ id: k + 1, uri: `content://m/${k + 1}`, name: `IMG_${k + 1}.jpg`, size: 10, mime: "image/jpeg" }));
const config = (pubkey: string, server = SERVER) => ({ enabled: true, server, userId: "alice", email: "alice@x.test", pubkey, kemPubkey: KEM_PK as string | undefined, wifiOnly: false, chargingOnly: false, includeExisting: true, folders: { cam: { name: "Camera", after: 0 } } });

describe("automatic backup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store.clear(); files.clear();
    store.set("cf.server", SERVER);
    Object.assign(srv, { cookie: "alice", alive: new Set(["alice"]), log: [], hook: () => {}, items: 0, wraps: [], fins: [], kem: true });
    contents.clear();
    notes.length = 0;
    media.splice(0, media.length, ...photos(3));
  });
  afterEach(() => { vi.useRealTimers(); });

  it("stops when the session ends and another account signs in while it waits for the server", async () => {
    const { session, backup, api, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    // the second file gets a busy server; while the run waits, alice's session ends and bob signs in
    srv.hook = (method, path) => (method === "POST" && path === "/api/items" && srv.items === 1 ? (srv.items++, new Response("{}", { status: 503 })) : undefined);
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(srv.log).toContain("finalize 01 as alice");
    srv.alive.delete("alice");
    await api.api("GET", "/api/items").catch(() => {}); // the app sees the session end
    expect(session.session().phase).toBe("signedOut");
    await session.login("bob@x.test", "pw");
    await vi.advanceTimersByTimeAsync(200_000);
    await run;
    expect(srv.log.filter((l) => l.endsWith("as bob"))).toEqual([]);
    const c = await backup.loadConfig();
    expect(c!.folders.cam.after).toBe(1); // only the file that reached alice's library counts as backed up
  });

  it("checks the account again after a wait, even when the app saw no change", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    srv.hook = (method, path) => {
      if (method === "POST" && path === "/api/items" && srv.items === 1) {
        srv.items++;
        srv.cookie = "bob"; srv.alive.add("bob"); // the cookie now holds another account's session
        return new Response("{}", { status: 503 });
      }
    };
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(200_000);
    await run;
    // files 1 and 3 were under way beside it and went to bob's session; none is counted, and no file starts after
    expect(srv.log.filter((l) => l.startsWith("create") && l.endsWith("as bob"))).toEqual(["create 03 as bob"]);
    expect(srv.log.filter((l) => l.startsWith("finalize") && l.endsWith("as alice"))).toEqual([]);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(0);
    const st = await backup.loadStatus();
    expect(st.uploaded).toBe(0);
    expect(st.problem).toMatch(/another account/);
  });

  it("with nothing waiting, a run doesn't ask the server, so a server that is down is no problem then", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig({ ...config(pubkey), folders: { cam: { name: "Camera", after: 3 } } });
    let asked = 0;
    srv.hook = () => { asked++; throw new TypeError("fetch failed"); };
    const run = backup.runBackup("background");
    await vi.advanceTimersByTimeAsync(200_000);
    await run;
    expect(asked).toBe(0);
    expect((await backup.loadStatus()).problem).toBeUndefined();
  });

  it("seals new item keys only with version 3, to the pinned X-Wing key; without one, paused with the reason, never version 2", async () => {
    const { session, backup } = await load();
    const { getSodium, b64, unb64 } = await import("@crypto/sodium");
    const { kemKeyPair } = await import("@crypto/sealed");
    const s = await getSodium();
    const x = s.crypto_box_keypair();
    const kem = kemKeyPair(s, new Uint8Array(32).fill(5));
    await session.start();
    // turned on by a version before version 3 (no X-Wing key pinned): nothing is uploaded until the next unlock pins it
    await backup.saveConfig({ ...config(b64(s, x.publicKey)), kemPubkey: undefined });
    media.splice(0, media.length, ...photos(1));
    let run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(srv.wraps).toEqual([]);
    expect(srv.log.filter((l) => l.startsWith("create") || l.startsWith("finalize"))).toEqual([]);
    expect((await backup.loadStatus()).problem).toBe("Open Cipherfilm and unlock it once to finish setting up the newer encryption. Backup is paused until then.");
    // the next unlock pinned the X-Wing key (postQuantum.ts): version 3, which the X-Wing pair opens
    await backup.saveConfig({ ...config(b64(s, x.publicKey)), kemPubkey: b64(s, kem.pk), folders: { cam: { name: "Camera", after: 0 } } });
    run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(srv.wraps).toHaveLength(1);
    const w = unb64(s, srv.wraps[0]);
    expect([w[0], w.length]).toEqual([3, 1209]);
    const { openSealedItemKeyV3 } = await import("@crypto/item");
    expect(openSealedItemKeyV3(s, w, kem, "1".padStart(32, "0")).length).toBe(32);
    expect((await backup.loadStatus()).problem).toBeUndefined();
    // the server's /api/me drops kem_pubkey (one that wants version 2 again, or rolled back): nothing is uploaded,
    // the backup says why, and the pin stays
    srv.kem = false;
    await backup.saveConfig({ ...config(b64(s, x.publicKey)), kemPubkey: b64(s, kem.pk), folders: { cam: { name: "Camera", after: 0 } } });
    media.splice(0, media.length, ...photos(2).slice(1));
    srv.log = [];
    run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(srv.wraps).toHaveLength(1);
    expect(srv.log.filter((l) => l.startsWith("create") || l.startsWith("finalize"))).toEqual([]);
    expect((await backup.loadStatus()).problem).toBe("The server doesn't support the newer encryption. Backup is paused until it does.");
    expect((await backup.loadConfig())!.kemPubkey).toBe(b64(s, kem.pk));
  });

  it("with a server from before version 3 and nothing pinned: paused, never version 2", async () => {
    const { session, backup } = await load();
    const { getSodium, b64 } = await import("@crypto/sodium");
    const s = await getSodium();
    srv.kem = false;
    await session.start();
    await backup.saveConfig({ ...config(b64(s, s.crypto_box_keypair().publicKey)), kemPubkey: undefined });
    media.splice(0, media.length, ...photos(1));
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(srv.wraps).toEqual([]);
    expect((await backup.loadStatus()).problem).toBe("The server doesn't support the newer encryption. Backup is paused until it does.");
  });

  it("an empty file (0 bytes) is skipped at once and named, and the files after it are backed up", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media[0].size = 0;
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    const st = await backup.loadStatus();
    expect(st.skipped).toEqual([{ name: "IMG_1.jpg", reason: "The file is empty (0 bytes)." }]);
    expect(st.problem).toBeUndefined();
    expect(srv.log.filter((l) => l.startsWith("create"))).toHaveLength(2); // no empty item in the library
    expect((await backup.loadConfig())!.folders.cam.after).toBe(3);
  });

  it("a file the app keeps dying on is skipped after three runs, and the files after it are backed up", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    // two earlier runs ended (killed or hung) while working on file 1
    files.set("/doc/backup/status.json", JSON.stringify({ running: false, uploaded: 0, skipped: [], failures: { "1": 2 }, attempt: "1" }));
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    const st = await backup.loadStatus();
    expect(st.skipped.map((x) => x.name)).toEqual(["IMG_1.jpg"]);
    expect(st.attempt).toBeUndefined();
    expect((await backup.loadConfig())!.folders.cam.after).toBe(3);
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toEqual(["finalize 01 as alice", "finalize 02 as alice"]); // files 2 and 3
  });

  it("one interrupted run counts as one try, and the file is tried again", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    files.set("/doc/backup/status.json", JSON.stringify({ running: false, uploaded: 0, skipped: [], failures: {}, attempt: "1" }));
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    const st = await backup.loadStatus();
    expect(st.skipped).toEqual([]);
    expect(st.uploaded).toBe(3);
    expect(st.failures).toEqual({});
  });

  it("skips what the backup's own account has, never what another account's library has", async () => {
    const { session, backup, pubkey } = await load();
    const { fingerprint } = await import("./prints");
    await session.start();
    await backup.saveConfig(config(pubkey));
    await backup.rememberLibrary("bob", [{ meta: { name: "IMG_1.jpg", size: 10 } }]);
    expect(files.has("/doc/backup/known.json")).toBe(false);
    // a list written for another account (by an older version) is not used either
    files.set("/doc/backup/known.json", JSON.stringify({ userId: "bob", prints: [await fingerprint("IMG_2.jpg", 10)] }));
    await backup.runBackup("app");
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(3);
    expect(JSON.parse(files.get("/doc/backup/known.json")!).userId).toBe("alice");
  });

  it("the Google Play build holds the foreground service only for Back up now", async () => {
    for (const [play, trigger, holds] of [[true, "app", false], [true, "background", false], [true, "manual", true], [false, "background", true]] as const) {
      const { session, backup, pubkey } = await load();
      await session.start();
      await backup.saveConfig(config(pubkey));
      held.runs = []; held.play = play;
      await backup.runBackup(trigger);
      expect(held.runs.includes("backup"), `${play ? "play" : "github"} ${trigger}`).toBe(holds);
      expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(3); // it backs up either way
      held.play = false;
    }
  });

  it("on Google Play, a file too big for an automatic run waits for Back up now; the rest goes on", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    held.play = true;
    // file 2 takes longer than an automatic run may last (no foreground service there); files 1 and 3 beside it are small
    let slow = true, finals = 0;
    let small!: () => void;
    const others = new Promise<void>((r) => { small = r; });
    srv.hook = async (method, path) => {
      if (path.endsWith("/finalize") && ++finals === 2) small();
      if (slow && method === "PUT" && /\/items\/0+2\/segments\/0$/.test(path)) { await others; vi.setSystemTime(Date.now() + 20 * 60_000); }
    };
    await backup.runBackup("background");
    let st = await backup.loadStatus();
    expect(st.needsYou?.map((w) => w.name)).toEqual(["IMG_2.jpg"]);
    expect(st.failures).toEqual({}); // not counted as a failure: it isn't one
    expect(notes.some(([title]) => title === "A large video is waiting")).toBe(true);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(3);
    // a new photo, and the next automatic run goes past the big one
    media.push({ id: 4, uri: "content://m/4", name: "IMG_4.jpg", size: 10, mime: "image/jpeg" });
    expect(await backup.waitingCount()).toBe(2); // file 4 and the big one
    await backup.runBackup("background");
    expect(srv.log.filter((l) => l.startsWith("finalize")).map((l) => l.split(" ")[1])).toEqual(["01", "03", "04"]); // 02 was the aborted try
    // Back up now uploads it, and skips what is already there
    slow = false;
    await backup.runBackup("manual");
    st = await backup.loadStatus();
    expect(st.needsYou).toBeUndefined();
    expect(srv.log.filter((l) => l.startsWith("finalize")).map((l) => l.split(" ")[1])).toEqual(["01", "03", "04", "05"]);
    expect(await backup.waitingCount()).toBe(0);
    held.play = false;
  });

  it("skips a photo the account's library already has", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    await backup.rememberLibrary("alice", [{ meta: { name: "IMG_1.jpg", size: 10 } }]);
    await backup.runBackup("app");
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toEqual(["finalize 01 as alice", "finalize 02 as alice"]); // files 2 and 3
    expect((await backup.loadConfig())!.folders.cam.after).toBe(3);
    // what it uploaded is noted as this phone's own, with the sealed key it sent (ownUploads.ts)
    expect(Object.keys(JSON.parse(files.get("/doc/own-uploads/alice.json")!).wraps)).toEqual(["1", "2"].map((n) => n.padStart(32, "0")));
  });

  it("says which file the last run stopped on until a run gets past it", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    files.set("/doc/backup/status.json", JSON.stringify({ running: false, uploaded: 0, skipped: [], failures: {}, attempt: "1", current: "IMG_1.jpg" }));
    srv.hook = (_m, path) => (path === "/api/me" ? new Response("{}", { status: 401 }) : undefined);
    await backup.runBackup("app");
    expect((await backup.loadStatus()).stalled).toBe("IMG_1.jpg"); // this run never reached it
    srv.hook = () => {};
    await backup.runBackup("app");
    expect((await backup.loadStatus()).stalled).toBeUndefined();
  });

  it("counts a file as backed up only after it is confirmed it went to the account", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    // the session changes hands right after the run's check, as the first file starts
    srv.hook = (method, path) => {
      if (method === "POST" && path === "/api/items" && !srv.items) { srv.cookie = "bob"; srv.alive.add("bob"); }
    };
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(200_000);
    await run;
    expect(srv.log).toContain("finalize 01 as bob");
    const c = await backup.loadConfig();
    expect(c!.folders.cam.after).toBe(0);
    expect((await backup.loadStatus()).uploaded).toBe(0);
  });

  it("never changes the app's server, and a server it no longer uses gets nothing", async () => {
    const { session, backup, api, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey, "https://old.test"));
    const seen: string[] = [];
    srv.hook = (_m, path) => { seen.push(path); };
    await backup.runBackup("app");
    expect(api.server()).toBe(SERVER);
    expect(seen).toEqual([]);
    expect((await backup.loadConfig())!.enabled).toBe(false);
  });

  // The reported case: backup turned on with "only new", some photos already in the library and others not. The
  // screen said "Everything is backed up" and choosing "also the ones already there" afterwards changed nothing.
  it("says which older photos aren't backed up, and backs them up once asked to", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig({ ...config(pubkey), includeExisting: false, folders: { cam: { name: "Camera", after: 3 } } });
    await backup.rememberLibrary("alice", [{ meta: { name: "IMG_1.jpg", size: 10 } }]);
    expect(await backup.waitingCount()).toBe(0);
    expect(await backup.notBackedUp()).toBe(2); // IMG_2 and IMG_3: not "everything"
    const cur = (await backup.loadConfig())!;
    await backup.saveConfig({ ...cur, includeExisting: true, folders: backup.chooseFolders(cur, ["cam"], true, [{ id: "cam", name: "Camera", newest: 3 }]) });
    expect(await backup.waitingCount()).toBe(3);
    await backup.runBackup("app");
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toEqual(["finalize 01 as alice", "finalize 02 as alice"]); // files 2 and 3 only
    expect(await backup.notBackedUp()).toBe(0);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(3);
  });

  it("applies \"photos already on the phone\" to every chosen folder, and keeps the place of the rest", async () => {
    const { backup } = await load();
    const phone = [{ id: "cam", name: "Camera", newest: 90 }, { id: "shots", name: "Screenshots", newest: 50 }];
    const cur = { ...config("pk"), includeExisting: false, folders: { cam: { name: "Camera", after: 40 } } };
    expect(backup.chooseFolders(cur, ["cam", "shots"], false, phone)).toEqual({ cam: { name: "Camera", after: 40 }, shots: { name: "Screenshots", after: 50 } });
    expect(backup.chooseFolders(cur, ["cam", "shots"], true, phone)).toEqual({ cam: { name: "Camera", after: 0 }, shots: { name: "Screenshots", after: 0 } });
    const all = { ...cur, includeExisting: true, folders: { cam: { name: "Camera", after: 10 } } };
    expect(backup.chooseFolders(all, ["cam"], false, phone)).toEqual({ cam: { name: "Camera", after: 90 } });
  });

  it("a run keeps what the person changed meanwhile: a folder added, backup turned off", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    const edit = (f: (c: ReturnType<typeof config>) => void) => {
      const c = JSON.parse(files.get("/doc/backup/config.json")!);
      f(c);
      files.set("/doc/backup/config.json", JSON.stringify(c));
    };
    media.splice(0, media.length, ...photos(9));
    let finals = 0;
    srv.hook = (_m, path) => {
      if (!path.endsWith("/finalize")) return;
      if (++finals === 1) edit((c) => { (c.folders as Record<string, { name: string; after: number }>).shots = { name: "Screenshots", after: 7 }; });
      if (finals === 2) edit((c) => { c.enabled = false; });
    };
    await backup.runBackup("app");
    const c = (await backup.loadConfig())!;
    expect(c.enabled).toBe(false); // not switched back on by the run
    expect(c.folders.shots).toEqual({ name: "Screenshots", after: 7 });
    expect(c.folders.cam.after).toBe(0); // counted at the run's end, when backup was already off
    // stopped once it was turned off: only the files already under way went on
    expect(srv.log.filter((l) => l.startsWith("finalize")).length).toBeLessThanOrEqual(2 + 3);
    // what went to the library is known, so turning it on again doesn't upload it twice
    expect(JSON.parse(files.get("/doc/backup/known.json")!).prints).toHaveLength(srv.log.filter((l) => l.startsWith("finalize")).length);
  });

  it("shows one notification that follows the run, then one summary, without file names", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    await backup.runBackup("app");
    const ongoing = notes.filter((n) => n[2]);
    expect(ongoing.map((n) => n[0])).toEqual(["Backing up 1 of 3", "Backing up 2 of 3", "Backing up 3 of 3"]);
    // how far, never which file: a notification never names one (notifyText.ts)
    for (const n of ongoing) expect(n[1]).toMatch(/^\d+ % done/);
    expect(JSON.stringify(notes)).not.toMatch(/IMG_/);
    expect(notes.filter((n) => !n[2])).toEqual([["Backup done", "3 photos and videos backed up.", false]]);
  });

  it("counts what it backed up for the free-up-space suggestion, as a number only", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    await backup.runBackup("app");
    const saved = files.get("/doc/free-space-offer.json")!;
    expect(JSON.parse(saved)).toMatchObject({ pending: 3, fresh: 3 });
    expect(saved).not.toMatch(/IMG_|content:/);
    // nothing new: no change
    await backup.runBackup("app");
    expect(JSON.parse(files.get("/doc/free-space-offer.json")!).pending).toBe(3);
  });

  // The reported case: with three files under way the notification said 23, then 20, then 23 again, as each file's
  // progress showed its own number. A file that finishes late must not pull the number back.
  it("the notification's n of m never goes back while files finish out of order", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(10));
    srv.hook = async (method, path) => {
      // the first file's part is slow: the files after it start and finish first
      if (method === "PUT" && /0*1\/segments\/0$/.test(path)) await new Promise((r) => setTimeout(r, 4_000));
    };
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    const titles = notes.filter((n) => n[2]).map((n) => Number(n[0].match(/^Backing up (\d+) of 10$/)![1]));
    expect(titles.length).toBeGreaterThan(1);
    for (let i = 1; i < titles.length; i++) expect(titles[i]).toBeGreaterThanOrEqual(titles[i - 1]);
    expect(titles.at(-1)).toBe(10);
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(10);
    expect(backup.backupProgress()).toBeNull(); // only while a run goes on
  });

  // On a real phone the search model ran between the uploads (a run without the upload service: Google Play's
  // automatic runs) and held up the files under way. It runs once they are done.
  it("indexes the uploaded files for search only after the uploads, each once", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(8));
    await backup.runBackup("app");
    const log = srv.log.filter((l) => l.startsWith("finalize") || l.startsWith("index"));
    const lastFinalize = log.map((l) => l.startsWith("finalize")).lastIndexOf(true);
    const firstIndex = log.findIndex((l) => l.startsWith("index"));
    expect(firstIndex).toBeGreaterThan(lastFinalize);
    expect(log.filter((l) => l.startsWith("index")).sort()).toEqual(log.filter((l) => l.startsWith("finalize")).map((l) => `index ${l.split(" ")[1]}`).sort());
  });

  it("a run with nothing new says when everything was last backed up", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig({ ...config(pubkey), includeExisting: false, folders: { cam: { name: "Camera", after: 3 } } });
    await backup.runBackup("app");
    const st = await backup.loadStatus();
    expect(st.lastDone).toBeDefined();
    expect(st.problem).toBeUndefined();
  });

  it("the summary says what couldn't be backed up, and nothing when nothing happened", async () => {
    const { backup } = await load();
    expect(backup.backupSummary(0, 0, "Waiting for Wi-Fi.")).toBeNull();
    expect(backup.backupSummary(1, 0)).toEqual({ title: "Backup done", text: "1 photo or video backed up." });
    expect(backup.backupSummary(4, 2, "Your storage on the server is full.")).toEqual({ title: "Backup incomplete", text: "4 photos and videos backed up. 2 couldn't be backed up. Stopped. Open Cipherfilm › Backup to see why." });
    // a problem can name a file, or be any error's message: the notification never says it (the Backup screen does)
    expect(JSON.stringify(backup.backupSummary(1, 1, "IMG_2041.jpg: the server didn't answer"))).not.toContain("IMG_2041");
  });

  it("uploads several files at once, and finishes them all", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(10));
    // files between their create and their finalize
    let open = 0, most = 0;
    srv.hook = (method, path) => {
      if (method === "POST" && path === "/api/items") most = Math.max(most, ++open);
      if (path.endsWith("/finalize")) open--;
    };
    await backup.runBackup("app");
    expect(most).toBe(3);
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(10);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(10);
    const st = await backup.loadStatus();
    expect(st.uploaded).toBe(10);
    expect(st.attempt).toBeUndefined();
    expect(notes.filter((n) => !n[2])).toEqual([["Backup done", "10 photos and videos backed up.", false]]);
  });

  it("asks the server whose session it is every few files, not before and after each", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(30));
    let mes = 0;
    srv.hook = (_m, path) => { if (path === "/api/me") mes++; };
    await backup.runBackup("app");
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(30);
    expect(mes).toBe(6); // the run's first check, then one per 6 files (61 when it was twice per file)
  });

  it("still stops, and counts nothing of it, when the session changes hands between two checks", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(30));
    // the cookie silently holds bob's session from the 8th file on
    srv.hook = (method, path) => { if (method === "POST" && path === "/api/items" && srv.items === 7) { srv.cookie = "bob"; srv.alive.add("bob"); } };
    await backup.runBackup("app");
    const st = await backup.loadStatus();
    expect(st.problem).toMatch(/another account/);
    const after = (await backup.loadConfig())!.folders.cam.after;
    // only what a check confirmed in alice's hands: the first 6 files
    expect(after).toBe(6);
    expect(st.uploaded).toBe(6);
    expect(srv.log.filter((l) => l.startsWith("create")).length).toBeLessThan(30); // no new files once it saw bob
  });

  it("never writes a file's name to the system log, also when the run stops on that file", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(3));
    srv.hook = (method, path) => (method === "POST" && path === "/api/items" && srv.items === 1 ? (srv.items++, new Response(JSON.stringify({ error: "bad" }), { status: 400 })) : undefined);
    const logged: string[] = [];
    const spies = (["log", "warn", "error", "info"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); }));
    try {
      await backup.runBackup("app");
    } finally { spies.forEach((x) => x.mockRestore()); }
    expect((await backup.loadStatus()).problem).toMatch(/^IMG_2\.jpg: /); // the Backup screen still says which
    expect(logged.some((l) => l.startsWith("backup (app)"))).toBe(true);
    expect(logged.filter((l) => /IMG_\d/.test(l))).toEqual([]);
  });

  it("a failure in one of the files under way stops the run, and the others still count", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(5));
    // file 2's upload is refused; files 1 and 3 are under way beside it
    srv.hook = (method, path) => (method === "POST" && path === "/api/items" && srv.items === 1 ? (srv.items++, new Response(JSON.stringify({ error: "bad" }), { status: 400 })) : undefined);
    await backup.runBackup("app");
    let st = await backup.loadStatus();
    expect(st.problem).toMatch(/^IMG_2\.jpg: /);
    expect(st.failures).toEqual({ "2": 1 });
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toEqual(["finalize 01 as alice", "finalize 03 as alice"]); // no new file after it
    expect(st.uploaded).toBe(2);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(1); // never past file 2
    // the next run tries file 2 again, skips file 3 as known, and does the rest
    srv.hook = () => {};
    await backup.runBackup("app");
    st = await backup.loadStatus();
    expect(st.problem).toBeUndefined();
    expect(st.failures).toEqual({});
    expect(srv.log.filter((l) => l.startsWith("create")).slice(2)).toHaveLength(3); // files 2, 4 and 5
    expect((await backup.loadConfig())!.folders.cam.after).toBe(5);
  });

  it("a run that dies with files under way never moves past them; the next counts a try for each and goes on", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(10));
    // file 2 never finishes: the app is killed while it uploads
    srv.hook = (method, path) => (method === "PUT" && /\/items\/0+2\/segments\/0$/.test(path) ? new Promise<Response>(() => {}) : undefined);
    void backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(9); // all but file 2
    expect((await backup.loadConfig())!.folders.cam.after).toBe(1);
    const left = JSON.parse(files.get("/doc/backup/status.json")!);
    expect(left.attempt).toEqual(["2"]);
    expect(left.current).toBe("IMG_2.jpg");
    // the files counted behind it are known: the next run doesn't upload them again
    expect(JSON.parse(files.get("/doc/backup/known.json")!).prints.length).toBeGreaterThanOrEqual(6);
    // the app starts again
    srv.hook = () => {};
    const again = await load();
    await again.backup.runBackup("app");
    const st = await again.backup.loadStatus();
    expect(st.stalled).toBeUndefined();
    expect(st.attempt).toBeUndefined();
    expect(st.failures).toEqual({}); // one try was counted for file 2, then it went through
    expect((await again.backup.loadConfig())!.folders.cam.after).toBe(10);
    // only file 2 again: the files finished but not yet confirmed when the app died were noted, and confirmed now
    expect(srv.log.filter((l) => l.startsWith("finalize")).length).toBe(9 + 1);
    expect(st.unconfirmed).toBeUndefined();
  });

  it("a run that dies between upload and account check doesn't upload those files again; another account's never count", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(3));
    // the app dies after the uploads, before the run's account check: /api/me never answers again
    let calls = 0;
    srv.hook = (method, path) => (method === "GET" && path === "/api/me" && ++calls > 1 ? new Promise<Response>(() => {}) : undefined);
    void backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(3);
    const left = JSON.parse(files.get("/doc/backup/status.json")!);
    expect(left.unconfirmed?.length).toBe(3); // noted on the phone
    // the app starts again: the same account, so they are confirmed, not uploaded a second time
    srv.hook = () => {};
    const again = await load();
    await again.backup.runBackup("app");
    expect(srv.log.filter((l) => l.startsWith("finalize"))).toHaveLength(3);
    expect((await again.backup.loadStatus()).unconfirmed).toBeUndefined();
    expect((await again.backup.loadConfig())!.folders.cam.after).toBe(3);
  });

  it("files a check finds in another account's session are not noted as backed up", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(3));
    // the session silently becomes bob's while the files upload: the check finds bob
    srv.hook = (method, path) => { if (method === "POST" && path.endsWith("/finalize")) { srv.cookie = "bob"; srv.alive.add("bob"); } };
    await backup.runBackup("app");
    const st = await backup.loadStatus();
    expect(st.unconfirmed ?? []).toEqual([]);
    expect(st.uploaded).toBe(0);
  });

  it("a file the last run died on goes alone, so the files beside it get no try counted when it dies again", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    media.splice(0, media.length, ...photos(6));
    // the last run died with files 1, 2 and 3 under way
    files.set("/doc/backup/status.json", JSON.stringify({ running: false, uploaded: 0, skipped: [], failures: {}, attempt: ["1", "2", "3"], current: "IMG_1.jpg" }));
    let open = 0, most = 0;
    srv.hook = (method, path) => {
      if (method === "POST" && path === "/api/items") most = Math.max(most, ++open);
      if (path.endsWith("/finalize")) open--;
    };
    await backup.runBackup("app");
    expect(most).toBe(3); // files 4 to 6 together again
    expect(srv.log.slice(0, 6)).toEqual(["create 01 as alice", "finalize 01 as alice", "create 02 as alice", "finalize 02 as alice", "create 03 as alice", "finalize 03 as alice"]);
    const st = await backup.loadStatus();
    expect(st.uploaded).toBe(6);
    expect(st.failures).toEqual({});
  });

  it("a backup run leaves the app's server and token as they are", async () => {
    const { session, backup, api, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    api.setCsrf("csrf-app");
    await backup.runBackup("app");
    expect(srv.log).toContain("finalize 03 as alice");
    expect(api.server()).toBe(SERVER);
    expect(api.csrfToken()).toBe("csrf-app");
  });
});

describe("motion photos and Live Photos in a run (docs/MOTION.md)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store.clear(); files.clear(); contents.clear(); unreadable.clear();
    store.set("cf.server", SERVER);
    Object.assign(srv, { cookie: "alice", alive: new Set(["alice"]), log: [], hook: () => {}, items: 0, wraps: [], fins: [], kem: true });
    notes.length = 0;
  });
  afterEach(() => { vi.useRealTimers(); });

  /** The finalized items' metadata, opened with the X-Wing pair the backup seals to. */
  async function metas() {
    const { getSodium, unb64 } = await import("@crypto/sodium");
    const { kemKeyPair } = await import("@crypto/sealed");
    const { openSealedItemKeyV3, decryptMeta } = await import("@crypto/item");
    const s = await getSodium();
    const kem = kemKeyPair(s, new Uint8Array(32).fill(5));
    return srv.fins.map((f) => ({ id: f.id, meta: decryptMeta<any>(s, unb64(s, f.meta), openSealedItemKeyV3(s, unb64(s, f.wrapped), kem, f.id), f.id) }));
  }

  it("a Live Photo's MOV, first in the folder, goes up with its photo; the files after it as before", async () => {
    const { appleExif, appleMov, jpeg } = await import("@motion/fixtures");
    const mov = appleMov("AAAA-BBBB-CCCC"), still = jpeg(appleExif("AAAA-BBBB-CCCC"));
    contents.set("content://m/1", mov); contents.set("content://m/2", still);
    media.splice(0, media.length,
      { id: 1, uri: "content://m/1", name: "IMG_1.MOV", size: mov.length, mime: "video/quicktime" },
      { id: 2, uri: "content://m/2", name: "IMG_1.JPG", size: still.length, mime: "image/jpeg" },
      { id: 3, uri: "content://m/3", name: "IMG_3.jpg", size: 10, mime: "image/jpeg" });
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    const all = await metas();
    const v = all.find((x) => x.meta.name === "IMG_1.MOV")!, p = all.find((x) => x.meta.name === "IMG_1.JPG")!;
    expect(all.findIndex((x) => x === v)).toBeLessThan(all.findIndex((x) => x === p)); // the MOV is finalized first
    expect(v.meta.motion_of).toBe(p.id);
    expect(p.meta.motion).toEqual({ id: v.id, from: "pair" });
    expect(all).toHaveLength(3);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(3); // past all three, none skipped
    expect((await backup.loadStatus()).uploaded).toBe(3);
    // the next run uploads nothing twice
    srv.log = [];
    const again = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(10_000);
    await again;
    expect(srv.log.filter((l) => l.startsWith("create"))).toEqual([]);
  });

  it("an Android motion photo: its video goes up as its own item, named by the photo, the file counted once", async () => {
    const { motionPhoto, mp4 } = await import("@motion/fixtures");
    const bytes = motionPhoto(mp4(500));
    contents.set("content://m/1", bytes);
    media.splice(0, media.length, { id: 1, uri: "content://m/1", name: "PXL_1.MP.jpg", size: bytes.length, mime: "image/jpeg" });
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    const run = backup.runBackup("app");
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    const [v, p] = await metas();
    expect(v.meta).toMatchObject({ name: "PXL_1.MP.mp4", mime: "video/mp4", motion_of: p.id });
    expect(p.meta.motion).toEqual({ id: v.id, from: "file" });
    expect((await backup.loadStatus()).uploaded).toBe(1);
    expect((await backup.loadConfig())!.folders.cam.after).toBe(1);
  });

  it("a MOV whose photo can't be uploaded goes up on its own, as an ordinary video, once the photo is given up on", async () => {
    const { appleExif, appleMov, jpeg, cat } = await import("@motion/fixtures");
    // the photo's start reads (its content identifier pairs the two), the whole file never does
    const mov = appleMov("AAAA-BBBB-CCCC"), still = cat(jpeg(appleExif("AAAA-BBBB-CCCC")), new Uint8Array(1_200_000));
    contents.set("content://m/1", still); contents.set("content://m/2", mov);
    unreadable.set("content://m/1", 1_100_000);
    media.splice(0, media.length,
      { id: 1, uri: "content://m/1", name: "IMG_1.JPG", size: still.length, mime: "image/jpeg" },
      { id: 2, uri: "content://m/2", name: "IMG_1.MOV", size: mov.length, mime: "video/quicktime" });
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    for (let i = 0; i < 3; i++) {
      const run = backup.runBackup("app");
      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      // until the photo is given up on, its MOV waits for it (the folder's place stays before both)
      if (i < 2) expect(srv.fins).toEqual([]);
    }
    const all = await metas();
    expect(all.map((x) => x.meta.name)).toEqual(["IMG_1.MOV"]);
    expect(all[0].meta.motion_of).toBeUndefined();
    expect((await backup.loadConfig())!.folders.cam.after).toBe(2);
    expect((await backup.loadStatus()).skipped.map((x) => x.name)).toEqual(["IMG_1.JPG"]);
  });
});

describe("changing the server", () => {
  beforeEach(() => {
    store.clear(); files.clear();
    store.set("cf.server", SERVER);
    Object.assign(srv, { cookie: "", alive: new Set(), log: [], hook: () => {}, items: 0 });
  });

  it("ends the old server's backup, and sign-in goes to the new server", async () => {
    const { session, backup, api, pubkey } = await load();
    await session.start();
    await backup.saveConfig(config(pubkey));
    await session.chooseServer("new.test");
    expect(await backup.loadConfig()).toBeNull();
    api.setServer(SERVER); // whatever else moved it
    await session.login("bob@x.test", "pw");
    expect(srv.log).toEqual(["https://new.test params", "https://new.test login bob"]);
  });

  it("another server, or none, takes the old account's fingerprint key with it", async () => {
    const { session } = await load();
    await session.start();
    store.set("cf.user", "alice"); store.set("cf.mk.alice", "key"); store.set("cf.bio.alice", "1");
    await session.chooseServer(SERVER); // the same server again: kept
    expect(store.has("cf.mk.alice")).toBe(true);
    await session.chooseServer("new.test");
    expect(["cf.mk.alice", "cf.bio.alice", "cf.user"].filter((k) => store.has(k))).toEqual([]);
    store.set("cf.user", "bob"); store.set("cf.mk.bob", "key");
    await session.forgetServer();
    expect(store.has("cf.mk.bob")).toBe(false);
  });

  it("an address that doesn't answer leaves the app's server as it was", async () => {
    const { session, api } = await load();
    await session.start();
    srv.hook = () => { throw new TypeError("no route"); };
    await expect(session.chooseServer("nowhere.test")).rejects.toThrow();
    expect(api.server()).toBe(SERVER);
  });
});

describe("not while roaming", () => {
  beforeEach(() => {
    store.clear(); files.clear();
    store.set("cf.server", SERVER);
    Object.assign(srv, { cookie: "alice", alive: new Set(["alice"]), log: [], hook: () => {}, items: 0, wraps: [], fins: [], kem: true });
    notes.length = 0; watched.length = 0;
    media.splice(0, media.length, ...photos(1));
  });
  afterEach(() => { for (const k of Object.keys(device)) delete device[k]; });
  const roaming = () => Object.assign(device, { unmetered: false, roaming: true });

  it("is on for a config saved before the setting existed", async () => {
    const { backup, pubkey } = await load();
    const old: Record<string, unknown> = config(pubkey);
    delete old.noRoaming;
    files.set("/doc/backup/config.json", JSON.stringify(old));
    const c = (await backup.loadConfig())!;
    expect(c.noRoaming).toBeUndefined();
    expect(backup.avoidsRoaming(c)).toBe(true);
    roaming();
    expect(backup.blocker(c, false)).toBe("Waiting until you're no longer roaming.");
  });

  it("waits on mobile data abroad, not at home and not when switched off", async () => {
    const { backup, pubkey } = await load();
    const c = { ...config(pubkey), noRoaming: true };
    Object.assign(device, { unmetered: false, roaming: false });
    expect(backup.blocker(c, false)).toBeUndefined(); // mobile data at home
    roaming();
    expect(backup.blocker(c, false)).toBe("Waiting until you're no longer roaming.");
    expect(backup.blocker({ ...c, noRoaming: false }, false)).toBeUndefined();
    // "Only on Wi-Fi" says it first
    expect(backup.blocker({ ...c, wifiOnly: true }, false)).toBe("Waiting for Wi-Fi.");
    // offline is offline
    Object.assign(device, { online: false });
    expect(backup.blocker(c, false)).toBe("Waiting for an internet connection.");
  });

  it("\"Back up now\" still uploads while roaming", async () => {
    const { session, backup, pubkey } = await load();
    await session.start();
    await backup.saveConfig({ ...config(pubkey), noRoaming: true });
    roaming();
    expect(backup.blocker((await backup.loadConfig())!, true)).toBeUndefined();
    await backup.runBackup("app");
    expect((await backup.loadStatus()).problem).toBe("Waiting until you're no longer roaming.");
    expect(srv.items).toBe(0);
    await backup.runBackup("manual");
    expect(srv.log).toContain("finalize 01 as alice");
  });

  it("tells Android's jobs to wait for a network that isn't roaming", async () => {
    const { backup, pubkey } = await load();
    await backup.saveConfig(config(pubkey)); // no field: on
    await backup.scheduleBackground();
    await backup.saveConfig({ ...config(pubkey), noRoaming: false });
    await backup.scheduleBackground();
    await backup.disableBackup();
    expect(watched).toEqual([[true, true], [true, false], [false, false]]);
  });
});
