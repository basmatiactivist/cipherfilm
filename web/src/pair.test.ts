import { beforeEach, describe, expect, it, vi } from "vitest";

// The web's side of connecting a phone (pair.ts) against a stand-in server that relays what the phone sent, or, as a
// malicious one would, something else. The phone's side is the shared crypto (crypto/pair.ts), as the app runs it.
const server = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body: any }[],
  view: null as any,
  status: 0,
}));

vi.mock("./api", async () => {
  const real = await vi.importActual<typeof import("./api")>("./api");
  return {
    ApiError: real.ApiError,
    setCsrf: () => {},
    dropRequests: () => {},
    api: async (method: string, path: string, body: any) => {
      server.calls.push({ method, path, body });
      if (path === "/api/pair/start") return { id: "0123456789abcdef0123456789abcdef", expires_at: 1000, ttl: 120 };
      if (server.status) throw new real.ApiError(server.status, "gone", { code: "pair_gone" });
      if (method === "GET") return server.view;
      return null;
    },
  };
});

const { getSodium, b64, unb64 } = await import("./crypto/sodium");
const { handoffKeyPair } = await import("./crypto/handoff");
const { joinMac, openHandover, pairCode, parsePairLink } = await import("./crypto/pair");
const { mem } = await import("./state");
const { Sha256 } = await import("./crypto/sha256");
const pair = await import("./pair");
const s = await getSodium();

const USER = "fedcba9876543210fedcba9876543210";

/** The phone: reads the QR code, makes its one-time key and MACs its request, as mobile/src/pair.ts does. */
function phoneJoins(link: string, name = "Test phone (Android app)") {
  const l = parsePairLink(s, link)!;
  const kp = handoffKeyPair(s);
  return { l, kp, name, request: { pubkey: b64(s, kp.pk), device_name: name, mac: b64(s, joinMac(s, l.secret, l.id, kp.pk, name)) } };
}

beforeEach(() => {
  server.calls = [];
  server.view = null;
  server.status = 0;
  mem.me = { user: { id: USER, email: "a@x.org", role: "user" } } as any;
  mem.masterKey = s.randombytes_buf(32);
});

describe("connecting a phone from the web", () => {
  it("shows a code, checks the phone, and seals the master key to it alone", async () => {
    const shown = await pair.showCode("https://photos.example.org");
    expect(shown.link).toMatch(/^cipherfilm:\/\/pair\?h=https%3A%2F%2Fphotos\.example\.org&p=0123456789abcdef0123456789abcdef&s=/);
    // the secret never goes to the server
    expect(JSON.stringify(server.calls)).not.toContain(b64(s, shown.secret));
    server.view = { state: "waiting", expires_at: 1000 };
    expect(await pair.check(shown)).toEqual({ state: "waiting", expiresAt: 1000 });

    const phone = phoneJoins(shown.link);
    server.view = { state: "joined", expires_at: 1100, ...phone.request };
    const polled = await pair.check(shown);
    expect(polled.state).toBe("asking");
    if (polled.state !== "asking") return;
    expect(polled.phone.name).toBe("Test phone (Android app)");
    // the code the phone shows is the one the web shows
    expect(polled.phone.code).toBe(pairCode(s, phone.l.secret, phone.l.id, phone.kp.pk));

    await pair.allow(shown, polled.phone, { current_auth: "proof", code: "123456" });
    const sent = server.calls.at(-1)!;
    expect(sent.method).toBe("POST");
    expect(sent.path).toBe("/api/pair/0123456789abcdef0123456789abcdef/approve");
    expect(sent.body.current_auth).toBe("proof");
    expect(sent.body.code).toBe("123456");
    // the phone opens it: the master key and the user id, and the claim whose hash the server got
    const h = openHandover(s, phone.l.secret, phone.l.id, phone.kp, unb64(s, sent.body.box))!;
    expect(s.to_hex(h.masterKey)).toBe(s.to_hex(mem.masterKey!));
    expect(h.userId).toBe(USER);
    expect(h.email).toBe("a@x.org"); // what the phone asks to sign in as
    expect(b64(s, new Sha256().update(h.claim).digest())).toBe(sent.body.claim_hash);
    // nothing in the clear: not the master key, not the claim
    expect(JSON.stringify(sent.body)).not.toContain(b64(s, mem.masterKey!));
    expect(JSON.stringify(sent.body)).not.toContain(b64(s, h.claim));
    // someone else's key can't open it
    expect(openHandover(s, phone.l.secret, phone.l.id, handoffKeyPair(s), unb64(s, sent.body.box))).toBeNull();

    pair.forget(shown);
    expect(shown.secret.every((b) => b === 0)).toBe(true);
  });

  it("catches a server that swaps the phone's key, and refuses it without asking", async () => {
    const shown = await pair.showCode("https://photos.example.org");
    const phone = phoneJoins(shown.link);
    const evil = handoffKeyPair(s);
    // the phone's MAC with the server's key in place of the phone's
    server.view = { state: "joined", expires_at: 1100, ...phone.request, pubkey: b64(s, evil.pk) };
    expect(await pair.check(shown)).toEqual({ state: "refused" });
    expect(server.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/pair/0123456789abcdef0123456789abcdef" });
    expect(server.calls.some((c) => c.path.endsWith("/approve"))).toBe(false);
  });

  it("refuses a name, a MAC or a key the phone didn't send", async () => {
    const shown = await pair.showCode("https://photos.example.org");
    const phone = phoneJoins(shown.link);
    for (const changed of [
      { device_name: "Admin's laptop" },
      { mac: b64(s, s.randombytes_buf(32)) },
      { mac: "" },
      { pubkey: "not base64!" },
      { pubkey: b64(s, s.randombytes_buf(32)) },
      { device_name: undefined },
    ]) {
      server.calls = [];
      server.view = { state: "joined", expires_at: 1100, ...phone.request, ...changed };
      expect(await pair.check(shown), JSON.stringify(changed)).toEqual({ state: "refused" });
      expect(server.calls.at(-1)?.method).toBe("DELETE");
    }
  });

  it("a phone that joined with a photo of the QR code shows its own code, not the real phone's", async () => {
    const shown = await pair.showCode("https://photos.example.org");
    const real = phoneJoins(shown.link);
    const photo = phoneJoins(shown.link, real.name); // same secret, same name, its own key
    server.view = { state: "joined", expires_at: 1100, ...photo.request };
    const polled = await pair.check(shown);
    // its MAC is right (it has the secret): only the code tells it apart
    expect(polled.state).toBe("asking");
    if (polled.state === "asking") expect(polled.phone.code).not.toBe(pairCode(s, real.l.secret, real.l.id, real.kp.pk));
  });

  it("says when the code is gone, and when the phone was allowed", async () => {
    const shown = await pair.showCode("https://photos.example.org");
    server.view = { state: "approved", expires_at: 1100 };
    expect(await pair.check(shown)).toEqual({ state: "allowed" });
    server.status = 404;
    expect(await pair.check(shown)).toEqual({ state: "gone" });
    await pair.cancel(shown); // already gone: fine
    expect(pair.pairProblem(new (await import("./api")).ApiError(404, "x")).message).toMatch(/expired or was already used/);
  });

  it("never seals a locked library's key", async () => {
    const shown = await pair.showCode("https://photos.example.org");
    const phone = phoneJoins(shown.link);
    server.view = { state: "joined", expires_at: 1100, ...phone.request };
    const polled = await pair.check(shown);
    if (polled.state !== "asking") throw new Error("not asking");
    mem.masterKey = null;
    await expect(pair.allow(shown, polled.phone, { current_auth: "p" })).rejects.toThrow(/Unlock/);
    expect(server.calls.some((c) => c.path.endsWith("/approve"))).toBe(false);
  });
});
