import { beforeEach, describe, expect, it, vi } from "vitest";

// Raising weak password settings at sign-in (session.ts, server/kdfupgrade.go): the raise the crypto made goes with the
// sign-in, is finished with the master key's new wrap once the server left it open, never fails the sign-in, and the
// keys derived for it are wiped. A later proof uses settings another device raised. Crypto and server are stand-ins.
const store = new Map<string, string>();
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: { elapsedRealtime: () => 0 } }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (k: string) => store.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { store.set(k, v); },
  deleteItemAsync: async (k: string) => { store.delete(k); },
  canUseBiometricAuthentication: () => false,
}));
const keys = vi.hoisted(() => ({ kek: new Uint8Array(0), raiseKek: new Uint8Array(0), weak: true, proofs: [] as unknown[] }));
vi.mock("@crypto/sodium", () => ({ getSodium: async () => ({ memzero: (b: Uint8Array) => b.fill(0) }), b64: () => "", unb64: () => new Uint8Array() }));
vi.mock("@crypto/account", () => ({
  normEmail: (e: string) => e.trim().toLowerCase(),
  loginProof: async (_s: unknown, _p: string, kdf: { ops: number }) => { keys.proofs.push(kdf); return { auth: `AUTH${kdf.ops}`, kek: new Uint8Array([5]) }; },
  loginProofs: async () => {
    keys.kek = new Uint8Array([9, 9]);
    keys.raiseKek = new Uint8Array([7, 7]);
    return { auth: "AUTH2", kek: keys.kek, raise: keys.weak ? { body: { new_kdf: { ops: 3 }, new_auth: "AUTH3" }, kek: keys.raiseKek } : null };
  },
  unlockMasterKey: () => new Uint8Array([1, 2, 3]),
  wrapForRaise: (_s: unknown, _e: string, key: Uint8Array, kek: Uint8Array) => `WRAP(${[...key]}|${[...kek]})`,
}));
vi.mock("@crypto/wrap", () => ({ open: () => new Uint8Array(), LABEL: {} }));
vi.mock("./passkeys", () => ({ getPasskey: async () => ({ id: "k" }) }));
const srv = vi.hoisted(() => ({ calls: [] as { path: string; body: any }[], answers: [] as (() => any)[] }));
class ApiError extends Error { constructor(public status: number, m: string, public detail = "", public code = "", public body: unknown = null) { super(m); } }
vi.mock("./api", () => ({
  newSignIn: () => {},
  ApiError,
  setCsrf: () => {}, setServer: () => {}, whenSessionEnds: () => {}, whenRevoked: () => {}, remote: () => ({}),
  api: async (_m: string, path: string, body: any) => {
    srv.calls.push({ path, body });
    if (path.startsWith("/api/auth/params")) return { alg: "argon2id13", v: 1, ops: 2, mem: 32 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" };
    const next = srv.answers.shift();
    if (!next) throw new Error("unexpected " + path);
    return next();
  },
}));

const weak = { alg: "argon2id13", v: 1, ops: 2, mem: 32 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" };
const strong = { alg: "argon2id13", v: 1, ops: 3, mem: 128 << 20, salt: "BBBBBBBBBBBBBBBBBBBBBB" };
const bundle = { user: { id: "u1", email: "a@x.org", role: "user" }, csrf: "c", kdf: weak, wrapped_master_pw: "w", wrapped_privkey: "", pubkey: "" };
const paths = () => srv.calls.map((c) => c.path);

describe("raising weak password settings at sign-in", () => {
  beforeEach(() => { vi.resetModules(); srv.calls = []; srv.answers = []; keys.weak = true; keys.proofs = []; });

  it("sends the raise with the sign-in and finishes it with the new wrap", async () => {
    const s = await import("./session");
    srv.answers.push(() => ({ ...bundle, kdf_upgrade: true }), () => ({ ok: true, kdf: strong, wrapped_master_pw: "W2" }));
    expect(await s.login("a@x.org", "pw")).toBeNull();
    expect(srv.calls[1]).toEqual({ path: "/api/auth/login", body: { email: "a@x.org", auth: "AUTH2", new_kdf: { ops: 3 }, new_auth: "AUTH3" } });
    expect(srv.calls[2]).toEqual({ path: "/api/auth/kdf-upgrade", body: { new_auth: "AUTH3", new_wrapped_master_pw: "WRAP(1,2,3|7,7)" } });
    expect(s.session().phase).toBe("unlocked");
    expect(s.session().me!.kdf).toEqual(strong);
    expect(s.session().me!.wrapped_master_pw).toBe("W2");
    expect([...keys.kek, ...keys.raiseKek]).toEqual([0, 0, 0, 0]);
  });

  it("a server of 2.15.0 refuses the raise's fields: the same sign-in again without them", async () => {
    const s = await import("./session");
    srv.answers.push(() => { throw new ApiError(400, "invalid request"); }, () => bundle);
    expect(await s.login("a@x.org", "pw")).toBeNull();
    expect(srv.calls.slice(1)).toEqual([
      { path: "/api/auth/login", body: { email: "a@x.org", auth: "AUTH2", new_kdf: { ops: 3 }, new_auth: "AUTH3" } },
      { path: "/api/auth/login", body: { email: "a@x.org", auth: "AUTH2" } },
    ]);
    expect(s.session().phase).toBe("unlocked");
    expect(s.session().me!.kdf).toEqual(weak);
    expect([...keys.kek, ...keys.raiseKek]).toEqual([0, 0, 0, 0]);
  });

  it("a wrong password (401) is not sent again", async () => {
    const s = await import("./session");
    srv.answers.push(() => { throw new ApiError(401, "wrong e-mail or password"); });
    await expect(s.login("a@x.org", "pw")).rejects.toThrow();
    expect(paths().filter((p) => p === "/api/auth/login")).toHaveLength(1);
  });

  it("a 400 without a raise is not retried", async () => {
    keys.weak = false;
    const s = await import("./session");
    srv.answers.push(() => { throw new ApiError(400, "invalid request"); });
    await expect(s.login("a@x.org", "pw")).rejects.toThrow();
    expect(paths().filter((p) => p === "/api/auth/login")).toHaveLength(1);
  });

  it("no raise left open (an older server): nothing more is sent", async () => {
    const s = await import("./session");
    srv.answers.push(() => bundle);
    await s.login("a@x.org", "pw");
    expect(paths()).toEqual(["/api/auth/params?email=a%40x.org", "/api/auth/login"]);
    expect(s.session().me!.kdf).toEqual(weak);
    expect([...keys.raiseKek]).toEqual([0, 0]);
  });

  it("an account at the default sends no raise", async () => {
    keys.weak = false;
    const s = await import("./session");
    srv.answers.push(() => bundle);
    await s.login("a@x.org", "pw");
    expect(srv.calls[1].body).toEqual({ email: "a@x.org", auth: "AUTH2" });
  });

  it("a raise that fails never fails the sign-in; the settings are fetched again", async () => {
    const s = await import("./session");
    srv.answers.push(() => ({ ...bundle, kdf_upgrade: true }), () => { throw new ApiError(500, "x"); }, () => ({ ...bundle, kdf: strong, wrapped_master_pw: "W2" }));
    expect(await s.login("a@x.org", "pw")).toBeNull();
    expect(paths().slice(2)).toEqual(["/api/auth/kdf-upgrade", "/api/me"]);
    expect(s.session().phase).toBe("unlocked");
    expect(s.session().me!.kdf).toEqual(strong); // its answer was lost: the server has the new ones
  });

  it("with two-step sign-in, the raise is finished after the code", async () => {
    const s = await import("./session");
    srv.answers.push(() => { throw new ApiError(401, "two-step", "", "two_factor_required", { pending: "P", expires_in: 300 }); });
    const step = (await s.login("a@x.org", "pw"))!;
    expect(paths()).not.toContain("/api/auth/kdf-upgrade");
    srv.answers.push(() => ({ ...bundle, kdf_upgrade: true }), () => ({ ok: true, kdf: strong, wrapped_master_pw: "W2" }));
    await step.finish("123456");
    expect(paths().slice(-2)).toEqual(["/api/auth/login/2fa", "/api/auth/kdf-upgrade"]);
    expect(s.session().me!.kdf).toEqual(strong);
    expect([...keys.raiseKek]).toEqual([0, 0]);
  });

  it("starting over at the code step wipes the raise's key too", async () => {
    const s = await import("./session");
    srv.answers.push(() => { throw new ApiError(401, "two-step", "", "two_factor_required", { pending: "P", expires_in: 300 }); });
    const step = (await s.login("a@x.org", "pw"))!;
    step.cancel();
    expect([...keys.kek, ...keys.raiseKek]).toEqual([0, 0, 0, 0]);
  });

  it("a proof after another device raised the settings is made with the new ones", async () => {
    keys.weak = false;
    const s = await import("./session");
    srv.answers.push(() => bundle);
    await s.login("a@x.org", "pw");
    srv.answers.push(() => ({ ...bundle, kdf: strong, wrapped_master_pw: "W2" }));
    expect(await s.passwordProof("pw")).toBe("AUTH3");
    expect(keys.proofs).toEqual([weak, strong]); // checked here with what it had, then again with the server's
    expect(s.session().me!.kdf).toEqual(strong);
    // unchanged settings: the first proof stands
    srv.answers.push(() => ({ ...bundle, kdf: strong, wrapped_master_pw: "W2" }));
    keys.proofs = [];
    expect(await s.passwordProof("pw")).toBe("AUTH3");
    expect(keys.proofs).toEqual([strong]);
  });
});
