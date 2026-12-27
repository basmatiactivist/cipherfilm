import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIRST_WAIT, FREE, MAX_WAIT, counted, none, readGuesses, waitMs } from "./guesses";

// Wrong passwords checked on the phone only (unlocking, the locked folder's password, Account's prompts): 5 tries,
// then a growing wait, counted in the keystore before each check, so a restart of the app gives no more tries; a right
// password clears it. Crypto, keystore and server are stand-ins.
const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (k: string) => store.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { store.set(k, v); },
  deleteItemAsync: async (k: string) => { store.delete(k); },
  canUseBiometricAuthentication: () => false,
}));
const st = vi.hoisted(() => ({ right: "right", checks: 0 }));
vi.mock("@crypto/sodium", () => ({ getSodium: async () => ({ memzero: (b: Uint8Array) => b.fill(0) }), b64: () => "", unb64: () => new Uint8Array() }));
vi.mock("@crypto/account", () => ({
  normEmail: (e: string) => e.trim().toLowerCase(),
  loginProof: async (_s: unknown, p: string) => { st.checks++; return { auth: "AUTH", kek: new Uint8Array([p === st.right ? 1 : 2]) }; },
  unlockMasterKey: (_s: unknown, _e: string, kek: Uint8Array) => { if (kek[0] !== 1) throw new Error("wrong"); return new Uint8Array([1, 2, 3]); },
}));
vi.mock("@crypto/wrap", () => ({ open: () => new Uint8Array(), LABEL: {} }));
vi.mock("./passkeys", () => ({ getPasskey: async () => ({ id: "k" }) }));
vi.mock("./api", () => ({
  newSignIn: () => {}, ApiError: class extends Error {},
  setCsrf: () => {}, setServer: () => {}, whenSessionEnds: () => {}, whenRevoked: () => {}, remote: () => ({}),
  api: async () => { throw new Error("no request is made"); },
}));

const kdf = { alg: "argon2id13", v: 1, ops: 3, mem: 256 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" };
const me = { user: { id: "u1", email: "a@x.org", role: "user" }, csrf: "c", kdf, wrapped_master_pw: "w", wrapped_privkey: "", pubkey: "" };

describe("the wait after wrong passwords", () => {
  it("5 tries, then 30 seconds that double with each further one, up to an hour", () => {
    expect(waitMs({ n: FREE - 1, at: 0 }, 0)).toBe(0);
    expect(waitMs({ n: FREE, at: 0 }, 0)).toBe(FIRST_WAIT);
    expect(waitMs({ n: FREE, at: 0 }, FIRST_WAIT)).toBe(0);
    expect(waitMs({ n: FREE + 1, at: 0 }, 1000)).toBe(2 * FIRST_WAIT - 1000);
    expect(waitMs({ n: FREE + 30, at: 0 }, 0)).toBe(MAX_WAIT);
    expect(waitMs({ n: 1000, at: 0 }, 0)).toBe(MAX_WAIT);
    expect(counted(none, 5)).toEqual({ n: 1, at: 5 });
  });

  it("an unreadable count is used up, a missing one is none", () => {
    expect(readGuesses(null)).toEqual(none);
    expect(readGuesses(JSON.stringify({ n: 3, at: 7 }))).toEqual({ n: 3, at: 7 });
    for (const bad of ["x", "{}", JSON.stringify({ n: -1, at: 0 }), JSON.stringify({ n: 1.5, at: 0 })]) expect(readGuesses(bad).n).toBe(FREE);
  });
});

describe("checking a password on the phone", () => {
  beforeEach(() => { vi.resetModules(); vi.useRealTimers(); store.clear(); st.checks = 0; });

  async function locked() {
    const s = await import("./session");
    s.session().me = me as any;
    return s;
  }

  it("unlocking waits after 5 wrong passwords, also after a restart, and a right one clears the count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    let s = await locked();
    for (let i = 0; i < FREE; i++) await expect(s.unlockWithPassword("nope")).rejects.toThrow(/isn't right/);
    expect(st.checks).toBe(FREE);
    await expect(s.unlockWithPassword("right")).rejects.toThrow(/Try again in 30 seconds/);
    expect(st.checks).toBe(FREE); // not even checked
    // a restart of the app doesn't reset it
    vi.resetModules();
    s = await locked();
    await expect(s.unlockWithPassword("right")).rejects.toThrow(/Too many wrong passwords/);
    // nor does the locked folder's password or Account's prompt get round it
    await expect(s.passwordProof("right")).rejects.toThrow(/Too many wrong passwords/);
    expect(st.checks).toBe(FREE);
    vi.setSystemTime(1_000_000 + FIRST_WAIT);
    await expect(s.unlockWithPassword("nope")).rejects.toThrow(/isn't right/);
    await expect(s.unlockWithPassword("right")).rejects.toThrow(/Try again in 1 minute\./); // doubled
    vi.setSystemTime(1_000_000 + 3 * FIRST_WAIT);
    await s.unlockWithPassword("right");
    expect(s.session().phase).toBe("unlocked");
    await new Promise((r) => setTimeout(r, 0));
    expect(store.has("cf.pwWrong.u1")).toBe(false);
  });

  it("a try is counted before it is checked: stopping the app during the check doesn't undo it", async () => {
    const s = await locked();
    const p = s.passwordProof("nope").catch((e: Error) => e);
    await vi.waitFor(() => expect(st.checks).toBe(1));
    expect(readGuesses(store.get("cf.pwWrong.u1") ?? null).n).toBe(1);
    expect((await p as Error).message).toMatch(/isn't right/);
  });

  it("a clock set back doesn't make the wait endless: it counts from then", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10_000_000);
    store.set("cf.pwWrong.u1", JSON.stringify({ n: FREE, at: 10_000_000 }));
    const s = await locked();
    vi.setSystemTime(1_000_000); // set back
    await expect(s.unlockWithPassword("right")).rejects.toThrow(/30 seconds/);
    vi.setSystemTime(1_000_000 + FIRST_WAIT);
    await s.unlockWithPassword("right");
    expect(s.session().phase).toBe("unlocked");
  });
});
