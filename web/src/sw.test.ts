import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { b64, getSodium, type Sodium } from "./crypto/sodium";
import { newItemKey } from "./crypto/item";
import { encryptSegment } from "./crypto/file";

// The Service Worker's keys and download jobs belong to the tab that handed them over: another tab of the same
// browser (one still at the Unlock screen) gets nothing from them, and they don't outlive that tab. The worker runs
// here against stand-ins for its global scope, the tabs and the server; crypto is real.
const ORIGIN = "https://photos.example.test";
const id = "0123456789abcdef0123456789abcdef";
const plain = new TextEncoder().encode("the original, decrypted");
const share = "fedcba9876543210fedcba9876543210";

let s: Sodium;
let itemKey: Uint8Array;
let segment: Uint8Array;
beforeAll(async () => {
  s = await getSodium();
  itemKey = newItemKey(s);
  segment = encryptSegment(s, itemKey, id, 0, 1, plain.length, plain);
});

interface Tab { id: string; key?: object | null; asked: number; postMessage(m: any, ports?: MessagePort[]): void }
let tabs: Tab[];
let fetched: { u: string; init: RequestInit }[];
const LINK = "L".repeat(43);
const handlers: Record<string, (e: any) => void> = {};

function tab(tabId: string, holds: boolean): Tab {
  const t: Tab = {
    id: tabId, asked: 0, key: holds ? { key: b64(s, itemKey), size: plain.length, count: 1, mime: "video/mp4" } : null,
    postMessage(m, ports) { if (m.type === "need-key") { t.asked++; ports![0].postMessage(t.key ?? null); } },
  };
  tabs.push(t);
  return t;
}

beforeEach(async () => {
  vi.resetModules();
  tabs = [];
  for (const k of Object.keys(handlers)) delete handlers[k];
  (globalThis as any).self = {
    addEventListener: (type: string, f: (e: any) => void) => { handlers[type] = f; },
    skipWaiting: () => {},
    clients: {
      claim: async () => {},
      get: async (cid: string) => tabs.find((t) => t.id === cid),
      matchAll: async () => [...tabs],
    },
  };
  (globalThis as any).location = { origin: ORIGIN };
  fetched = [];
  vi.stubGlobal("fetch", async (u: string, init: RequestInit = {}) => {
    fetched.push({ u, init });
    if ((u === `/api/items/${id}/segments/0` || u === `/api/shares/${share}/items/${id}/segments/0`) && init.credentials === "same-origin") return new Response(segment.slice());
    // a share link's segments (docs/SHARING.md section 4.5): with the link token, never with the account's cookie
    if (u === `/api/link/items/${id}/segments/0` && init.credentials === "omit" && new Headers(init.headers).get("X-CF-Link") === LINK) return new Response(segment.slice());
    return new Response("", { status: 404 });
  });
  await import("./sw");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function get(path: string, init: { clientId?: string; mode?: string; destination?: string } = {}): Promise<Response> {
  let res: Promise<Response> | undefined;
  handlers.fetch({
    request: { url: ORIGIN + path, mode: init.mode ?? "no-cors", destination: init.destination ?? "video", headers: new Headers() },
    clientId: init.clientId ?? "",
    respondWith: (p: Promise<Response>) => { res = p; },
  });
  if (!res) throw new Error("not handled");
  return res;
}

function job(from: Tab | undefined, token: string, entry: object = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => { ch.port1.close(); resolve(false); }, 50);
    ch.port1.onmessage = () => { clearTimeout(t); ch.port1.close(); resolve(true); };
    handlers.message({
      origin: ORIGIN, source: from, ports: [ch.port2],
      data: { type: "job", token, job: { kind: "file", name: "a.mov", entries: [{ id, key: b64(s, itemKey), size: plain.length, count: 1, mime: "", name: "a.mov", mtime: 1, ...entry }] } },
    });
  });
}
const text = async (r: Response) => new TextDecoder().decode(await r.arrayBuffer());

describe("download jobs", () => {
  it("are fetched once, while the tab that made them is open", async () => {
    const a = tab("A", true);
    expect(await job(a, "t1")).toBe(true);
    const r = await get("/sw/dl/t1", { mode: "navigate", destination: "document" });
    expect(r.status).toBe(200);
    expect(await text(r)).toBe("the original, decrypted");
    expect((await get("/sw/dl/t1", { mode: "navigate", destination: "document" })).status).toBe(404);
  });

  it("go with the tab that made them", async () => {
    const a = tab("A", true);
    expect(await job(a, "t2")).toBe(true);
    tabs.splice(tabs.indexOf(a), 1); // closed without locking
    tab("B", false); // a new tab, at the Unlock screen
    expect((await get("/sw/dl/t2", { mode: "navigate", destination: "document" })).status).toBe(404);
  });

  it("expire if not fetched within a minute", async () => {
    const a = tab("A", true);
    expect(await job(a, "t3")).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await get("/sw/dl/t3", { mode: "navigate", destination: "document" })).status).toBe(404);
  });

  it("are taken only from a tab, and only with a segment count that fits the size", async () => {
    const a = tab("A", true);
    expect(await job(undefined, "t4")).toBe(false);
    expect(await job(a, "t5", { count: 0 })).toBe(false);
    expect(await job(a, "t6", { count: 2 })).toBe(false);
    expect((await get("/sw/dl/t5", { mode: "navigate", destination: "document" })).status).toBe(404);
  });

  it("go on lock and sign-out", async () => {
    const a = tab("A", true);
    expect(await job(a, "t7")).toBe(true);
    handlers.message({ origin: ORIGIN, data: { type: "clear" }, ports: [] });
    expect((await get("/sw/dl/t7", { mode: "navigate", destination: "document" })).status).toBe(404);
  });
});

describe("streams", () => {
  it("play for the tab that holds the key", async () => {
    const a = tab("A", true);
    const r = await get(`/sw/stream/${id}`, { clientId: "A" });
    expect(r.status).toBe(200);
    expect(await text(r)).toBe("the original, decrypted");
    expect(a.asked).toBe(1);
  });

  it("give another tab nothing, even while the key is held for the first one", async () => {
    tab("A", true);
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(200);
    const b = tab("B", false);
    expect((await get(`/sw/stream/${id}`, { clientId: "B" })).status).toBe(404);
    expect(b.asked).toBe(1); // asked itself, and it has no key
  });

  it("ask only the tab that is playing, and nothing without one", async () => {
    const a = tab("A", true);
    expect((await get(`/sw/stream/${id}`)).status).toBe(404);
    expect(a.asked).toBe(0);
  });

  it("forget a tab's key when the tab is gone, and ask again after a few idle minutes", async () => {
    const a = tab("A", true);
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(200);
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(200);
    expect(a.asked).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(200);
    expect(a.asked).toBe(2);
    // the tab is closed; the next request from another tab drops what it held (were the same id ever seen again,
    // nothing would be left for it)
    tabs.splice(tabs.indexOf(a), 1);
    tab("C", false);
    expect((await get(`/sw/stream/${id}`, { clientId: "C" })).status).toBe(404);
    const back = tab("A", false);
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(404);
    expect(back.asked).toBe(1);
  });

  it("fetch a shared album's segments from the album, and nothing from a path that isn't one", async () => {
    const a = tab("A", true);
    a.key = { ...(a.key as object), base: `/api/shares/${share}/items` };
    expect(await text(await get(`/sw/stream/${id}`, { clientId: "A" }))).toBe("the original, decrypted");
    const b = tab("B", true);
    b.key = { ...(b.key as object), base: "/api/admin" };
    expect((await get(`/sw/stream/${id}`, { clientId: "B" })).status).toBe(404);
  });

  it("refuse a key whose segment count doesn't fit the size", async () => {
    const a = tab("A", true);
    a.key = { ...(a.key as object), count: 0 };
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(404);
  });

  it("don't keep a key the tab handed over after a lock cleared the worker", async () => {
    const a = tab("A", true);
    // the lock's "clear" reaches the worker while the tab's answer is still on its way
    a.postMessage = (m, ports) => {
      if (m.type !== "need-key") return;
      a.asked++;
      handlers.message({ origin: ORIGIN, data: { type: "clear" }, ports: [] });
      ports![0].postMessage(a.key);
    };
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(404);
    // nothing was kept: the next request asks the tab again (which, locked, has no key)
    a.key = null;
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(404);
    expect(a.asked).toBe(2);
  });

  it("are never a page", async () => {
    tab("A", true);
    expect((await get(`/sw/stream/${id}`, { clientId: "A", mode: "navigate", destination: "document" })).status).toBe(404);
  });
});

describe("a share link's page", () => {
  it("streams with its link token from /api/link/, without the account's cookie", async () => {
    const a = tab("A", true);
    a.key = { ...(a.key as object), link: LINK };
    const r = await get(`/sw/stream/${id}`, { clientId: "A" });
    expect(r.status).toBe(200);
    expect(await text(r)).toBe("the original, decrypted");
    expect(fetched.map((f) => f.u)).toEqual([`/api/link/items/${id}/segments/0`]);
    expect(fetched[0].init.credentials).toBe("omit");
  });

  it("never serves a link page's decrypted segment to an account's tab, nor the other way round", async () => {
    const l = tab("L", true);
    l.key = { ...(l.key as object), link: LINK };
    expect(await text(await get(`/sw/stream/${id}`, { clientId: "L" }))).toBe("the original, decrypted");
    tab("A", true);
    expect(await text(await get(`/sw/stream/${id}`, { clientId: "A" }))).toBe("the original, decrypted");
    // each fetched its own: the cache is keyed by the token too
    expect(fetched.map((f) => f.u)).toEqual([`/api/link/items/${id}/segments/0`, `/api/items/${id}/segments/0`]);
  });

  it("refuses a malformed token", async () => {
    const a = tab("A", true);
    a.key = { ...(a.key as object), link: "short" };
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(404);
    expect(fetched).toEqual([]);
  });

  it("downloads with the token", async () => {
    const a = tab("A", true);
    expect(await job(a, "lt", { link: LINK })).toBe(true);
    const r = await get("/sw/dl/lt", { mode: "navigate", destination: "document" });
    expect(await text(r)).toBe("the original, decrypted");
    expect(fetched[0].u).toBe(`/api/link/items/${id}/segments/0`);
  });

  it("forget drops only the asking tab's keys and jobs", async () => {
    const l = tab("L", true);
    l.key = { ...(l.key as object), link: LINK };
    const a = tab("A", true);
    expect((await get(`/sw/stream/${id}`, { clientId: "L" })).status).toBe(200);
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(200);
    expect(await job(a, "keep")).toBe(true);
    handlers.message({ origin: ORIGIN, source: l, data: { type: "forget" }, ports: [] });
    expect((await get(`/sw/stream/${id}`, { clientId: "A" })).status).toBe(200);
    expect(a.asked).toBe(1); // still held
    expect((await get(`/sw/stream/${id}`, { clientId: "L" })).status).toBe(200);
    expect(l.asked).toBe(2); // asked again (with its new token)
    expect((await get("/sw/dl/keep", { mode: "navigate", destination: "document" })).status).toBe(200);
  });
});
