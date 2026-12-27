import { describe, expect, it, vi } from "vitest";
import { getSodium, b64, unb64 } from "@crypto/sodium";
import { joinMacOk, pairCode, pairLink, sealHandover, type PairLink } from "@crypto/pair";
import { holdAddress, isPairAddress, join, onAddress, PairFailed, readCode, takeAddress, type PairIO } from "./pair";

// The phone's side of connecting with the web's QR code (pair.ts), against a stand-in server and web that run the
// shared crypto as the browser does (web/src/pair.ts).
const s = await getSodium();
const ID = "0123456789abcdef0123456789abcdef";
const USER = "fedcba9876543210fedcba9876543210";

function setup() {
  const secret = s.randombytes_buf(32);
  const link = (async () => (await readCode(pairLink(s, "https://photos.example.org", ID, secret)))!)();
  return { secret, link };
}

/** The server, and the browser behind it holding the QR code's secret. */
function world(secret: Uint8Array, o: { deny?: boolean; forge?: boolean; otherUser?: boolean; otherEmail?: boolean; polls?: number; flaky?: number } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  let joined: { pubkey: string; device_name: string; mac: string } | null = null;
  let box = "", claimHash = "";
  let polls = 0, flaky = o.flaky ?? 0;
  const master = s.randombytes_buf(32);
  const err = (status: number, code: string) => Object.assign(new Error(code), { status, code });
  const io: PairIO = {
    name: "Test phone (Android app)",
    sleep: async () => {},
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (path.endsWith("/join")) {
        joined = body as any;
        // the browser checks it and, as the person allows it, seals
        const pk = unb64(s, joined!.pubkey);
        expect(joinMacOk(s, secret, ID, pk, joined!.device_name, unb64(s, joined!.mac))).toBe(true);
        const claim = s.randombytes_buf(32);
        claimHash = s.to_hex(claim);
        const key = o.forge ? s.randombytes_buf(32) : secret; // a server making its own box knows no secret
        box = b64(s, sealHandover(s, key, ID, pk, { masterKey: master, claim, userId: USER, email: "a@x.org" }));
        return { expires_at: 1 };
      }
      if (path.endsWith("/box")) {
        if (flaky > 0) { flaky--; throw err(0, ""); }
        if (o.deny) throw err(403, "pair_denied");
        if (++polls < (o.polls ?? 2)) return { state: "joined" };
        return { state: "approved", box };
      }
      if (path.endsWith("/claim")) {
        expect(s.to_hex(unb64(s, (body as any).claim))).toBe(claimHash);
        return { user: { id: o.otherUser ? "00000000000000000000000000000000" : USER, email: o.otherEmail ? "b@x.org" : "A@x.org" }, csrf: "c" };
      }
      throw new Error("unexpected " + path);
    },
  };
  return { io, calls, master, joined: () => joined };
}

/** The person's answer to "Sign in as <e-mail> on <host>?", with what it was asked about. */
const yes = (asked: { email: string; userId: string }[] = []) => async (who: { email: string; userId: string }) => { asked.push(who); return true; };

describe("connecting the phone with the web's QR code", () => {
  it("joins with a fresh key, shows the web's code, and gets the master key once allowed", async () => {
    const { secret, link } = setup();
    const w = world(secret, { polls: 3 });
    const j = await join(await link, w.io);
    // the code the web shows for this phone's key
    expect(j.code).toBe(pairCode(s, secret, ID, unb64(s, w.joined()!.pubkey)));
    expect(w.joined()!.device_name).toBe("Test phone (Android app)");
    // the secret never goes to the server
    expect(JSON.stringify(w.calls)).not.toContain(b64(s, secret));
    const asked: { email: string; userId: string }[] = [];
    const { me, masterKey } = await j.finish(yes(asked));
    // asked with the account the web sealed for, before the claim
    expect(asked).toEqual([{ email: "a@x.org", userId: USER }]);
    expect(me.user.id).toBe(USER);
    expect(s.to_hex(masterKey)).toBe(s.to_hex(w.master));
    expect(w.calls.map((c) => c.path.split("/").pop())).toEqual(["join", "box", "box", "box", "claim"]);
    // the master key never travels in the clear
    expect(JSON.stringify(w.calls)).not.toContain(b64(s, w.master));
  });

  it("lets the app clear another server's account before the claim, never before the box opened", async () => {
    // session.ts clears the phone's cookies there: after the claim it would delete the new session's cookie
    const { secret, link } = setup();
    const w = world(secret);
    const order: string[] = [];
    const call = w.io.call;
    w.io.call = async (m, p, b) => { order.push(p.split("/").pop()!); return call(m, p, b); };
    w.io.beforeClaim = async () => { order.push("beforeClaim"); };
    await (await join(await link, w.io)).finish(async () => true);
    expect(order.slice(-2)).toEqual(["beforeClaim", "claim"]);

    for (const o of [{ forge: true }, { deny: true }]) {
      const bad = world(secret, o);
      let called = false;
      bad.io.beforeClaim = async () => { called = true; };
      await expect((await join(await link, bad.io)).finish(async () => true)).rejects.toBeInstanceOf(PairFailed);
      expect(called).toBe(false);
    }
  });

  it("refuses a box the server made: it can't be the browser's without the secret", async () => {
    const { secret, link } = setup();
    const w = world(secret, { forge: true });
    const j = await join(await link, w.io);
    await expect(j.finish(yes())).rejects.toMatchObject({ why: "forged" });
    expect(w.calls.some((c) => c.path.endsWith("/claim"))).toBe(false);
  });

  it("says when it was declined, used or expired", async () => {
    const { secret, link } = setup();
    const denied = world(secret, { deny: true });
    await expect((await join(await link, denied.io)).finish(yes())).rejects.toMatchObject({ why: "denied" });
    const gone: PairIO = { name: "P", sleep: async () => {}, call: async () => { throw Object.assign(new Error("x"), { status: 404, code: "pair_gone" }); } };
    const e = await join(await link, gone).catch((x) => x);
    expect(e).toBeInstanceOf(PairFailed);
    expect(e.why).toBe("gone");
    expect(e.message).toMatch(/expired or was already used/);
  });

  it("waits through a dropped connection, and gives up after the server's time", async () => {
    const { secret, link } = setup();
    const w = world(secret, { flaky: 3 });
    const { me } = await (await join(await link, w.io)).finish(yes());
    expect(me.user.id).toBe(USER);

    const slow = world(secret, { polls: 1e9 });
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    slow.io.sleep = async () => { now += 10_000; };
    try {
      await expect((await join(await link, slow.io)).finish(yes())).rejects.toMatchObject({ why: "timeout" });
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses a session of another account than the one the web sealed for", async () => {
    const { secret, link } = setup();
    const w = world(secret, { otherUser: true });
    await expect((await join(await link, w.io)).finish(yes())).rejects.toMatchObject({ why: "account" });
  });

  it("claims nothing when the person says no to the account it names (a code from someone else's screen)", async () => {
    const { secret, link } = setup();
    const w = world(secret);
    const j = await join(await link, w.io);
    const e = await j.finish(async () => false).catch((x) => x);
    expect(e).toBeInstanceOf(PairFailed);
    expect(e.why).toBe("declined");
    expect(e.message).toMatch(/didn't sign in/);
    expect(w.calls.some((c) => c.path.endsWith("/claim"))).toBe(false);
    // a question that fails counts as no
    const w2 = world(secret);
    await expect((await join(await link, w2.io)).finish(async () => { throw new Error("gone"); })).rejects.toMatchObject({ why: "declined" });
    expect(w2.calls.some((c) => c.path.endsWith("/claim"))).toBe(false);
  });

  it("claims nothing when the screen was left while it asked", async () => {
    const { secret, link } = setup();
    const w = world(secret);
    const j = await join(await link, w.io);
    await expect(j.finish(async () => { j.cancel(); return true; })).rejects.toMatchObject({ why: "gone" });
    expect(w.calls.some((c) => c.path.endsWith("/claim"))).toBe(false);
  });

  it("refuses a session whose e-mail isn't the one the person said yes to", async () => {
    const { secret, link } = setup();
    const w = world(secret, { otherEmail: true });
    await expect((await join(await link, w.io)).finish(yes())).rejects.toMatchObject({ why: "account" });
  });

  it("stops when cancelled", async () => {
    const { secret, link } = setup();
    const w = world(secret, { polls: 5 });
    const j = await join(await link, w.io);
    j.cancel();
    await expect(j.finish(yes())).rejects.toMatchObject({ why: "gone" });
    expect(w.calls.some((c) => c.path.endsWith("/claim"))).toBe(false);
  });

  it("reads only the web's QR code, and keeps the camera app's address for the screen once", async () => {
    const { secret } = setup();
    const text = pairLink(s, "https://photos.example.org:8443", ID, secret);
    const l = (await readCode(text)) as PairLink;
    expect(l.origin).toBe("https://photos.example.org:8443");
    expect(await readCode("http://photos.example.org")).toBeNull();
    expect(await readCode(text.replace("h=https", "h=http"))).toBeNull();
    expect(await readCode("WIFI:S:home;T:WPA;P:secret;;")).toBeNull();
    expect(isPairAddress(text)).toBe(true);
    expect(isPairAddress(text.replace("cipherfilm:", "cipherfilm-test:"))).toBe(true);
    expect(isPairAddress("cipherfilm://passkey#x")).toBe(false);
    expect(isPairAddress("cipherfilm://pairing")).toBe(false);
    holdAddress(text);
    expect(takeAddress()).toBe(text);
    expect(takeAddress()).toBeNull();
    // the screen already open hears of a new address
    const heard: (string | null)[] = [];
    const off = onAddress(() => heard.push(takeAddress()));
    holdAddress(text);
    off();
    holdAddress(text);
    expect(heard).toEqual([text]);
    expect(takeAddress()).toBe(text);
  });
});
