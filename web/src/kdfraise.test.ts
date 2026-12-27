import { beforeEach, describe, expect, it, vi } from "vitest";

// Raising weak password settings at sign-in (server/kdfupgrade.go), with the real key derivation and wraps: the
// sign-in of an account below the default sends a proof made with stronger settings from the same password, and once
// the server left the raise open, the master key wrapped under them. A stand-in server keeps the account.
const server = vi.hoisted(() => ({
  account: null as null | { email: string; kdf: any; auth: string; wrapped_master_pw: string; wrapped_privkey: string },
  calls: [] as { method: string; path: string; body: any }[],
  offer: true, // the server leaves a raise open (an older server never does)
  failFinish: false,
  twoStep: false,
  oldServer: false, // 2.15.0: refuses fields it doesn't know
  sentAuth: "",
  // Argon2 runs short of memory from this many bytes on (a phone or tab with little free memory); 0: never
  memFrom: 0,
  // ... or whenever two run at once
  memBoth: false,
  running: 0,
}));

vi.mock("./crypto/kdf-async", async () => {
  const real = await vi.importActual<typeof import("./crypto/kdf-async")>("./crypto/kdf-async");
  const { KdfMemoryError } = await vi.importActual<typeof import("./crypto/kdf")>("./crypto/kdf");
  return {
    ...real,
    deriveAsync: async (password: string, p: any) => {
      server.running++;
      try {
        const both = server.running > 1;
        await new Promise((r) => setTimeout(r, 5));
        if ((server.memFrom && p.mem >= server.memFrom) || (server.memBoth && (both || server.running > 1))) throw new KdfMemoryError();
        return await real.deriveAsync(password, p);
      } finally { server.running--; }
    },
  };
});

vi.mock("./api", async () => {
  const real = await vi.importActual<typeof import("./api")>("./api");
  return {
    ApiError: real.ApiError,
    setCsrf: () => {},
    dropRequests: () => {},
    api: async (method: string, path: string, body: any) => {
      server.calls.push({ method, path, body });
      const a = server.account!;
      const me = () => ({ csrf: "c", session_id: "s", user: { id: "u", email: a.email, role: "user" }, kdf: a.kdf, wrapped_master_pw: a.wrapped_master_pw, wrapped_privkey: a.wrapped_privkey });
      if (path.startsWith("/api/auth/params")) return a.kdf;
      if (path === "/api/auth/login") {
        if (server.oldServer && ("new_kdf" in body || "new_auth" in body)) throw new real.ApiError(400, "Invalid request.");
        if (body.auth !== a.auth) throw new real.ApiError(401, "Wrong e-mail or password.");
        server.sentAuth = body.new_auth ?? "";
        if (server.twoStep) throw new real.ApiError(401, "Enter a code.", { code: "two_factor_required", pending: "p", totp: true, passkey: false });
        return { ...me(), ...(server.offer && body.new_kdf ? { kdf_upgrade: true } : {}) };
      }
      if (path === "/api/auth/kdf-upgrade") {
        if (server.failFinish) throw new real.ApiError(500, "Server error.");
        if (body.new_auth !== server.sentAuth) throw new real.ApiError(400, "Invalid request.");
        const kdf = server.calls.find((c) => c.path === "/api/auth/login")!.body.new_kdf;
        Object.assign(a, { kdf, auth: body.new_auth, wrapped_master_pw: body.new_wrapped_master_pw });
        return { ok: true, kdf, wrapped_master_pw: body.new_wrapped_master_pw };
      }
      if (path === "/api/auth/login/2fa") {
        if (body.code !== "123456") throw new real.ApiError(401, "Wrong code.", { code: "wrong_code" });
        return { ...me(), ...(server.offer && server.sentAuth ? { kdf_upgrade: true } : {}) };
      }
      if (path === "/api/me") return me();
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
});
vi.mock("./cache", () => ({ clearCaches: () => {} }));
vi.mock("./player", () => ({ clearPlayer: () => {} }));
vi.mock("./items", () => ({ clearUploadMemory: () => {}, forgetDecrypted: () => {}, forgetVersions: () => {} }));
vi.mock("./keep", () => ({ forgetKeptForGood: async () => {}, keepKey: async () => {}, keptKey: async () => null }));
vi.mock("./albums", () => ({ forgetAlbums: () => {} }));
vi.mock("./people/people", () => ({ clearPeople: () => {} }));
vi.mock("./tabs", () => ({ announce: () => {}, sameSession: () => true }));
vi.mock("./noticeAlerts", () => ({ forgetBrowserAlerts: () => {} }));
vi.mock("./kem", () => ({ syncKemPubkey: async () => {}, forgetKemSync: () => {} }));

const MiB = 1024 * 1024;

async function account(ops: number, mem: number) {
  const { getSodium } = await import("./crypto/sodium");
  const { createAccount } = await import("./crypto/account");
  const { newKdfParams } = await import("./crypto/kdf");
  const s = await getSodium();
  const acc = await createAccount(s, "a@x.org", "pass phrase", newKdfParams(s, ops, mem));
  server.account = { email: "a@x.org", kdf: acc.bundle.kdf, auth: acc.bundle.auth, wrapped_master_pw: acc.bundle.wrapped_master_pw, wrapped_privkey: acc.bundle.wrapped_privkey };
  return acc.masterKey;
}

const posted = (path: string) => server.calls.filter((c) => c.path === path && c.method === "POST").map((c) => c.body);

describe("raising weak password settings at sign-in", () => {
  beforeEach(() => { server.calls = []; server.offer = true; server.failFinish = false; server.twoStep = false; server.oldServer = false; server.sentAuth = ""; server.memFrom = 0; server.memBoth = false; server.running = 0; vi.resetModules(); });

  it("raises them with the same password and keeps the same master key", async () => {
    const master = await account(2, 32 * MiB);
    const auth = await import("./auth");
    const { mem } = await import("./state");
    const oldSalt = server.account!.kdf.salt;
    expect(await auth.login("a@x.org", "pass phrase")).toBeNull();
    const [login] = posted("/api/auth/login");
    expect(login.new_kdf).toMatchObject({ alg: "argon2id13", v: 1, ops: 3, mem: 128 * MiB });
    expect(login.new_kdf.salt).not.toBe(oldSalt);
    expect(typeof login.new_auth).toBe("string");
    expect(login.new_auth).not.toBe(login.auth);
    // the server has the stronger settings now, and the session holds them
    expect(server.account!.kdf).toEqual(login.new_kdf);
    expect(mem.me!.kdf).toEqual(login.new_kdf);
    expect(mem.me!.wrapped_master_pw).toBe(server.account!.wrapped_master_pw);
    expect(mem.masterKey).toEqual(master);
    // the new settings sign in with the same password, to the same master key, and ask for no raise again
    const auth2 = await import("./auth");
    auth2.logout().catch(() => {});
    server.calls = [];
    expect(await auth2.login("a@x.org", "pass phrase")).toBeNull();
    expect(posted("/api/auth/login")[0].new_kdf).toBeUndefined();
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
    expect(mem.masterKey).toEqual(master);
  }, 30_000);

  it("with two-step sign-in, finishes the raise after the second step", async () => {
    const master = await account(2, 32 * MiB);
    server.twoStep = true;
    const auth = await import("./auth");
    const { mem } = await import("./state");
    const step = await auth.login("a@x.org", "pass phrase");
    expect(step).not.toBeNull();
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
    await expect(step!.finish("000000")).rejects.toThrow();
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
    await step!.finish("123456");
    expect(posted("/api/auth/kdf-upgrade")).toHaveLength(1);
    expect(mem.me!.kdf.ops).toBe(3);
    expect(mem.masterKey).toEqual(master);
  }, 30_000);

  it("only raises what is weaker: a stronger part stays as it is", async () => {
    await account(4, 32 * MiB);
    const auth = await import("./auth");
    await auth.login("a@x.org", "pass phrase");
    expect(posted("/api/auth/login")[0].new_kdf).toMatchObject({ ops: 4, mem: 128 * MiB });
  }, 30_000);

  it("raises an account at the default of 2.17 and before (3, 64 MiB) to today's (3, 128 MiB)", async () => {
    const master = await account(3, 64 * MiB);
    const auth = await import("./auth");
    const { mem } = await import("./state");
    expect(await auth.login("a@x.org", "pass phrase")).toBeNull();
    expect(posted("/api/auth/login")[0].new_kdf).toMatchObject({ ops: 3, mem: 128 * MiB });
    expect(posted("/api/auth/kdf-upgrade")).toHaveLength(1);
    expect(mem.me!.kdf).toMatchObject({ ops: 3, mem: 128 * MiB });
    expect(mem.masterKey).toEqual(master);
  }, 30_000);

  it("a device short of memory for the stronger settings signs in without the raise, and tries again next time", async () => {
    const master = await account(3, 64 * MiB);
    server.memFrom = 128 * MiB;
    const auth = await import("./auth");
    const { mem } = await import("./state");
    expect(await auth.login("a@x.org", "pass phrase")).toBeNull();
    expect(Object.keys(posted("/api/auth/login")[0]).sort()).toEqual(["auth", "email"]);
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
    expect(mem.me!.kdf).toMatchObject({ ops: 3, mem: 64 * MiB });
    expect(mem.masterKey).toEqual(master);
  }, 30_000);

  it("a device short of memory for both at once signs in with its own settings alone", async () => {
    const master = await account(2, 32 * MiB);
    server.memBoth = true;
    const auth = await import("./auth");
    const { mem } = await import("./state");
    expect(await auth.login("a@x.org", "pass phrase")).toBeNull();
    expect(Object.keys(posted("/api/auth/login")[0]).sort()).toEqual(["auth", "email"]);
    expect(mem.masterKey).toEqual(master);
  }, 30_000);

  it("a device short of memory for the account's own settings is told so", async () => {
    await account(3, 128 * MiB);
    server.memFrom = 128 * MiB;
    const auth = await import("./auth");
    const { KDF_MEMORY_TEXT } = await import("./crypto/kdf");
    await expect(auth.login("a@x.org", "pass phrase")).rejects.toThrow(KDF_MEMORY_TEXT);
    expect(posted("/api/auth/login")).toEqual([]);
  }, 30_000);

  it("sends nothing more for an account at the default", async () => {
    await account(3, 128 * MiB);
    const auth = await import("./auth");
    await auth.login("a@x.org", "pass phrase");
    const [login] = posted("/api/auth/login");
    expect(Object.keys(login).sort()).toEqual(["auth", "email"]);
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
  }, 30_000);

  it("an older server that leaves no raise open: signed in as before", async () => {
    const master = await account(2, 32 * MiB);
    server.offer = false;
    const auth = await import("./auth");
    const { mem } = await import("./state");
    await auth.login("a@x.org", "pass phrase");
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
    expect(mem.me!.kdf.ops).toBe(2);
    expect(mem.masterKey).toEqual(master);
  }, 30_000);

  it("a server of 2.15.0 that refuses the raise's fields: signed in without it", async () => {
    const master = await account(2, 32 * MiB);
    server.oldServer = true;
    const auth = await import("./auth");
    const { mem } = await import("./state");
    expect(await auth.login("a@x.org", "pass phrase")).toBeNull();
    const logins = posted("/api/auth/login");
    expect(logins).toHaveLength(2);
    expect(Object.keys(logins[1]).sort()).toEqual(["auth", "email"]);
    expect(logins[1].auth).toBe(logins[0].auth);
    expect(posted("/api/auth/kdf-upgrade")).toEqual([]);
    expect(mem.masterKey).toEqual(master);
    expect(mem.me!.kdf.ops).toBe(2);
    // a wrong password: the retry's answer is what the person sees, not the 400
    server.calls = [];
    await expect(auth.login("a@x.org", "wrong")).rejects.toMatchObject({ status: 401 });
    expect(posted("/api/auth/login")).toHaveLength(2);
    // a current server's 401 isn't retried
    server.oldServer = false;
    server.calls = [];
    await expect(auth.login("a@x.org", "wrong")).rejects.toMatchObject({ status: 401 });
    expect(posted("/api/auth/login")).toHaveLength(1);
  }, 30_000);

  it("a raise that doesn't go through never fails the sign-in", async () => {
    const master = await account(2, 32 * MiB);
    server.failFinish = true;
    const auth = await import("./auth");
    const { mem } = await import("./state");
    expect(await auth.login("a@x.org", "pass phrase")).toBeNull();
    expect(posted("/api/auth/kdf-upgrade")).toHaveLength(1);
    expect(mem.masterKey).toEqual(master);
    expect(mem.me!.kdf.ops).toBe(2); // what the server still has
  }, 30_000);

  it("a proof made after another device raised them uses the new settings", async () => {
    await account(2, 32 * MiB);
    const auth = await import("./auth");
    const { mem } = await import("./state");
    server.offer = false;
    await auth.login("a@x.org", "pass phrase");
    // another device signs in and raises them
    const { getSodium } = await import("./crypto/sodium");
    const { loginProofs, wrapForRaise } = await import("./crypto/account");
    const s = await getSodium();
    const p = await loginProofs(s, "pass phrase", server.account!.kdf);
    server.account!.kdf = p.raise!.body.new_kdf;
    server.account!.auth = p.raise!.body.new_auth;
    server.account!.wrapped_master_pw = wrapForRaise(s, "a@x.org", mem.masterKey!, p.raise!.kek);
    expect(mem.me!.kdf.ops).toBe(2); // this tab still holds the old ones
    expect(await auth.passwordProof("pass phrase")).toBe(server.account!.auth);
    expect(mem.me!.kdf.ops).toBe(3);
  }, 30_000);
});
