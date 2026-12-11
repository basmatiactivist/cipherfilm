import { describe, expect, it, vi } from "vitest";

// Android's own passkey dialog: an ordinary answer (a second step) gets only what a sign-in needs from the server, and
// nothing an extension gave goes back to it (a server could otherwise ask for the PRF secret that opens a passkey's copy
// of the master key).
const native = vi.hoisted(() => ({ asked: [] as any[], made: [] as any[], prf: { enabled: true } as any }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    passkeyCreate: async (json: string) => {
      native.made.push(JSON.parse(json));
      return JSON.stringify({ id: "n", rawId: "n", type: "public-key", response: {}, clientExtensionResults: native.prf === undefined ? {} : { prf: native.prf } });
    },
    passkeyGet: async (json: string) => {
      native.asked.push(JSON.parse(json));
      return JSON.stringify({ id: "k", rawId: "k", type: "public-key", response: {}, clientExtensionResults: { prf: { results: { first: "c2VjcmV0" } } } });
    },
  },
}));
const sent = vi.hoisted(() => ({ calls: [] as [string, string, unknown][] }));
vi.mock("./api", () => ({ api: async (m: string, path: string, body?: unknown) => { sent.calls.push([m, path, body]); return { options: { challenge: "x" } }; }, server: () => "https://photos.example.org" }));
vi.mock("./passkeyHandoff", () => ({ viaBrowser: async () => false, rememberBrowser: () => {}, viaBrowserPasskey: async () => ({}) }));
vi.mock("./twoStep", () => ({ passkeyFor: () => true, passkeyTrouble: () => "other" }));
vi.mock("./i18n", () => ({ t: (s: string) => s }));
vi.mock("@crypto/account", () => ({ prfSalt: () => new Uint8Array(32).fill(7) }));

const pk = await import("./passkeys");

describe("an ordinary passkey answer on Android", () => {
  it("asks without the server's extensions and gives back no extension results", async () => {
    const options = { challenge: "abc", rpId: "photos.example.org", allowCredentials: [{ id: "k", type: "public-key" }], userVerification: "preferred", timeout: 60000,
      extensions: { prf: { eval: { first: "AAAA" } } }, hints: ["x"] };
    const answer = await pk.getPasskey(options);
    expect(native.asked[0]).toEqual({ challenge: "abc", rpId: "photos.example.org", allowCredentials: [{ id: "k", type: "public-key" }], userVerification: "preferred", timeout: 60000 });
    expect(answer.clientExtensionResults).toEqual({});
  });
});

describe("sign-in passkeys", () => {
  it("are made with only the PRF extension asked for, and their answer goes on without any extension results", async () => {
    native.made.length = 0;
    native.prf = { enabled: true };
    const options = { challenge: "abc", rp: { id: "photos.example.org", name: "Cipherfilm" }, user: { id: "dQ", name: "a", displayName: "a" },
      authenticatorSelection: { residentKey: "required", userVerification: "required" }, extensions: { prf: { eval: { first: "AAAA" } }, credProps: true } };
    const made = await pk.createSigninPasskey(options);
    expect(native.made[0].extensions).toEqual({ prf: {} });
    expect(made.prf).toBe(true);
    expect(made.answer.clientExtensionResults).toEqual({});
    native.prf = { enabled: false };
    expect((await pk.createSigninPasskey(options)).prf).toBe(false);
    native.prf = undefined;
    expect((await pk.createSigninPasskey(options)).prf).toBeUndefined();
    native.prf = { enabled: true };
  });

  it("answer with the app's own salt, never the server's, and keep the secret on the phone", async () => {
    native.asked.length = 0;
    const { getSodium } = await import("@crypto/sodium");
    const s = await getSodium();
    const { answer, secret } = await pk.passkeyWithSecret({ challenge: "abc", rpId: "photos.example.org", allowCredentials: [{ id: "k", type: "public-key" }],
      userVerification: "required", extensions: { prf: { eval: { first: "c2VydmVy" } } } });
    expect(native.asked[0].extensions).toEqual({ prf: { eval: { first: s.to_base64(new Uint8Array(32).fill(7), s.base64_variants.URLSAFE_NO_PADDING) } } });
    expect(answer.clientExtensionResults).toEqual({});
    expect(secret).toBeNull(); // the stand-in's "secret" is 6 bytes: not taken as one
  });

  it("talk to their own endpoints", async () => {
    sent.calls.length = 0;
    await pk.signinList();
    await pk.signinBegin({ current_auth: "A", code: "123456" });
    await pk.signinCheck({ id: "n" }, "Phone");
    await pk.signinAdd({ id: "n" }, "W");
    await pk.signinRename("a/b", "New");
    await pk.signinRemove("a/b");
    expect(sent.calls).toEqual([
      ["GET", "/api/me/signin-passkeys", undefined],
      ["POST", "/api/me/signin-passkeys/begin", { current_auth: "A", code: "123456" }],
      ["POST", "/api/me/signin-passkeys/check", { credential: { id: "n" }, name: "Phone" }],
      ["PUT", "/api/me/signin-passkeys", { credential: { id: "n" }, wrapped_master_prf: "W" }],
      ["PATCH", "/api/me/signin-passkeys/a%2Fb", { name: "New" }],
      ["DELETE", "/api/me/signin-passkeys/a%2Fb", {}],
    ]);
  });

  it("compare credential ids in any base64 spelling", () => {
    expect(pk.sameCredId("ab-_cd", "ab+/cd==")).toBe(true);
    expect(pk.sameCredId("abcd", "abce")).toBe(false);
    expect(pk.sameCredId("", "")).toBe(false);
  });

  it("no longer offer the 2.12.0 unlock of a two-step passkey", () => {
    expect("beginUnlock" in pk || "finishUnlock" in pk || "removeUnlock" in pk).toBe(false);
  });
});
