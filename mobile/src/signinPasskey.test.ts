import { beforeEach, describe, expect, it, vi } from "vitest";

// Adding a sign-in passkey (session.ts addSigninPasskey): the master key is wrapped on this phone with the secret the
// new passkey gave for the app's own salt, bound to the e-mail and the id the server named, and only that copy goes to
// the server. Nothing is stored for a passkey without the secret, for an answer of another passkey, or once the app
// locked during the prompts. The passkey prompts and the server are stand-ins; the crypto is the real one.
const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (k: string) => store.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { store.set(k, v); },
  deleteItemAsync: async (k: string) => { store.delete(k); },
  canUseBiometricAuthentication: () => false,
}));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: {} }));
const me = vi.hoisted(() => ({ value: null as any }));
vi.mock("./api", () => ({
  newSignIn: () => {},
  setCsrf: () => {},
  setServer: () => {},
  server: () => "https://photos.example.org",
  whenSessionEnds: () => {},
  whenRevoked: () => {},
  ApiError: class extends Error {},
  api: async (_m: string, path: string) => {
    if (path === "/api/me") return me.value;
    throw new Error("unexpected " + path);
  },
}));
const pk = vi.hoisted(() => ({
  calls: [] as string[],
  prf: true as boolean | undefined,
  rawId: "Y3JlZA",
  secret: null as Uint8Array | null,
  noSecret: false,
  during: () => {},
  added: null as null | { credential: any; wrapped: string },
}));
vi.mock("./passkeys", async (orig) => {
  const real = await orig<typeof import("./passkeys")>();
  return {
    ...real,
    signinBegin: async (proof: unknown) => { pk.calls.push("begin " + JSON.stringify(proof)); return { challenge: "c1" }; },
    createSigninPasskey: async () => { pk.calls.push("create"); return { answer: { id: "Y3JlZA", rawId: "Y3JlZA", clientExtensionResults: {} }, prf: pk.prf }; },
    signinCheck: async (credential: any, name: string) => { pk.calls.push(`check ${name} ${JSON.stringify(credential.clientExtensionResults)}`); return { options: { challenge: "c2" }, cred_id: "Y3JlZA" }; },
    passkeyWithSecret: async () => {
      pk.calls.push("get");
      pk.during();
      if (pk.noSecret) return { answer: { rawId: pk.rawId }, secret: null };
      pk.secret = new Uint8Array(32).fill(9);
      return { answer: { id: pk.rawId, rawId: pk.rawId, response: {}, clientExtensionResults: {} }, secret: pk.secret };
    },
    signinAdd: async (credential: any, wrapped: string) => { pk.calls.push("add"); pk.added = { credential, wrapped }; return { passkey: {} }; },
  };
});

const { getSodium, b64, unb64 } = await import("@crypto/sodium");
const { seal, LABEL } = await import("@crypto/wrap");
const { unlockWithPasskey } = await import("@crypto/account");
const s = await getSodium();
const master = new Uint8Array(32).fill(5);

async function unlocked() {
  vi.resetModules();
  me.value = {
    user: { id: "u1", email: "alice@x.org", role: "user" }, csrf: "c", kdf: {}, wrapped_master_pw: "", pubkey: "",
    wrapped_privkey: b64(s, seal(s, new Uint8Array(32).fill(3), master, LABEL.privkey, "alice@x.org")),
  };
  const session = await import("./session");
  await session.start();
  const st = session.session() as any;
  st.masterKey = new Uint8Array(master);
  st.phase = "unlocked";
  return session;
}

describe("adding a sign-in passkey", () => {
  beforeEach(() => {
    store.clear(); store.set("cf.server", "https://photos.example.org");
    Object.assign(pk, { calls: [], prf: true, rawId: "Y3JlZA", secret: null, noSecret: false, during: () => {}, added: null });
  });

  it("wraps the master key with the passkey's secret, bound to the e-mail and its id, and zeroes the secret", async () => {
    const session = await unlocked();
    await session.addSigninPasskey({ current_auth: "AUTH", code: "123456" }, "Phone");
    expect(pk.calls).toEqual(['begin {"current_auth":"AUTH","code":"123456"}', "create", "check Phone {}", "get", "add"]);
    expect(pk.added!.credential.clientExtensionResults).toEqual({});
    const secret = new Uint8Array(32).fill(9);
    expect([...unlockWithPasskey(s, "alice@x.org", "Y3JlZA", secret, pk.added!.wrapped)]).toEqual([...master]);
    expect(() => unlockWithPasskey(s, "alice@x.org", "b3RoZXI", secret, pk.added!.wrapped)).toThrow();
    expect([...pk.secret!].every((b) => b === 0)).toBe(true);
    expect(unb64(s, pk.added!.wrapped).length).toBe(1 + 24 + 32 + 16);
  });

  it("stops when the new passkey's provider says it has no secret, before the server is told about it", async () => {
    const session = await unlocked();
    pk.prf = false;
    await expect(session.addSigninPasskey({ current_auth: "AUTH" }, "Phone")).rejects.toThrow(/can't sign in on its own.*delete it there/);
    expect(pk.calls).toEqual(['begin {"current_auth":"AUTH"}', "create"]);
  });

  it("stores nothing when the answer brings no secret", async () => {
    const session = await unlocked();
    pk.prf = undefined; // the browser doesn't say
    pk.noSecret = true;
    await expect(session.addSigninPasskey({ current_auth: "AUTH" }, "Phone")).rejects.toThrow(/can't sign in on its own/);
    expect(pk.added).toBeNull();
  });

  it("refuses an answer from another passkey than the one just made", async () => {
    const session = await unlocked();
    pk.rawId = "b3RoZXI";
    await expect(session.addSigninPasskey({ current_auth: "AUTH" }, "Phone")).rejects.toThrow("Use the passkey you just made.");
    expect(pk.added).toBeNull();
    expect([...pk.secret!].every((b) => b === 0)).toBe(true);
  });

  it("stores nothing once the app locked during the prompt (never a copy of a zeroed key)", async () => {
    const session = await unlocked();
    pk.during = () => session.lock();
    await expect(session.addSigninPasskey({ current_auth: "AUTH" }, "Phone")).rejects.toThrow(/locked while the passkey was asked for/);
    expect(pk.added).toBeNull();
  });
});
