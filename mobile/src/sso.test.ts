import { beforeEach, describe, expect, it, vi } from "vitest";

// Single sign-on's requests (sso.ts) and its password step (session.ts login with the claim's token): the claim sends
// the code with its verifier, the sign-in is the normal one with `sso` added, the server's refusals come out in plain
// words, and an account that must use single sign-on is recognised. Crypto, native modules and the server are
// stand-ins (as in kdfraise.test.ts).
const store = new Map<string, string>();
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: { elapsedRealtime: () => 0 } }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (k: string) => store.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { store.set(k, v); },
  deleteItemAsync: async (k: string) => { store.delete(k); },
  canUseBiometricAuthentication: () => false,
}));
vi.mock("@crypto/sodium", () => ({ getSodium: async () => ({ memzero: (b: Uint8Array) => b.fill(0) }), b64: () => "", unb64: () => new Uint8Array() }));
const keys = vi.hoisted(() => ({ kek: new Uint8Array(0) }));
vi.mock("@crypto/account", () => ({
  normEmail: (e: string) => e.trim().toLowerCase(),
  loginProof: async () => ({ auth: "AUTH", kek: new Uint8Array([5]) }),
  loginProofs: async () => { keys.kek = new Uint8Array([9, 9]); return { auth: "AUTH", kek: keys.kek, raise: null }; },
  unlockMasterKey: () => new Uint8Array([1, 2, 3]),
  wrapForRaise: () => "",
}));
vi.mock("@crypto/wrap", () => ({ open: () => new Uint8Array(), LABEL: {} }));
vi.mock("./passkeys", () => ({ getPasskey: async () => ({ id: "k" }) }));
const srv = vi.hoisted(() => ({ calls: [] as { method: string; path: string; body: any; to?: any }[], answers: [] as (() => any)[] }));
class ApiError extends Error { constructor(public status: number, m: string, public detail = "", public code = "", public body: unknown = null) { super(m); } }
vi.mock("./api", () => ({
  newSignIn: () => {},
  ApiError,
  setCsrf: () => {}, setServer: () => {}, whenSessionEnds: () => {}, whenRevoked: () => {}, remote: (o: string) => ({ base: o }),
  api: async (method: string, path: string, body: any, to?: any) => {
    srv.calls.push({ method, path, body, to });
    if (path.startsWith("/api/auth/params")) return { alg: "argon2id13", v: 1, ops: 3, mem: 64 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" };
    const next = srv.answers.shift();
    if (!next) throw new Error("unexpected " + path);
    return next();
  },
}));

const bundle = { user: { id: "u1", email: "a@x.org", role: "user" }, csrf: "c", kdf: { ops: 3 }, wrapped_master_pw: "w", wrapped_privkey: "", pubkey: "" };
const CLAIM = { token: "TOKEN", kind: "signin", email: "a@x.org", display_name: "Company login", expires_in: 600 };
const fail = (status: number, msg: string, code = "", body: unknown = null) => () => { throw new ApiError(status, msg, "", code, body ?? { code, error: msg }); };

describe("single sign-on requests", () => {
  beforeEach(() => { vi.resetModules(); srv.calls = []; srv.answers = []; });

  it("asks the configured server whether it offers single sign-on; off when it can't say", async () => {
    const sso = await import("./sso");
    srv.answers.push(() => ({ enabled: true, display_name: "Company login", mode: "optional", signup: false }));
    expect(await sso.ssoInfo("https://photos.example.org")).toMatchObject({ enabled: true, display_name: "Company login" });
    expect(srv.calls[0]).toMatchObject({ method: "GET", path: "/api/auth/sso", to: { base: "https://photos.example.org" } });
    srv.answers.push(fail(404, "not found"));
    expect(await sso.ssoInfo("https://photos.example.org")).toEqual({ enabled: false });
    srv.answers.push(() => ({ enabled: "yes" }));
    expect(await sso.ssoInfo("https://photos.example.org")).toEqual({ enabled: false });
  });

  it("names the identity provider as the server does, the default in the app's words", async () => {
    const sso = await import("./sso");
    expect(sso.nameOf("Company login")).toBe("Company login");
    expect(sso.nameOf("single sign-on")).toBe("single sign-on");
    expect(sso.nameOf("")).toBe("single sign-on");
    expect(sso.nameOf(undefined)).toBe("single sign-on");
    expect(sso.nameOf(42)).toBe("single sign-on");
  });

  it("claims with the code and the verifier, and forgets the verifier", async () => {
    const sso = await import("./sso");
    srv.answers.push(() => CLAIM);
    const got = { code: "C".repeat(43), verifier: "V".repeat(43) };
    expect(await sso.claim(got)).toEqual(CLAIM);
    expect(srv.calls[0]).toEqual({ method: "POST", path: "/api/auth/sso/claim", body: { code: "C".repeat(43), verifier: "" }, to: undefined });
    expect(got.verifier).toBe("");
  });

  it("sends exactly the code and verifier it got (checked at the moment of sending)", async () => {
    const sso = await import("./sso");
    let sent: unknown;
    srv.answers.push(() => { sent = JSON.parse(JSON.stringify(srv.calls[0].body)); return CLAIM; });
    await sso.claim({ code: "C".repeat(43), verifier: "V".repeat(43) });
    expect(sent).toEqual({ code: "C".repeat(43), verifier: "V".repeat(43) });
  });

  it("puts the claim's refusals in plain words; an answer that isn't a claim fails", async () => {
    const sso = await import("./sso");
    srv.answers.push(fail(401, "this single sign-on expired; start again", "sso_expired"));
    await expect(sso.claim({ code: "c", verifier: "v" })).rejects.toBeInstanceOf(sso.SsoEnded);
    srv.answers.push(fail(429, "too many attempts, try later"));
    await expect(sso.claim({ code: "c", verifier: "v" })).rejects.toThrow("Too many tries. Wait a while, then try again.");
    srv.answers.push(() => ({ token: "", kind: "signin", email: "a@x.org" }));
    await expect(sso.claim({ code: "c", verifier: "v" })).rejects.toThrow(/didn't work/);
    srv.answers.push(() => ({ token: "t", kind: "admin", email: "a@x.org" }));
    await expect(sso.claim({ code: "c", verifier: "v" })).rejects.toThrow(/didn't work/);
  });

  it("knows an account that must sign in through the identity provider", async () => {
    const sso = await import("./sso");
    const req = new ApiError(403, "x", "", "sso_required", { code: "sso_required", display_name: "Company login" });
    expect(sso.ssoRequired(req)).toEqual({ name: "Company login" });
    expect(sso.ssoRequired(new ApiError(403, "x", "", "sso_required", { code: "sso_required" }))).toEqual({ name: "single sign-on" });
    expect(sso.ssoRequired(new ApiError(403, "x", "", "second_step_required"))).toBeNull();
    expect(sso.ssoRequired(new ApiError(401, "x", "", "sso_required"))).toBeNull();
    expect(sso.ssoRequired(new Error("x"))).toBeNull();
  });
});

describe("the password step after single sign-on", () => {
  beforeEach(() => { vi.resetModules(); srv.calls = []; srv.answers = []; store.clear(); });

  it("is the normal sign-in with the token added", async () => {
    const s = await import("./session");
    srv.answers.push(() => bundle);
    expect(await s.login("A@x.org", "pw", "TOKEN")).toBeNull();
    expect(srv.calls[1]).toMatchObject({ path: "/api/auth/login", body: { email: "a@x.org", auth: "AUTH", sso: "TOKEN" } });
    expect(s.session().phase).toBe("unlocked");
    expect([...keys.kek]).toEqual([0, 0]);
  });

  it("a normal sign-in sends no sso field", async () => {
    const s = await import("./session");
    srv.answers.push(() => bundle);
    await s.login("a@x.org", "pw");
    expect(srv.calls[1].body).toEqual({ email: "a@x.org", auth: "AUTH" });
  });

  it("a wrong password stays a wrong password (the token is good for another try)", async () => {
    const s = await import("./session");
    const sso = await import("./sso");
    srv.answers.push(fail(401, "Wrong e-mail or password."));
    const e = await s.login("a@x.org", "pw", "TOKEN").catch((x) => x);
    expect(e).not.toBeInstanceOf(sso.SsoEnded);
    expect(e.message).toBe("Wrong e-mail or password.");
    srv.answers.push(() => bundle);
    expect(await s.login("a@x.org", "pw2", "TOKEN")).toBeNull();
    expect(srv.calls.filter((c) => c.path === "/api/auth/login").map((c) => c.body.sso)).toEqual(["TOKEN", "TOKEN"]);
  });

  it("an ended token or an identity provider account linked elsewhere means starting over", async () => {
    const s = await import("./session");
    const sso = await import("./sso");
    srv.answers.push(fail(401, "this single sign-on expired; start again", "sso_expired"));
    await expect(s.login("a@x.org", "pw", "TOKEN")).rejects.toBeInstanceOf(sso.SsoEnded);
    srv.answers.push(fail(409, "linked elsewhere", "sso_linked_elsewhere"));
    await expect(s.login("a@x.org", "pw", "TOKEN")).rejects.toThrow(/already linked to another account here/);
    expect([...keys.kek]).toEqual([0, 0]);
  });

  it("goes on with the two-step step as usual; a link refused there ends it", async () => {
    const s = await import("./session");
    srv.answers.push(fail(401, "code needed", "two_factor_required", { code: "two_factor_required", pending: "P", totp: true, passkey: false }));
    const step = await s.login("a@x.org", "pw", "TOKEN");
    expect(step).not.toBeNull();
    srv.answers.push(fail(409, "linked elsewhere", "sso_linked_elsewhere"));
    await expect(step!.finish("123456")).rejects.toBeInstanceOf(s.CodeExpired);
    expect(srv.calls[srv.calls.length - 1]).toMatchObject({ path: "/api/auth/login/2fa", body: { pending: "P", code: "123456" } });
    await expect(step!.finish("123456")).rejects.toBeInstanceOf(s.CodeExpired); // over: nothing sent again
    expect([...keys.kek]).toEqual([0, 0]);
  });

  it("a password sign-in of an account that must use single sign-on keeps the server's answer for the screen", async () => {
    const s = await import("./session");
    const sso = await import("./sso");
    srv.answers.push(fail(403, "x", "sso_required", { code: "sso_required", display_name: "Company login", error: "x" }));
    const e = await s.login("a@x.org", "pw").catch((x) => x);
    expect(sso.ssoRequired(e)).toEqual({ name: "Company login" });
  });
});
