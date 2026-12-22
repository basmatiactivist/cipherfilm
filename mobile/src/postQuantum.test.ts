import { beforeEach, describe, expect, it, vi } from "vitest";

// After an unlock the X-Wing key (docs/CRYPTO.md section 3) is pinned for the background backup and indexer, computed
// from the master key and never taken from the server, and set on the server when the bundle's copy is missing or
// another. Real crypto; the server, the session and the stored settings are stand-ins.
const st = vi.hoisted(() => ({
  me: { user: { id: "alice" }, kem_pubkey: "" } as { user: { id: string }; kem_pubkey?: string },
  master: null as Uint8Array | null,
  puts: [] as string[],
  fail: false,
  config: null as Record<string, unknown> | null,
  settings: {} as Record<string, unknown>,
  wipe: (() => {}) as () => void,
}));
vi.mock("./session", () => ({
  session: () => ({ me: st.me, masterKey: st.master }),
  onWipe: (f: () => void) => { st.wipe = f; },
}));
vi.mock("./api", () => ({
  server: () => "https://a.test",
  api: async (method: string, path: string, body: { kem_pubkey: string }) => {
    if (method !== "PUT" || path !== "/api/me/kem-pubkey") throw new Error(`unexpected ${method} ${path}`);
    if (st.fail) throw new Error("offline");
    st.puts.push(body.kem_pubkey);
  },
}));
vi.mock("./backup", () => ({
  loadConfig: async () => st.config,
  saveConfig: async (c: Record<string, unknown>) => { st.config = c; },
}));
vi.mock("./search/settings", () => ({
  loadSettings: async () => st.settings,
  saveSettings: async (p: Record<string, unknown>) => { st.settings = { ...st.settings, ...p }; return st.settings; },
}));

import { getSodium, b64 } from "@crypto/sodium";
import { kemKeyPair } from "@crypto/sealed";
import { afterUnlock } from "./postQuantum";

const MASTER = new Uint8Array(32).fill(8);
let ours = "";
let theirs = "";

describe("the X-Wing key after an unlock", () => {
  beforeEach(async () => {
    const s = await getSodium();
    ours = b64(s, kemKeyPair(s, MASTER).pk);
    theirs = b64(s, kemKeyPair(s, new Uint8Array(32).fill(1)).pk);
    st.wipe(); // a new unlock
    Object.assign(st, {
      me: { user: { id: "alice" }, kem_pubkey: "" }, master: MASTER.slice(), puts: [], fail: false,
      config: { enabled: true, server: "https://a.test", userId: "alice", pubkey: "x25519" },
      settings: { enabled: true, server: "https://a.test/", userId: "alice", pubkey: "x25519" },
    });
  });

  it("an install with backup and search on from before: pinned at the next unlock, and set on the server", async () => {
    await afterUnlock();
    expect(st.config!.kemPubkey).toBe(ours);
    expect(st.settings.kemPubkey).toBe(ours);
    expect(st.puts).toEqual([ours]);
  });

  it("never pins the server's key when it isn't the account's own", async () => {
    st.me.kem_pubkey = theirs;
    await afterUnlock();
    expect(st.config!.kemPubkey).toBe(ours);
    expect(st.settings.kemPubkey).toBe(ours);
    expect(st.puts).toEqual([ours]); // and puts the right one back
  });

  it("a pinned key that isn't the own one is replaced", async () => {
    st.config = { ...st.config!, kemPubkey: theirs };
    st.me.kem_pubkey = ours;
    await afterUnlock();
    expect(st.config!.kemPubkey).toBe(ours);
    expect(st.puts).toEqual([]); // the server has the right one
  });

  it("leaves the settings of another account or server alone", async () => {
    st.config = { ...st.config!, userId: "bob" };
    st.settings = { ...st.settings, server: "https://other.test" };
    await afterUnlock();
    expect(st.config!.kemPubkey).toBeUndefined();
    expect(st.settings.kemPubkey).toBeUndefined();
  });

  it("nothing pinned where backup or search was never set up", async () => {
    st.config = null;
    st.settings = { enabled: false };
    await afterUnlock();
    expect(st.config).toBeNull();
    expect(st.settings.kemPubkey).toBeUndefined();
  });

  it("once per unlock, quiet when the server can't be reached", async () => {
    st.fail = true;
    await expect(afterUnlock()).resolves.toBeUndefined();
    expect(st.config!.kemPubkey).toBe(ours); // pinned all the same
    st.fail = false;
    await afterUnlock();
    expect(st.puts).toEqual([]); // not again in this unlock
    st.wipe();
    await afterUnlock();
    expect(st.puts).toEqual([ours]); // the next one
  });

  it("a server from before version 3 (no kem_pubkey in its bundle): nothing set there or pinned", async () => {
    st.me = { user: { id: "alice" } };
    await afterUnlock();
    expect(st.puts).toEqual([]);
    expect(st.config!.kemPubkey).toBeUndefined();
    expect(st.settings.kemPubkey).toBeUndefined();
  });

  it("a bundle that drops kem_pubkey later doesn't unpin: the phone never goes back to version 2", async () => {
    st.me = { user: { id: "alice" } };
    st.config = { ...st.config!, kemPubkey: ours };
    st.settings = { ...st.settings, kemPubkey: ours };
    await afterUnlock();
    expect(st.config!.kemPubkey).toBe(ours);
    expect(st.settings.kemPubkey).toBe(ours);
    expect(st.puts).toEqual([]);
  });

  it("does nothing while locked", async () => {
    st.master = null;
    await afterUnlock();
    expect(st.puts).toEqual([]);
    expect(st.config!.kemPubkey).toBeUndefined();
  });
});
