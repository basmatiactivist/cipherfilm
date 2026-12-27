import { describe, expect, it, vi } from "vitest";
import v from "../../tools/decrypt/testdata/handoff.json";

// Android's own passkey dialog: an ordinary answer (a second step) gets only what a sign-in needs from the server, and
// nothing an extension gave goes back to it (a server could otherwise ask for the PRF secret that opens a passkey's copy
// of the master key).
const native = vi.hoisted(() => ({ asked: [] as any[], made: [] as any[], prf: { enabled: true } as any, refuse: false }));
// the browser route (passkeyHandoff.ts): whether it is remembered for the host, and what went through it
const hand = vi.hoisted(() => ({ viaPage: [] as string[], server: "https://photos.example.org", keys: undefined as any, page: null as null | ((keys: any) => Promise<any>) }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    passkeyCreate: async (json: string) => {
      native.made.push(JSON.parse(json));
      return JSON.stringify({ id: "n", rawId: "n", type: "public-key", response: {}, clientExtensionResults: native.prf === undefined ? {} : { prf: native.prf } });
    },
    passkeyGet: async (json: string) => {
      native.asked.push(JSON.parse(json));
      if (native.refuse) throw Object.assign(new Error("cannot be validated"), { code: "ERR_PASSKEY" });
      return JSON.stringify({ id: "k", rawId: "k", type: "public-key", response: {}, clientExtensionResults: { prf: { results: { first: "c2VjcmV0" } } } });
    },
  },
}));
const sent = vi.hoisted(() => ({ calls: [] as [string, string, unknown][] }));
vi.mock("./api", () => ({ api: async (m: string, path: string, body?: unknown) => { sent.calls.push([m, path, body]); return { options: { challenge: "x" } }; }, server: () => hand.server }));
vi.mock("./passkeyHandoff", async (orig) => {
  const real = await orig<typeof import("./passkeyHandoff")>();
  return {
    hostOf: real.hostOf, privateHost: real.privateHost,
    viaBrowser: real.viaBrowser,
    viaBrowserPasskey: async (srv: string, _op: string, _o: unknown, _p: unknown, keys?: unknown) => { hand.viaPage.push(srv); hand.keys = keys; return hand.page ? hand.page(keys) : {}; },
  };
});
vi.mock("./twoStep", () => ({ passkeyFor: () => true, passkeyTrouble: (e: { code?: string }) => (e?.code === "ERR_PASSKEY" ? "server" : "other") }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { scheme: "cipherfilm" } } }));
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

describe("the unlock's way through the browser (its page sees the secret that opens the master key)", () => {
  const options = { challenge: "abc", rpId: "photos.example.org", allowCredentials: [{ id: "k", type: "public-key" }] };
  const reset = () => Object.assign(hand, { viaPage: [], server: "https://photos.example.org" });

  it("a server Android refuses: only after the person said yes, and never remembered", async () => {
    reset();
    native.refuse = true;
    const asked: number[] = [];
    pk.setAskBrowser(async () => { asked.push(1); return false; });
    await expect(pk.passkeyWithSecret(options)).rejects.toThrow(/couldn't check this server/);
    expect(hand.viaPage).toEqual([]);
    pk.setAskBrowser(async () => { asked.push(1); return true; });
    await pk.passkeyWithSecret(options);
    expect(hand.viaPage).toEqual(["https://photos.example.org"]);
    expect(asked).toHaveLength(2);
    native.refuse = false;
    pk.setAskBrowser(null);
  });

  it("an ordinary prompt (a second step) Android refuses: the browser only after a yes, each time, never remembered", async () => {
    reset();
    native.refuse = true;
    const asked: number[] = [];
    pk.setAskBrowser(async () => { asked.push(1); return false; });
    await expect(pk.getPasskey(options)).rejects.toThrow(/couldn't check this server/);
    expect(hand.viaPage).toEqual([]);
    pk.setAskBrowser(async () => { asked.push(1); return true; });
    await pk.getPasskey(options);
    await pk.getPasskey(options);
    expect(asked).toHaveLength(3); // asked again every time
    expect(hand.viaPage).toEqual(["https://photos.example.org", "https://photos.example.org"]);
    // Android works again: its own dialog, nothing remembered from before
    native.refuse = false;
    native.asked.length = 0; hand.viaPage = [];
    pk.setAskBrowser(async () => { throw new Error("not to be asked"); });
    await pk.getPasskey(options);
    await pk.passkeyWithSecret(options);
    expect(native.asked).toHaveLength(2);
    expect(hand.viaPage).toEqual([]);
    pk.setAskBrowser(null);
  });

  it("a *.ts.net server (it may be published to the internet) gets Android's dialog first and the question before the browser", async () => {
    reset();
    hand.server = "https://photos.tail1234.ts.net";
    native.refuse = true;
    native.asked.length = 0;
    pk.setAskBrowser(async () => false);
    await expect(pk.passkeyWithSecret({ ...options, rpId: "photos.tail1234.ts.net" })).rejects.toThrow();
    await expect(pk.getPasskey({ ...options, rpId: "photos.tail1234.ts.net" })).rejects.toThrow();
    expect(native.asked).toHaveLength(2);
    expect(hand.viaPage).toEqual([]);
    // a server only in the tailnet still works: after a yes
    pk.setAskBrowser(async () => true);
    await pk.getPasskey({ ...options, rpId: "photos.tail1234.ts.net" });
    expect(hand.viaPage).toEqual(["https://photos.tail1234.ts.net"]);
    native.refuse = false;
    pk.setAskBrowser(null);
  });

  it("a server on a private network goes through the browser at once (Android can't check it)", async () => {
    reset();
    hand.server = "https://nas.local";
    native.asked.length = 0;
    await pk.passkeyWithSecret({ ...options, rpId: "nas.local" });
    expect(hand.viaPage).toEqual(["https://nas.local"]);
    expect(native.asked).toEqual([]);
    // a public name that only starts like a private address is no private network
    reset();
    hand.server = "https://fd.example.org";
    native.refuse = true;
    pk.setAskBrowser(async () => false);
    await expect(pk.passkeyWithSecret({ ...options, rpId: "fd.example.org" })).rejects.toThrow();
    expect(hand.viaPage).toEqual([]);
    native.refuse = false;
    pk.setAskBrowser(null);
  });
});

// The hand-off's one-time key (docs/CRYPTO.md section 5): X-Wing only; the page is simulated with the web's own code
// (crypto/handoff.ts).
describe("the secret through the browser", () => {
  const options = { challenge: "abc", rpId: "nas.local", allowCredentials: [{ id: "k", type: "public-key" }] };
  const b64u = (s: any, u: Uint8Array) => s.to_base64(u, s.base64_variants.URLSAFE_NO_PADDING);
  const unb64u = (s: any, v: string) => s.from_base64(v, s.base64_variants.URLSAFE_NO_PADDING);

  it("sends only the one-time X-Wing key and opens what the page sealed with it", async () => {
    const { getSodium } = await import("@crypto/sodium");
    const { handoffSeal, HANDOFF_XPK_B64_LEN } = await import("@crypto/handoff");
    const s = await getSodium();
    const secret = s.randombytes_buf(32);
    hand.server = "https://nas.local";
    hand.page = async (keys) => {
      const sealed = handoffSeal(s, secret, { xpk: unb64u(s, keys.xpk) });
      expect(Object.keys(sealed)).toEqual(["sealed_prf3"]);
      return { id: "k", response: {}, sealed_prf3: b64u(s, sealed.sealed_prf3) };
    };
    const got = await pk.passkeyWithSecret(options);
    expect(Object.keys(hand.keys)).toEqual(["xpk"]); // no X25519 key any more
    expect(hand.keys.xpk).toHaveLength(HANDOFF_XPK_B64_LEN);
    expect(s.to_hex(got.secret!)).toBe(s.to_hex(secret));
    // the sealed secret never goes on with the answer to the server
    expect(got.answer).toEqual({ id: "k", response: {} });
    // a fresh key for every request
    const first = hand.keys.xpk;
    await pk.passkeyWithSecret(options);
    expect(hand.keys.xpk).not.toBe(first);
  });

  it("takes no X25519 form (a page from 2.15.0 or before), and nothing sealed to another key", async () => {
    const { getSodium } = await import("@crypto/sodium");
    const { sealPrf } = await import("@crypto/handoff");
    const s = await getSodium();
    const secret = s.randombytes_buf(32);
    hand.server = "https://nas.local";
    // an older page's X25519 box: not opened, and never passed on to the server
    const c = s.crypto_box_keypair();
    hand.page = async () => ({ id: "k", response: {}, sealed_prf: b64u(s, s.crypto_box_seal(secret, c.publicKey)) });
    let got = await pk.passkeyWithSecret(options);
    expect(got.secret).toBeNull();
    expect(got.answer).toEqual({ id: "k", response: {} });
    // sealed to another key, or nothing sealed: no secret
    hand.page = async () => ({ id: "k", response: {}, sealed_prf3: b64u(s, sealPrf(s, secret, (await import("@crypto/handoff")).handoffKeyPair(s).pk)) });
    got = await pk.passkeyWithSecret(options);
    expect(got.secret).toBeNull();
    expect(got.answer).toEqual({ id: "k", response: {} });
    hand.page = async () => ({ id: "k", response: {}, sealed_prf3: "not base64!" });
    expect((await pk.passkeyWithSecret(options)).secret).toBeNull();
    hand.page = async () => ({ id: "k", response: {} });
    expect((await pk.passkeyWithSecret(options)).secret).toBeNull();
    hand.page = null;
    hand.server = "https://photos.example.org";
  });

  it("says to update the app when the page answers that it is too old, in its own words", () => {
    const e = Object.assign(new Error("This app is too old for passkeys through the browser. Update Cipherfilm, then try again."), { code: "ERR_UPDATE_APP" });
    expect(pk.passkeyError(e).message).toMatch(/^This app is too old .* Update Cipherfilm/);
  });

  it("opens the committed vector (tools/decrypt/testdata/handoff.json)", async () => {
    const { getSodium } = await import("@crypto/sodium");
    const s = await getSodium();
    const secret = pk.openHandoffSecret(s, { sealed3: v.sealed_prf3 }, { pk: unb64u(s, v.kem_pubkey), sk: s.from_hex(v.kem_sk) });
    expect(s.to_hex(secret!)).toBe(v.prf);
    expect(pk.openHandoffSecret(s, { sealed3: v.sealed_prf3 }, { pk: unb64u(s, v.kem_pubkey), sk: s.randombytes_buf(32) })).toBeNull();
  });
});
