// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// The link page never touches the account (docs/SHARING.md section 4.5): it doesn't load the account's modules (their
// start-up reads and clears the browser's storage), it reads and writes no localStorage, sessionStorage, IndexedDB,
// Cache Storage or cookies while it opens a link and shows it, never calls /api/me, and sends no cookie.
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { b64, getSodium, type Sodium } from "../crypto/sodium";
import { newItemKey, encryptThumb, encryptPreview } from "../crypto/item";
import { encryptSegment } from "../crypto/file";
import { mem } from "../state";
import { TestServer } from "./testserver";
import { createSelectionLink, revokeLink } from "./linkowner";
import { kemKeyPair } from "../crypto/sealed";
import { forgetSigning } from "../sigkey";
import { accountMe } from "../test-account";

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, "..");

/** Every module a file pulls in, statically or with import(), as paths under src/. */
function graph(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = readFileSync(entry, "utf8");
  const re = /(?:import|export)\s[^"';]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
  for (const m of text.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (!spec.startsWith(".") || spec.endsWith(".css")) continue;
    const base = resolve(dirname(entry), spec);
    const file = [base, base + ".ts", base + ".tsx", base + "/index.ts"].find((f) => existsSync(f) && statSync(f).isFile()); // a file before a folder of the same name, as the bundler does
    if (file && !/\.(ts|tsx)$/.test(file)) continue;
    if (file) graph(file, seen);
  }
  return seen;
}
const rel = (set: Set<string>) => [...set].map((f) => f.slice(SRC.length + 1)).sort();

// the account's modules: session, keys kept for a reload, upload notes, caches, notices, the tabs' sign-out signal
const ACCOUNT = ["api.ts", "state.ts", "auth.ts", "auth/session.ts", "auth/signup.ts", "auth/signin.ts", "auth/account.ts",
  "auth/recovery.ts", "auth/passkey.ts", "keep.ts", "items.ts", "cache.ts", "tabs.ts", "main.tsx", "library.tsx", "player.ts",
  "notices.ts", "noticeAlerts.ts", "components.tsx", "albums.ts", "shared/sync.ts", "live.ts", "kem.ts"];

describe("what the link page loads", () => {
  test("the entry picks the link page before any of the app is loaded", () => {
    const boot = readFileSync(resolve(SRC, "boot.ts"), "utf8");
    expect(boot).not.toMatch(/^\s*import\s/m); // nothing static: each page is its own chunk
    expect(readFileSync(resolve(SRC, "../index.html"), "utf8")).toContain('src="/src/boot.ts"');
    expect(boot).toMatch(/location\.pathname === "\/s"[\s\S]*import\("\.\/share\/linkview"\)[\s\S]*else[\s\S]*import\("\.\/main"\)/);
  });

  test("the scan finds the account's modules where they are (so its silence below means something)", () => {
    const mods = rel(graph(resolve(SRC, "main.tsx")));
    for (const a of ["api.ts", "keep.ts", "items.ts", "auth.ts", "library.tsx"]) expect(mods).toContain(a);
  });

  test("none of the account's modules", () => {
    const mods = rel(graph(resolve(here, "linkview.tsx")));
    expect(mods).toContain("share/linkclient.ts");
    expect(mods).toContain("crypto/link.ts");
    for (const a of ACCOUNT) expect(mods).not.toContain(a);
  });
});

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

describe("opening and showing a link", () => {
  let srv: TestServer;
  let touched: string[];
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const SPIED = ["localStorage", "sessionStorage", "indexedDB", "caches"];

  beforeEach(() => {
    forgetSigning(true);
    srv = new TestServer(s);
    vi.stubGlobal("fetch", srv.fetch);
    vi.stubGlobal("location", { origin: "https://photos.example.test" });
  });
  afterEach(() => {
    for (const k of SPIED) { if (saved[k]) Object.defineProperty(globalThis, k, saved[k]!); else delete (globalThis as any)[k]; }
    vi.unstubAllGlobals();
    mem.masterKey = null; mem.me = null;
  });

  /** The owner (another browser) makes a link with two photos. */
  async function made(password?: string) {
    const master = s.randombytes_buf(32);
    const id = "a".repeat(32);
    const acct = accountMe(s, master, { id, email: "owner@x.org", role: "user" });
    const kem = b64(s, kemKeyPair(s, master).pk);
    srv.addUser({ id, email: "owner@x.org", sig_pubkey: "", identity_sig: "", pubkey: acct.pubkey, kem_pubkey: kem });
    srv.me = id;
    mem.masterKey = master;
    mem.me = { user: { id, email: "owner@x.org", role: "user" }, wrapped_privkey: acct.wrapped_privkey, pubkey: acct.pubkey, kem_pubkey: kem, sig_pubkey: "", session_id: "s1" } as any;
    const items = [1, 2].map((i) => {
      const iid = String(i).padStart(32, "0");
      const key = newItemKey(s);
      const plain = new TextEncoder().encode("original " + i);
      srv.blobs.set(iid, { kind: "image", size: plain.length, segment_count: 1, segments: [encryptSegment(s, key, iid, 0, 1, plain.length, plain)],
        thumb: encryptThumb(s, new Uint8Array([i]), key, iid), preview: encryptPreview(s, new Uint8Array([i, i]), key, iid) });
      return { id: iid, kind: "image", size: plain.length, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true, itemKey: key,
        meta: { name: `p${i}.jpg`, mime: "image/jpeg", size: plain.length, lastModified: 1, capture_ts: 1, gps_read: true } };
    });
    const r = await createSelectionLink(items as any, "Holiday", { days: 7, password });
    // from here on, this is someone else's browser: no account, no master key
    mem.masterKey = null; mem.me = null;
    srv.me = "";
    srv.calls = [];
    return r;
  }

  function spy() {
    touched = [];
    for (const k of SPIED) {
      saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
      Object.defineProperty(globalThis, k, { configurable: true, get() { touched.push(k); throw new Error(`${k} touched`); } });
    }
    vi.stubGlobal("document", {
      get cookie() { touched.push("cookie"); return ""; },
      set cookie(_v) { touched.push("cookie"); },
    });
  }

  test("touches no storage and no cookie, never asks for /api/me, sends no cookie", async () => {
    const { url } = await made();
    spy();
    vi.resetModules();
    const { LinkPageModel } = await import("./linkview");
    const { thumbsRaw, previewBytes, originalBytes } = await import("./linkclient");
    const m = new LinkPageModel(new URL(url).hash, s);
    expect(await m.begin()).toBe("open");
    expect(m.link!.name).toBe("Holiday");
    const items = await m.load();
    expect(items.map((i) => i.meta!.name)).toEqual(["p1.jpg", "p2.jpg"]);
    await thumbsRaw(m.link!, items.map((i) => i.id));
    await previewBytes(m.link!, items[0]);
    await originalBytes(m.link!, items[1]);
    m.close();
    expect(touched).toEqual([]);
    // the spies work: a touch would have been seen
    expect(() => (globalThis as any).localStorage).toThrow();
    expect(touched).toEqual(["localStorage"]);
    expect(srv.calls.length).toBeGreaterThan(4);
    for (const c of srv.calls) {
      expect(c.path.startsWith("/api/link/")).toBe(true);
      expect(c.init.credentials).toBe("omit");
    }
    expect(m.link).toBeNull();
  });

  test("a link with a password asks for it; wrong, then right", async () => {
    const { url } = await made("open sesame");
    spy();
    vi.resetModules();
    const { LinkPageModel } = await import("./linkview");
    const m = new LinkPageModel(new URL(url).hash, s);
    expect(await m.begin()).toBe("password");
    await expect(m.open("open says me")).rejects.toMatchObject({ problem: "wrong" });
    await m.open("open sesame");
    expect((await m.load()).length).toBe(2);
    expect(touched).toEqual([]);
  });

  test("clear answers: an incomplete link, a revoked one, too many tries, and a session that ended opens again", async () => {
    const { url, shareId, linkId } = await made();
    const { LinkPageModel } = await import("./linkview");
    await expect(new LinkPageModel("#abc", s).begin()).rejects.toThrow(/incomplete/);
    await expect(new LinkPageModel(new URL(url).hash.slice(0, -1) + "!", s).begin()).rejects.toThrow(/incomplete/);

    const m = new LinkPageModel(new URL(url).hash, s);
    await m.begin();
    srv.sessions.clear(); // the server restarted
    await expect(m.load()).rejects.toMatchObject({ problem: "ended" });
    expect(await m.reopen()).toBe("open");
    expect((await m.load()).length).toBe(2);

    srv.fail.open = 429;
    await expect(new LinkPageModel(new URL(url).hash, s).begin()).rejects.toMatchObject({ problem: "limited" });
    srv.fail.open = undefined;

    srv.me = "a".repeat(32);
    mem.masterKey = null;
    // revoked by the owner (directly at the server here): the page says the link doesn't work any more
    srv.shares.get(shareId)!.links.delete(linkId);
    await expect(new LinkPageModel(new URL(url).hash, s).begin()).rejects.toMatchObject({ problem: "gone" });
    expect(revokeLink).toBeTypeOf("function");
  });

  test("a server can't make the page run an Argon2id outside the sign-in range", async () => {
    const { url, shareId } = await made("open sesame");
    const l = [...srv.shares.get(shareId)!.links.values()][0];
    (l.kdf as any).mem = 4 * 1024 * 1024 * 1024;
    const { LinkPageModel } = await import("./linkview");
    await expect(new LinkPageModel(new URL(url).hash, s).begin()).rejects.toMatchObject({ problem: "broken" });
  });
});

describe("a link to one photo", () => {
  test("opens it in the full viewer; two or more keep the grid", async () => {
    const { singleView } = await import("./linkview");
    const it = (id: string) => ({ id } as any);
    expect(singleView([it("a")])).toBe(true);
    expect(singleView([it("a"), it("b")])).toBe(false);
    expect(singleView([])).toBe(false);
  });
});
