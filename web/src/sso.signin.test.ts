import { beforeEach, describe, expect, it, vi } from "vitest";

// Single sign-on's password step and sign-up (server/sso.go): the normal sign-in with the round trip's token, and the
// invite's account creation sent to the SSO sign-up instead. A stand-in server answers as server/sso.go does.
const server = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body: any }[],
  auth: "auth:right",
  tokens: new Set<string>(),
  required: false, // the account signs in through the identity provider only
  twoStep: false,
  linkedElsewhere: false,
  signupAnswer: 201 as number,
}));

vi.mock("./api", async () => {
  const real = await vi.importActual<typeof import("./api")>("./api");
  const E = real.ApiError;
  return {
    ApiError: E,
    setCsrf: () => {},
    dropRequests: () => {},
    api: async (method: string, path: string, body: any) => {
      server.calls.push({ method, path, body });
      const me = () => ({ csrf: "c", session_id: "s", user: { id: "u", email: "a@x.org", role: "user" }, kdf: { alg: "argon2id13", v: 1, ops: 3, mem: 64 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" }, wrapped_master_pw: "m7" });
      if (path.startsWith("/api/auth/params")) return { alg: "argon2id13", v: 1, ops: 3, mem: 64 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" };
      if (path === "/api/auth/login") {
        if (body.auth !== server.auth) throw new E(401, "Wrong e-mail or password.");
        if (body.sso !== undefined) {
          if (!server.tokens.delete(body.sso)) throw new E(401, "This single sign-on expired; start again.", { code: "sso_expired" });
        } else if (server.required) {
          throw new E(403, "This account signs in with Company login; your password then unlocks it.", { code: "sso_required", display_name: "Company login" });
        }
        if (server.twoStep) throw new E(401, "Enter a code.", { code: "two_factor_required", pending: "p", totp: true, passkey: false });
        if (server.linkedElsewhere) throw new E(409, "Linked elsewhere.", { code: "sso_linked_elsewhere" });
        return me();
      }
      if (path === "/api/auth/login/2fa") {
        if (server.linkedElsewhere) throw new E(409, "Linked elsewhere.", { code: "sso_linked_elsewhere" });
        return me();
      }
      if (path === "/api/auth/sso/signup") {
        if (!server.tokens.delete(body.token)) throw new E(401, "This single sign-on expired; start again.", { code: "sso_expired" });
        if (server.signupAnswer === 409) throw new E(409, "An account with this e-mail already exists.");
        return me();
      }
      if (path === "/api/auth/sso/claim") {
        if (!server.tokens.size) throw new E(401, "This single sign-on expired; start again.", { code: "sso_expired" });
        return { token: [...server.tokens][0], kind: "signin", email: "a@x.org", display_name: "Company login", expires_in: 600 };
      }
      if (path === "/api/auth/passkey") throw new E(403, "This account signs in with Company login; your password then unlocks it.", { code: "sso_required", display_name: "Company login" });
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
});
vi.mock("./crypto/account", () => ({
  normEmail: (e: string) => e.trim().toLowerCase(),
  createAccount: async (_s: unknown, _email: string, password: string) => ({
    bundle: { kdf: { ops: 3 }, auth: `auth:${password}`, wrapped_master_pw: "m7", wrapped_master_recovery: "r", wrapped_privkey: "p", pubkey: "k", recovery_verifier: "v" },
    masterKey: new Uint8Array([7]), recoveryWords: ["word"],
  }),
  loginProofs: async (_s: unknown, password: string) => ({ auth: `auth:${password}`, kek: new Uint8Array([1]), raise: null }),
  unlockMasterKey: () => new Uint8Array([7]),
  prfSalt: () => new Uint8Array(),
}));
vi.mock("./passkeys", () => ({ getPasskey: async () => ({}), getPasskeyWithSecret: async () => ({ answer: {}, secret: new Uint8Array([1]) }), createPasskeyPRF: async () => ({}), NO_SECRET: "", signinAdd: async () => {}, signinCheck: async () => ({}) }));
vi.mock("./cache", () => ({ clearCaches: () => {} }));
vi.mock("./player", () => ({ clearPlayer: () => {} }));
vi.mock("./items", () => ({ clearUploadMemory: () => {}, forgetDecrypted: () => {}, forgetVersions: () => {} }));
vi.mock("./keep", () => ({ forgetKeptForGood: async () => {}, keepKey: async () => {}, keptKey: async () => null, setKeepOn: () => {} }));
vi.mock("./albums", () => ({ forgetAlbums: () => {} }));
vi.mock("./people/people", () => ({ clearPeople: () => {} }));
vi.mock("./tabs", () => ({ announce: () => {}, sameSession: () => true }));
vi.mock("./noticeAlerts", () => ({ forgetBrowserAlerts: () => {} }));
vi.mock("./kem", () => ({ syncKemPubkey: async () => {}, forgetKemSync: () => {} }));

const posted = (path: string) => server.calls.filter((c) => c.path === path && c.method === "POST").map((c) => c.body);

beforeEach(() => {
  Object.assign(server, { calls: [], auth: "auth:right", tokens: new Set(["tok"]), required: false, twoStep: false, linkedElsewhere: false, signupAnswer: 201 });
  vi.resetModules();
});

describe("the password step after single sign-on", () => {
  it("is the normal sign-in, with the token in the body", async () => {
    const auth = await import("./auth");
    const { mem } = await import("./state");
    expect(await auth.login("A@x.org", "right", "tok")).toBeNull();
    const [body] = posted("/api/auth/login");
    expect(body).toMatchObject({ email: "a@x.org", auth: "auth:right", sso: "tok" });
    expect(mem.masterKey).toEqual(new Uint8Array([7]));
  });

  it("a normal sign-in sends no sso field", async () => {
    const auth = await import("./auth");
    await auth.login("a@x.org", "right");
    expect("sso" in posted("/api/auth/login")[0]).toBe(false);
  });

  it("a wrong password can be tried again with the same token", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    const err = await auth.login("a@x.org", "wrong", "tok").catch((e) => e);
    expect(err).not.toBeInstanceOf(sso.SsoEnded);
    expect(err.message).toMatch(/wrong e-mail or password/i);
    expect(await auth.login("a@x.org", "right", "tok")).toBeNull();
    expect(posted("/api/auth/login").map((b) => b.sso)).toEqual(["tok", "tok"]);
  });

  it("an ended token says start over", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    server.tokens.clear();
    const err = await auth.login("a@x.org", "right", "tok").catch((e) => e);
    expect(err).toBeInstanceOf(sso.SsoEnded);
    expect(err.message).toBe(sso.EXPIRED);
  });

  it("an identity provider account linked elsewhere ends it too", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    server.linkedElsewhere = true;
    const err = await auth.login("a@x.org", "right", "tok").catch((e) => e);
    expect(err).toBeInstanceOf(sso.SsoEnded);
    expect(err.message).toBe(sso.LINKED_ELSEWHERE);
  });

  it("goes on with the account's second step, which can end the single sign-on", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    server.twoStep = true;
    const step = await auth.login("a@x.org", "right", "tok");
    expect(step).not.toBeNull();
    server.linkedElsewhere = true;
    const err = await step!.finish("123456").catch((e) => e);
    expect(err).toBeInstanceOf(auth.CodeExpired);
    expect(err.message).toBe(sso.LINKED_ELSEWHERE);
  });
});

describe("an account that must sign in with single sign-on", () => {
  it("a right password without the token gets the identity provider's name", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    server.required = true;
    const err = await auth.login("a@x.org", "right").catch((e) => e);
    expect(sso.ssoRequired(err)).toEqual({ name: "Company login", message: "This account signs in with Company login; your password then unlocks it." });
  });

  it("the same from a passkey sign-in", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    const err = await auth.loginWithPasskey(Promise.resolve({ options: {}, token: "t" })).catch((e) => e);
    expect(sso.ssoRequired(err)?.name).toBe("Company login");
  });

  it("any other failure is not that", async () => {
    const sso = await import("./sso");
    const { ApiError } = await import("./api");
    expect(sso.ssoRequired(new ApiError(403, "No.", { code: "second_step_required" }))).toBeNull();
    expect(sso.ssoRequired(new Error("x"))).toBeNull();
    // no name from the server: the default one
    expect(sso.ssoRequired(new ApiError(403, "", { code: "sso_required" }))?.name).toBe("single sign-on");
  });
});

describe("creating an account through single sign-on", () => {
  it("posts the invite's key bundle with the token to the SSO sign-up", async () => {
    const auth = await import("./auth");
    const { mem } = await import("./state");
    const k = await auth.ssoSignup("tok", "a@x.org", "right");
    const [body] = posted("/api/auth/sso/signup");
    expect(body).toEqual({ token: "tok", kdf: { ops: 3 }, auth: "auth:right", wrapped_master_pw: "m7", wrapped_master_recovery: "r", wrapped_privkey: "p", pubkey: "k", recovery_verifier: "v" });
    expect(posted("/api/invites/x/accept")).toEqual([]);
    expect(k.words).toEqual(["word"]); // the recovery key is shown next, as after an invite
    expect(mem.masterKey).toEqual(new Uint8Array([7]));
  });

  it("an ended token says start over, without trying to sign in", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    server.tokens.clear();
    const err = await auth.ssoSignup("tok", "a@x.org", "right").catch((e) => e);
    expect(err).toBeInstanceOf(sso.SsoEnded);
    expect(posted("/api/auth/login")).toEqual([]);
  });

  it("an e-mail that has an account meanwhile ends it too", async () => {
    const auth = await import("./auth");
    const sso = await import("./sso");
    server.signupAnswer = 409;
    const err = await auth.ssoSignup("tok", "a@x.org", "right").catch((e) => e);
    expect(err).toBeInstanceOf(sso.SsoEnded);
    expect(err.message).toMatch(/already exists/);
  });
});

describe("claiming the round trip's result", () => {
  it("gives the token for the next step", async () => {
    const sso = await import("./sso");
    expect(await sso.claim()).toMatchObject({ token: "tok", kind: "signin", email: "a@x.org" });
    expect(posted("/api/auth/sso/claim")).toEqual([{}]);
  });

  it("an expired one says start again", async () => {
    const sso = await import("./sso");
    server.tokens.clear();
    const err = await sso.claim().catch((e) => e);
    expect(err).toBeInstanceOf(sso.SsoEnded);
    expect(err.message).toBe(sso.EXPIRED);
  });
});
