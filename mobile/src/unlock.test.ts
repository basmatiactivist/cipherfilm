import { beforeEach, describe, expect, it, vi } from "vitest";

// The unlock that work which waits and then encrypts is bound to: live until a lock, a sign-out, another account or
// another master key, and only with item keys that weren't zeroed.
const st = vi.hoisted(() => ({
  me: { user: { id: "alice" } } as { user: { id: string } } | null,
  master: new Uint8Array(32).fill(1) as Uint8Array | null,
  wipes: [] as (() => void)[],
}));
vi.mock("./session", () => ({ session: () => ({ me: st.me, masterKey: st.master }), onWipe: (f: () => void) => { st.wipes.push(f); } }));

const { currentUnlock } = await import("./unlock");
const wipe = () => st.wipes.forEach((f) => f());

describe("the current unlock", () => {
  beforeEach(() => { st.me = { user: { id: "alice" } }; st.master = new Uint8Array(32).fill(1); });

  it("is refused while locked", () => {
    st.master = null;
    expect(() => currentUnlock()).toThrow("Unlock your library first.");
  });

  it("stays live while nothing changes, with live item keys", () => {
    const u = currentUnlock();
    const k = new Uint8Array(32).fill(9);
    expect(u.live(k)).toBe(true);
    expect(() => u.check(k)).not.toThrow();
    expect(u.masterKey).toBe(st.master);
  });

  it("ends at a lock, and stays ended after an unlock with a new key", () => {
    const u = currentUnlock();
    wipe(); st.master!.fill(0); st.master = null;
    expect(u.live()).toBe(false);
    st.master = new Uint8Array(32).fill(2);
    expect(u.live()).toBe(false);
    expect(() => u.check()).toThrow("Unlock your library first.");
    expect(currentUnlock().live()).toBe(true);
  });

  it("ends at any wipe, also one that leaves the same key array (a sign-out of the same account and back)", () => {
    const u = currentUnlock();
    wipe();
    expect(u.live()).toBe(false);
  });

  it("ends when another account is signed in", () => {
    const u = currentUnlock();
    st.me = { user: { id: "bob" } };
    expect(u.live()).toBe(false);
  });

  it("refuses an item key that was zeroed or is missing", () => {
    const u = currentUnlock();
    const k = new Uint8Array(32).fill(9);
    k.fill(0);
    expect(u.live(k)).toBe(false);
    expect(u.live(undefined)).toBe(false);
    expect(() => u.check(new Uint8Array(0))).toThrow();
  });
});
