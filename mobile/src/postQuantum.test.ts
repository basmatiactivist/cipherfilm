import { beforeEach, describe, expect, it, vi } from "vitest";

// After an unlock the X-Wing key (docs/CRYPTO.md section 3) is pinned for the background backup and indexer, computed
// from the master key and never taken from the server, and set on the server when the bundle's copy is missing or
// another. Real crypto; the server, the session and the stored settings are stand-ins.
const st = vi.hoisted(() => ({
  me: { user: { id: "alice" }, kem_pubkey: "" } as { user: { id: string; email?: string }; wrapped_privkey?: string; kem_pubkey?: string },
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
const ch = vi.hoisted(() => ({ secret: null as Uint8Array | null, accountPk: null as Uint8Array | null, answers: [] as string[] }));
vi.mock("./api", () => ({
  server: () => "https://a.test",
  api: async (method: string, path: string, body: { kem_pubkey: string; possession?: string }) => {
    const { getSodium: sodium, b64: enc } = await import("@crypto/sodium");
    const s = await sodium();
    if (st.fail) throw new Error("offline");
    if (method === "POST" && path === "/api/me/kem-pubkey/challenge") {
      ch.secret = s.randombytes_buf(32);
      return { challenge: enc(s, s.crypto_box_seal(ch.secret, ch.accountPk!)) };
    }
    if (method !== "PUT" || path !== "/api/me/kem-pubkey") throw new Error(`unexpected ${method} ${path}`);
    st.puts.push(body.kem_pubkey);
    ch.answers.push(body.possession ?? "");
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

import { getSodium, b64, unb64 } from "@crypto/sodium";
import { kemKeyPair } from "@crypto/sealed";
import { kemPossessionMac } from "@crypto/sign";
import { seal, LABEL } from "@crypto/wrap";
import { afterUnlock } from "./postQuantum";

const MASTER = new Uint8Array(32).fill(8);
let ours = "";
let theirs = "";
let account = { email: "", wrapped_privkey: "" };

describe("the X-Wing key after an unlock", () => {
  beforeEach(async () => {
    const s = await getSodium();
    ours = b64(s, kemKeyPair(s, MASTER).pk);
    theirs = b64(s, kemKeyPair(s, new Uint8Array(32).fill(1)).pk);
    st.wipe(); // a new unlock
    // the account's X25519 key pair, its private key under the master key (what the challenge is sealed to)
    const kp = s.crypto_box_keypair();
    ch.accountPk = kp.publicKey; ch.secret = null; ch.answers = [];
    account = { email: "alice@a.test", wrapped_privkey: b64(s, seal(s, kp.privateKey, MASTER, LABEL.privkey, "alice@a.test")) };
    Object.assign(st, {
      me: { user: { id: "alice", email: account.email }, wrapped_privkey: account.wrapped_privkey, kem_pubkey: "" }, master: MASTER.slice(), puts: [], fail: false,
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

  it("sets it with the answer to the server's challenge, for this key (a session alone can't)", async () => {
    await afterUnlock();
    const s = await getSodium();
    expect(ch.answers).toHaveLength(1);
    expect(unb64(s, ch.answers[0])).toEqual(kemPossessionMac(s, ch.secret!, "alice", unb64(s, ours)));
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
