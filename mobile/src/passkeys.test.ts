import { describe, expect, it, vi } from "vitest";

// Android's own passkey dialog: an ordinary answer (a second step) gets only what a sign-in needs from the server, and
// nothing an extension gave goes back to it (a server could otherwise ask for the PRF secret that opens a passkey's copy
// of the master key).
const native = vi.hoisted(() => ({ asked: [] as any[] }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    passkeyGet: async (json: string) => {
      native.asked.push(JSON.parse(json));
      return JSON.stringify({ id: "k", rawId: "k", type: "public-key", response: {}, clientExtensionResults: { prf: { results: { first: "c2VjcmV0" } } } });
    },
  },
}));
vi.mock("./api", () => ({ api: async () => ({}), server: () => "https://photos.example.org" }));
vi.mock("./passkeyHandoff", () => ({ viaBrowser: async () => false, rememberBrowser: () => {}, viaBrowserPasskey: async () => ({}) }));
vi.mock("./twoStep", () => ({ passkeyFor: () => true, passkeyTrouble: () => "other" }));
vi.mock("./i18n", () => ({ t: (s: string) => s }));
vi.mock("@crypto/sodium", () => ({ getSodium: async () => ({}) }));
vi.mock("@crypto/account", () => ({ prfSalt: () => new Uint8Array(32) }));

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
