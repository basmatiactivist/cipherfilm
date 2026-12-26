import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { freshReload, RELOAD_MS } from "./keep";
import type { KeptRecord, KeyStore } from "./keep";

describe("kept key", () => {
  const now = 1_000_000;
  it("counts only for a reload right after the page was left", () => {
    expect(freshReload("reload", now - 800, now)).toBe(true);
  });
  it("not for a reopened tab, a restored session or a new page", () => {
    expect(freshReload("back_forward", now - 800, now)).toBe(false);
    expect(freshReload("navigate", now - 800, now)).toBe(false);
    expect(freshReload(undefined, now - 800, now)).toBe(false);
  });
  it("not when the page was left long ago or never", () => {
    expect(freshReload("reload", now - RELOAD_MS, now)).toBe(false);
    expect(freshReload("reload", undefined, now)).toBe(false);
    expect(freshReload("reload", now + 5_000, now)).toBe(false);
  });
});

// What the browser writes to disk for a reload: the stand-ins below are the profile (IndexedDB, this tab's
// sessionStorage) and the Web Locks of the open pages; each import of keep.ts is one page of the app. Crypto is real.
describe("what a reload keeps on disk", () => {
  const user = "u1";
  const master = new Uint8Array(32).fill(7);
  let records: Map<string, KeptRecord>;
  let session: Map<string, string>;
  let local: Map<string, string>;
  let held: Set<string>;
  let nav = "reload";

  const store: KeyStore = {
    get: async (id) => records.get(id),
    put: async (id, r) => { records.set(id, r); },
    del: async (id) => { records.delete(id); },
    clear: async () => { records.clear(); },
    ids: async () => [...records.keys()],
  };

  /** A new page of the app in this tab (or, with fresh storage, in another one). */
  async function page() {
    vi.resetModules();
    const m = await import("./keep");
    m.useStore(store);
    return m;
  }
  /** The browser lets go of every lock of pages that went away, except those of the pages still open. */
  const closeAllBut = (...open: string[]) => { for (const n of [...held]) if (!open.some((id) => n === "cf-keep:" + id)) held.delete(n); };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    records = new Map();
    session = new Map();
    local = new Map([["cf-keep-reload", "1"]]); // switched on under Account (the tests of the default are below)
    held = new Set();
    nav = "reload";
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => { session.set(k, v); },
      removeItem: (k: string) => { session.delete(k); },
    });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => { local.set(k, v); },
      removeItem: (k: string) => { local.delete(k); },
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: (name: string, f: () => Promise<void>) => { held.add(name); return f().finally(() => held.delete(name)); },
        query: async () => ({ held: [...held].map((name) => ({ name })) }),
      },
    });
    vi.spyOn(performance, "getEntriesByType").mockImplementation(() => [{ type: nav }] as unknown as PerformanceEntryList);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("while the tab is unlocked: the AES key only, never the encrypted master key", async () => {
    const a = await page();
    await a.keepKey(user, master);
    expect(records.size).toBe(1);
    expect(session.size).toBe(0);
  });

  it("a reload right after gets the key back, and uses up what was kept", async () => {
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide();
    expect(session.size).toBe(1);
    closeAllBut();
    const b = await page();
    expect(await b.keptKey(user)).toEqual(master);
    expect(session.size).toBe(0);
    expect(records.size).toBe(0);
    // unlocked again: a new AES key for the new page
    await b.keepKey(user, master);
    expect(records.size).toBe(1);
  });

  it("a lock deletes this tab's AES key, so a copy of the encrypted master key opens nothing", async () => {
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide();
    const copy = new Map(session); // someone copied the profile at this moment
    a.onPageShow(true); // the page came back (back-forward cache)
    expect(session.size).toBe(0);
    a.forgetKept();
    await settle();
    expect(records.size).toBe(0);
    session = copy;
    closeAllBut();
    expect(await (await page()).keptKey(user)).toBeNull();
  });

  it("a tab closed without locking: its AES key goes at the next page of the app, other open tabs keep theirs", async () => {
    const other = await page();
    await other.keepKey(user, master);
    const otherId = [...records.keys()][0];
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide(); // the tab is closed
    closeAllBut(otherId);
    expect(records.size).toBe(2);
    session = new Map(); // a new tab
    nav = "navigate";
    const c = await page();
    expect(await c.keptKey(user)).toBeNull();
    await settle();
    expect(records.size).toBe(2); // only noted: it might be a reload's
    await c.sweep(Date.now() + RELOAD_MS); // that page sweeps again RELOAD_MS later
    expect([...records.keys()]).toEqual([otherId]);
  });

  it("a page reloaded again before it took what was kept leaves it for the next one", async () => {
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide();
    closeAllBut();
    const b = await page(); // still waiting for the server: keptKey not called yet
    b.onPageHide(); // reloaded again
    expect(session.size).toBe(1);
    expect(await (await page()).keptKey(user)).toEqual(master);
  });

  it("another tab's sweep during a reload doesn't take the reloading tab's key", async () => {
    const other = await page();
    await other.keepKey(user, master);
    const otherId = [...records.keys()][0];
    const otherSession = session;
    session = new Map(); // tab A
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide(); // A reloads: its lock is gone before its next page reads the key
    closeAllBut(otherId);
    await other.sweep(); // the other tab starts or unlocks in that moment
    expect(records.size).toBe(2);
    expect(await (await page()).keptKey(user)).toEqual(master);
    expect(otherSession.size).toBe(0);
  });

  it("a restored tab asks for the password and deletes what it had kept", async () => {
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide();
    closeAllBut();
    nav = "back_forward";
    expect(await (await page()).keptKey(user)).toBeNull();
    await settle();
    expect(session.size).toBe(0);
    expect(records.size).toBe(0);
  });

  it("a lock while the key is being kept keeps nothing", async () => {
    const a = await page();
    const p = a.keepKey(user, master);
    a.forgetKept();
    await p;
    await settle();
    a.onPageHide();
    expect(records.size).toBe(0);
    expect(session.size).toBe(0);
  });

  it("sign-out deletes every tab's AES key", async () => {
    const other = await page();
    await other.keepKey(user, master);
    const a = await page();
    await a.keepKey("u2", master);
    await a.forgetKeptForGood();
    expect(records.size).toBe(0);
  });

  // ---- "Stay unlocked when this tab reloads" (Account): off unless chosen ----

  it("is off unless chosen, also for a browser that kept keys before the setting existed", async () => {
    local.clear();
    expect((await page()).keepOn()).toBe(false);
    local.set("cf-keep-reload", "0");
    expect((await page()).keepOn()).toBe(false);
  });

  it("off: nothing is kept at unlock or written when the page goes away, and a reload asks for the password", async () => {
    local.clear();
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide();
    expect(records.size).toBe(0);
    expect(session.size).toBe(0);
    closeAllBut();
    expect(await (await page()).keptKey(user)).toBeNull();
  });

  it("after the update (off): what the earlier version kept is deleted at once and not used", async () => {
    const old = await page(); // the earlier version kept the key without asking
    await old.keepKey(user, master);
    old.onPageHide();
    expect(session.size).toBe(1);
    expect(records.size).toBe(1);
    closeAllBut();
    local.clear(); // the new version: off
    const b = await page();
    b.dropIfOff(); // what the page does when it starts
    await settle();
    expect(session.size).toBe(0);
    expect(records.size).toBe(0);
    expect(await b.keptKey(user)).toBeNull();
  });

  it("off: keptKey refuses and deletes a slot it finds, also when the page start didn't", async () => {
    const old = await page();
    await old.keepKey(user, master);
    old.onPageHide();
    closeAllBut();
    local.clear();
    const b = await page();
    expect(await b.keptKey(user)).toBeNull();
    expect(session.size).toBe(0);
    expect(records.size).toBe(0);
  });

  it("on: keeps as before", async () => {
    const a = await page();
    expect(a.keepOn()).toBe(true);
    a.dropIfOff(); // does nothing when on
    await a.keepKey(user, master);
    a.onPageHide();
    closeAllBut();
    const b = await page();
    b.dropIfOff();
    expect(await b.keptKey(user)).toEqual(master);
  });

  it("switching off deletes what is kept: this tab's key, every tab's AES key, and a slot already written", async () => {
    const other = await page();
    await other.keepKey(user, master);
    const a = await page();
    await a.keepKey(user, master);
    a.onPageHide(); // a slot is there (say, the page was kept in the back-forward cache and came back)
    expect(session.size).toBe(1);
    const seen = vi.fn();
    const off = a.onKeepChange(seen);
    a.setKeepOn(false);
    await settle();
    expect(local.has("cf-keep-reload")).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
    expect(session.size).toBe(0);
    expect(records.size).toBe(0);
    a.onPageHide(); // and nothing is written afterwards
    expect(session.size).toBe(0);
    closeAllBut();
    expect(await (await page()).keptKey(user)).toBeNull();
  });

  it("switching off while a key is still being kept keeps nothing", async () => {
    const a = await page();
    const p = a.keepKey(user, master);
    local.clear(); // another tab switched it off in that moment
    await p;
    await settle();
    a.onPageHide();
    expect(records.size).toBe(0);
    expect(session.size).toBe(0);
  });

  it("switching on again keeps from the next unlock", async () => {
    local.clear();
    const a = await page();
    await a.keepKey(user, master);
    expect(records.size).toBe(0);
    a.setKeepOn(true);
    expect(local.get("cf-keep-reload")).toBe("1");
    await a.keepKey(user, master);
    a.onPageHide();
    closeAllBut();
    expect(await (await page()).keptKey(user)).toEqual(master);
  });
});
