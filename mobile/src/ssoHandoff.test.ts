import { afterEach, describe, expect, it, vi } from "vitest";

// Single sign-on through the browser (ssoHandoff.ts, server/sso.go ssoStart/ssoClaim): the start address, the
// challenge of the verifier, and the answer that comes back to the app's own address: taken only by the request
// whose state it carries, once.
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => {}), deleteItemAsync: vi.fn(async () => {}) }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { scheme: "cipherfilm" } } }));

const h = await import("./ssoHandoff");
const { setSchemeForTests } = await import("./passkeyHandoff");
const { redirectSystemPath } = await import("./app/+native-intent");

const CODE = "Q29kZUZyb21UaGVTZXJ2ZXJfLS0tLS0tLS0tLS0tLS0t"; // 43 base64url characters, as randToken()
const tick = () => new Promise((r) => setTimeout(r, 30));

function phone() {
  const opened: string[] = [];
  const listeners: ((s: string) => void)[] = [];
  let removed = 0;
  return {
    opened, listeners, removed: () => removed,
    p: { openURL: async (u: string) => { opened.push(u); }, onAppState: (f: (s: string) => void) => { listeners.push(f); return { remove() { removed++; } }; }, away() {} },
    state: () => new URL(opened[opened.length - 1]).searchParams.get("s")!,
    challenge: () => new URL(opened[opened.length - 1]).searchParams.get("c")!,
  };
}

afterEach(() => { setSchemeForTests(undefined); vi.useRealTimers(); });

describe("single sign-on through the browser", () => {
  it("makes the challenge as base64url SHA-256 of the verifier (a vector made with Node's crypto, as the server's s256)", async () => {
    expect(await h.challengeOf("dBjftJeZ4CVP-mJ92K1RpkqIRoh4eM1SUBSBNjGgNoE")).toBe("ZePobY9s8bdoctd2ZZN3M9JFVNUZ2pOZLZSmNdQch0M");
  });

  it("makes a fresh 43-character base64url verifier each time", async () => {
    const a = await h.newVerifier(), b = await h.newVerifier();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("starts at the server's own address with the app's name, its state and challenge; https only", () => {
    const ch = "ZePobY9s8bdoctd2ZZN3M9JFVNUZ2pOZLZSmNdQch0M";
    expect(h.startUrl("https://photos.example.org/", "0123456789abcdef0123456789abcdef", ch))
      .toBe(`https://photos.example.org/api/auth/sso/start?app=android&s=0123456789abcdef0123456789abcdef&c=${ch}`);
    setSchemeForTests("cipherfilm-test");
    expect(h.startUrl("https://photos.example.org", "0123456789abcdef", ch)).toContain("?app=android-test&");
    expect(() => h.startUrl("http://photos.example.org", "0123456789abcdef", ch)).toThrow(/https/);
    expect(() => h.startUrl("photos.example.org", "0123456789abcdef", ch)).toThrow();
    expect(() => h.startUrl("https://photos.example.org", "short", ch)).toThrow();
    expect(() => h.startUrl("https://photos.example.org", "0123456789abcdef", "x".repeat(42))).toThrow();
  });

  it("reads the answer only in its exact form", () => {
    const st = "0123456789abcdef0123456789abcdef";
    expect(h.readSsoReturn(`cipherfilm://sso#s=${st}&c=${CODE}`)).toEqual({ state: st, code: CODE });
    expect(h.readSsoReturn(`cipherfilm://sso#s=${st}&error=not_allowed`)).toEqual({ state: st, error: "not_allowed" });
    for (const bad of [
      `cipherfilm://sso#c=${CODE}`, `cipherfilm://sso#s=${st}`, `cipherfilm://sso#s=short&c=${CODE}`, `cipherfilm://sso#s=${st}&c=short`,
      `cipherfilm://sso#s=${st}&c=${CODE}&x=1`, `cipherfilm://sso#s=${st}&c=${CODE}%20`, `cipherfilm://sso#s=${st}&error=Not-Allowed`,
      `cipherfilm://sso#s=${st}&c=${"A".repeat(101)}`, `cipherfilm://sso?s=${st}&c=${CODE}`, "cipherfilm://sso",
    ]) expect(h.readSsoReturn(bad), bad).toBeNull();
  });

  it("knows its own return address only", () => {
    expect(h.isSsoReturn("cipherfilm://sso#s=x")).toBe(true);
    expect(h.isSsoReturn("CIPHERFILM://SSO#s=x")).toBe(true);
    expect(h.isSsoReturn("cipherfilm://ssofoo#s=x")).toBe(false);
    expect(h.isSsoReturn("cipherfilm-test://sso#s=x")).toBe(false);
    expect(h.isSsoReturn("other://sso#s=x")).toBe(false);
    expect(h.isSsoReturn("cipherfilm://passkey#s=x")).toBe(false);
    setSchemeForTests("cipherfilm-test");
    expect(h.isSsoReturn("cipherfilm-test://sso#s=x")).toBe(true);
    expect(h.isSsoReturn("cipherfilm://sso#s=x")).toBe(false);
  });

  it("is routed to the waiting sign-in without navigating anywhere", async () => {
    const ph = phone();
    const p = h.viaBrowserSso("https://photos.example.org", ph.p);
    await tick();
    expect(redirectSystemPath({ path: `cipherfilm://sso#s=${ph.state()}&c=${CODE}`, initial: false })).toBe("");
    const got = await p;
    expect(got.code).toBe(CODE);
    expect(await h.challengeOf(got.verifier)).toBe(ph.challenge());
    expect(redirectSystemPath({ path: "cipherfilm://sso#junk", initial: false })).toBe("");
  });

  it("gives the code only to the request whose state it carries, and only once", async () => {
    const ph = phone();
    const p = h.viaBrowserSso("https://photos.example.org", ph.p);
    await tick();
    expect(ph.opened[0].startsWith("https://photos.example.org/api/auth/sso/start?app=android&s=")).toBe(true);
    expect(ph.state()).toMatch(/^[0-9a-f]{32}$/);
    expect(ph.challenge()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    h.ssoReturned(`cipherfilm://sso#s=${"f".repeat(32)}&c=${CODE}`); // a made-up state: ignored
    await tick();
    expect(settled).toBe(false);
    h.ssoReturned(`cipherfilm://sso#s=${ph.state()}&c=${CODE}`);
    await expect(p).resolves.toMatchObject({ code: CODE });
    expect(ph.removed()).toBe(1);
    // the same answer again: nobody waits for it any more, and a later request has another state
    const ph2 = phone();
    const p2 = h.viaBrowserSso("https://photos.example.org", ph2.p);
    await tick();
    expect(ph2.state()).not.toBe(ph.state());
    h.ssoReturned(`cipherfilm://sso#s=${ph.state()}&c=${CODE}`);
    let settled2 = false;
    p2.then(() => { settled2 = true; }, () => { settled2 = true; });
    await tick();
    expect(settled2).toBe(false);
    h.ssoReturned(`cipherfilm://sso#s=${ph2.state()}&error=cancelled`);
    await expect(p2).rejects.toMatchObject({ reason: "cancelled", message: "The sign-in was cancelled at your identity provider." });
  });

  it("gives each reason from the server's list its own sentence, and any other a general one", async () => {
    const all = ["expired", "cancelled", "failed", "disabled", "busy", "not_allowed", "unverified_email", "no_account", "linked_elsewhere", "setup"];
    const words = all.map((c) => h.ssoErrorMessage(c));
    expect(new Set(words).size).toBe(all.length);
    expect(words).not.toContain(h.ssoErrorMessage("something_new"));
    const ph = phone();
    const p = h.viaBrowserSso("https://photos.example.org", ph.p);
    await tick();
    h.ssoReturned(`cipherfilm://sso#s=${ph.state()}&error=no_account`);
    await expect(p).rejects.toThrow(/no account here/);
  });

  it("a newer request replaces an older one", async () => {
    const a = phone(), b = phone();
    const pa = h.viaBrowserSso("https://photos.example.org", a.p);
    await tick();
    const pb = h.viaBrowserSso("https://photos.example.org", b.p);
    await expect(pa).rejects.toMatchObject({ reason: "left" });
    h.ssoReturned(`cipherfilm://sso#s=${a.state()}&c=${CODE}`); // the older one's answer: nobody takes it
    h.ssoReturned(`cipherfilm://sso#s=${b.state()}&c=${CODE}`);
    await expect(pb).resolves.toMatchObject({ code: CODE });
  });

  it("coming back to the app without an answer counts as cancelled after a short grace; an answer within it wins", async () => {
    const ph = phone();
    const p = h.viaBrowserSso("https://photos.example.org", ph.p);
    await tick();
    ph.listeners[0]("active"); // never left: nothing happens
    ph.listeners[0]("background");
    ph.listeners[0]("active");
    await expect(p).rejects.toMatchObject({ reason: "left" });

    const ph2 = phone();
    const p2 = h.viaBrowserSso("https://photos.example.org", ph2.p);
    await tick();
    ph2.listeners[0]("background");
    ph2.listeners[0]("active");
    h.ssoReturned(`cipherfilm://sso#s=${ph2.state()}&c=${CODE}`);
    await expect(p2).resolves.toMatchObject({ code: CODE });
  });

  it("stops waiting after ten minutes", async () => {
    const ph = phone();
    const p = h.viaBrowserSso("https://photos.example.org", ph.p);
    await tick();
    vi.useFakeTimers();
    // the timers were set before fake timers: start one under them to check the length
    const pf = h.viaBrowserSso("https://photos.example.org", ph.p);
    await expect(p).rejects.toMatchObject({ reason: "left" }); // replaced
    await vi.advanceTimersByTimeAsync(0);
    let done = false;
    pf.catch(() => { done = true; });
    await vi.advanceTimersByTimeAsync(h.WAIT_MS - 1000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pf).rejects.toMatchObject({ reason: "timeout" });
  });

  it("fails at once when the browser can't be opened", async () => {
    const p = h.viaBrowserSso("https://photos.example.org", { openURL: async () => { throw new Error("no browser"); }, onAppState: () => ({ remove() {} }), away() {} });
    await expect(p).rejects.toMatchObject({ reason: "left" });
  });

  it("refuses a server without https before opening anything", async () => {
    const ph = phone();
    await expect(h.viaBrowserSso("http://photos.example.org", ph.p)).rejects.toThrow(/https/);
    expect(ph.opened).toEqual([]);
  });
});
