import { beforeEach, describe, expect, it, vi } from "vitest";

// What the app knows after the library was unlocked must be gone once it is locked, signed out or the session ends,
// and must never be shown to another account. Native modules and the server are stand-ins.
const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (k: string) => store.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { store.set(k, v); },
  deleteItemAsync: async (k: string) => { store.delete(k); },
  canUseBiometricAuthentication: () => false,
}));
const shared = vi.hoisted(() => ({ payloads: 1 }));
vi.mock("expo-sharing", () => ({ clearSharedPayloads: () => { shared.payloads = 0; } }));
vi.mock("expo-file-system", () => ({ Directory: class { exists = false; delete() {} create() {} }, File: class {}, Paths: { cache: "/cache" } }));
// the native thumbnails: what they were told to forget
const native = vi.hoisted(() => ({ forgot: 0 }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: { thumbsPrefetch: () => {}, thumbsClearImages: () => {}, forgetThumbs: () => { native.forgot++; } },
}));
vi.mock("./backup", () => ({ rememberLibrary: async () => {} }));
vi.mock("./keepAlive", () => ({ keepRunning: () => true, letGo: () => {}, onlyHolder: () => false }));
const server = vi.hoisted(() => ({ user: "alice" }));
vi.mock("./api", () => ({
  deviceName: () => "test phone",
  remote: (origin: string) => ({ origin }),
  newSignIn: () => {},
  setCsrf: () => {},
  setServer: () => {},
  whenSessionEnds: () => {},
  whenRevoked: () => {},
  ApiError: class extends Error {},
  getBytes: async () => new Uint8Array(),
  api: async (_m: string, path: string) => {
    if (path === "/api/me") return { user: { id: server.user, email: `${server.user}@x.org`, role: "user" }, csrf: "c", kdf: {}, wrapped_master_pw: "", wrapped_privkey: "", pubkey: "" };
    if (path === "/api/auth/logout") return {};
    throw new Error("unexpected " + path);
  },
}));
// the decrypted list: two items with keys, as loadLibrary would return them
vi.mock("./library", async (orig) => {
  const real = await orig<typeof import("./library")>();
  return { ...real, loadLibrary: async () => [{ id: "a1", itemKey: new Uint8Array([7, 7]), meta: { name: "x.jpg" } }, { id: "a2", itemKey: new Uint8Array([8]) }] };
});

async function unlockedAs(user: string) {
  vi.resetModules();
  server.user = user;
  shared.payloads = 1;
  const session = await import("./session");
  const libraryStore = await import("./libraryStore");
  await import("./pending");
  await session.start(); // locked: session known, no key
  (session as any).__testUnlock?.();
  return { session, libraryStore };
}

describe("ending or locking a session", () => {
  beforeEach(() => { store.clear(); store.set("cf.server", "https://example.test"); });

  it("a lock forgets the decrypted library and zeroes its item keys", async () => {
    const { session, libraryStore } = await unlockedAs("alice");
    const mod = session as any;
    mod.session().masterKey = new Uint8Array(32).fill(1); mod.session().phase = "unlocked";
    await libraryStore.refreshLibrary();
    const items = libraryStore.libraryItems();
    expect(items).toHaveLength(2);
    native.forgot = 0;
    session.lock();
    expect(libraryStore.libraryItems()).toHaveLength(0);
    expect([...items[0].itemKey!]).toEqual([0, 0]);
    expect(native.forgot).toBeGreaterThan(0); // the native thumbnail keys and bitmaps too
    expect(shared.payloads).toBe(1); // a lock keeps a waiting share: it continues after unlocking
  });

  it("a sign-out also drops a waiting share, so the next account never receives it", async () => {
    const { session, libraryStore } = await unlockedAs("alice");
    const mod = session as any;
    mod.session().masterKey = new Uint8Array(32).fill(1); mod.session().phase = "unlocked";
    await libraryStore.refreshLibrary();
    await session.signOut();
    expect(libraryStore.libraryItems()).toHaveLength(0);
    expect(shared.payloads).toBe(0);
  });

  it("a list loaded for one account is never shown to another", async () => {
    const { session, libraryStore } = await unlockedAs("alice");
    const mod = session as any;
    mod.session().masterKey = new Uint8Array(32).fill(1); mod.session().phase = "unlocked";
    await libraryStore.refreshLibrary();
    mod.session().me = { ...mod.session().me, user: { id: "bob" } };
    expect(libraryStore.libraryItems()).toHaveLength(0);
  });
});

describe("connecting with the web's QR code onto another account or server", () => {
  beforeEach(() => { store.clear(); store.set("cf.server", "https://example.test"); });

  async function paired(user: string) {
    const { getSodium, b64 } = await import("@crypto/sodium");
    const { seal, LABEL } = await import("@crypto/wrap");
    const s = await getSodium();
    const key = s.randombytes_buf(32);
    const me = { user: { id: user, email: `${user}@x.org`, role: "user" }, csrf: "c", wrapped_privkey: b64(s, seal(s, s.randombytes_buf(32), key, LABEL.privkey, `${user}@x.org`)) } as any;
    return { me, key };
  }

  it("says when it replaces what the phone kept: another server, or another account than the last one here", async () => {
    vi.resetModules();
    const session = await import("./session");
    expect(await session.pairReplaces("https://example.test", "alice")).toBe(false); // nobody signed in here before
    store.set("cf.user", "alice");
    expect(await session.pairReplaces("https://example.test", "alice")).toBe(false);
    expect(await session.pairReplaces("https://example.test", "bob")).toBe(true);
    expect(await session.pairReplaces("https://other.test", "alice")).toBe(true);
  });

  it("another account on the same server: the one before's keys and what the phone kept for it go first", async () => {
    vi.resetModules();
    store.set("cf.user", "alice"); // alice's session ended; her data stayed
    store.set("cf.mk.alice", "fingerprint key");
    store.set("cf.bio.alice", "1");
    const session = await import("./session");
    let forgot = 0;
    session.onSignOut(() => { forgot++; });
    const { me, key } = await paired("bob");
    await session.pairIO("https://example.test").beforeClaim!("bob"); // before the claim, as pair.ts calls it
    await session.signInPaired("https://example.test", me, key);
    expect(forgot).toBe(1);
    expect(store.has("cf.mk.alice")).toBe(false);
    expect(store.has("cf.bio.alice")).toBe(false);
    expect(store.get("cf.user")).toBe("bob");
    expect(session.session().me?.user.id).toBe("bob");
    expect(session.session().phase).toBe("unlocked");
  });

  it("the same account again keeps what the phone has for it", async () => {
    vi.resetModules();
    store.set("cf.user", "alice");
    store.set("cf.bio.alice", "1");
    const session = await import("./session");
    let forgot = 0;
    session.onSignOut(() => { forgot++; });
    const { me, key } = await paired("alice");
    await session.pairIO("https://example.test").beforeClaim!("alice");
    await session.signInPaired("https://example.test", me, key);
    expect(forgot).toBe(0);
    expect(store.get("cf.bio.alice")).toBe("1");
    expect(session.session().biometric).toBe(true);
  });
});

describe("password-hashing settings from the server", () => {
  const good = { alg: "argon2id13" as const, v: 1 as const, ops: 3, mem: 256 * 1024 * 1024, salt: "AAAAAAAAAAAAAAAAAAAAAA" };

  it("takes the usual settings and refuses anything else before a password is hashed", async () => {
    const { assertSaneKdf } = await import("./session");
    expect(() => assertSaneKdf(good)).not.toThrow();
    for (const bad of [
      { ...good, alg: "argon2i13" }, { ...good, v: 2 }, { ...good, ops: 1 }, { ...good, ops: 2.5 }, { ...good, mem: 16 * 1024 * 1024 },
      { ...good, mem: "268435456" }, { ...good, salt: "AAAA" }, { ...good, salt: "AAAAAAAAAAAAAAAAAAAAA=" }, { ...good, salt: undefined },
    ]) expect(() => assertSaneKdf(bad as any), JSON.stringify(bad)).toThrow(/unexpected password settings/);
  });
});
