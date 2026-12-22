import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getSodium, unb64, type Sodium } from "./crypto/sodium";
import { unwrapItemKey } from "./crypto/item";
import { mem } from "./state";
import { forgetRewrap, IN_FLIGHT, MAX_FAILURES, queueRewrap, rewrapState } from "./rewrap";

// The background move of version 2 item keys to version 1 (rewrap.ts), against a stand-in fetch the test answers.
type Call = { path: string; body: any; answer: (r: Response) => void };
let calls: Call[] = [];
let s: Sodium;
const master = new Uint8Array(32).fill(7);
const id = (n: number) => n.toString(16).padStart(32, "0");
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const status = (n: number) => new Response(n === 204 ? null : JSON.stringify({ error: "x" }), { status: n });

beforeAll(async () => { s = await getSodium(); });
beforeEach(() => {
  calls = [];
  forgetRewrap();
  mem.masterKey = master;
  vi.stubGlobal("window", { dispatchEvent: () => true });
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => new Promise<Response>((ok) => {
    calls.push({ path, body: JSON.parse(init.body as string), answer: ok });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); mem.masterKey = null; });

describe("rewrapping version 2 item keys", () => {
  it("sends a version 1 wrap that opens to the same key, for its own item, and reports it", async () => {
    const key = s.randombytes_buf(32);
    const done: string[] = [];
    queueRewrap(s, id(1), key, master, (w) => done.push(w));
    key.fill(0); // the caller's copy may go: the queue kept its own
    expect(calls).toHaveLength(0); // never inside the caller's work
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(`/api/items/${id(1)}/rewrap`);
    const w = unb64(s, calls[0].body.wrapped_item_key);
    expect(w.length).toBe(73);
    expect(w[0]).toBe(1);
    expect(() => unwrapItemKey(s, w, master, id(2))).toThrow();
    expect(unwrapItemKey(s, w, master, id(1)).some((b) => b !== 0)).toBe(true);
    calls[0].answer(status(204));
    await flush();
    expect(done).toEqual([calls[0].body.wrapped_item_key]);
  });

  it("a few at a time, each item once", async () => {
    for (let n = 1; n <= 6; n++) queueRewrap(s, id(n), s.randombytes_buf(32), master);
    queueRewrap(s, id(1), s.randombytes_buf(32), master);
    await flush();
    expect(calls).toHaveLength(IN_FLIGHT);
    expect(rewrapState().queued).toBe(6 - IN_FLIGHT);
    let sent = 0;
    while (calls.length) {
      expect(calls.length).toBeLessThanOrEqual(IN_FLIGHT);
      const open = calls.splice(0);
      sent += open.length;
      open.forEach((c) => c.answer(status(204)));
      await flush();
    }
    expect(sent).toBe(6);
    expect(rewrapState()).toMatchObject({ queued: 0, running: 0, seen: 6 });
    queueRewrap(s, id(3), s.randombytes_buf(32), master); // already done this session
    await flush();
    expect(calls).toHaveLength(0);
  });

  it("409 and 404 are dropped quietly; other failures in a row stop it for the session", async () => {
    const done: string[] = [];
    queueRewrap(s, id(1), s.randombytes_buf(32), master, (w) => done.push(w));
    queueRewrap(s, id(2), s.randombytes_buf(32), master, (w) => done.push(w));
    await flush();
    calls[0].answer(status(409));
    calls[1].answer(status(404));
    await flush();
    expect(done).toEqual([]);
    expect(rewrapState()).toMatchObject({ failures: 0, stopped: false });
    calls = [];
    for (let n = 10; n < 20; n++) queueRewrap(s, id(n), s.randombytes_buf(32), master);
    for (let i = 0; i < MAX_FAILURES; i++) {
      await flush();
      calls.shift()!.answer(status(500));
    }
    await flush();
    expect(rewrapState().stopped).toBe(true);
    calls.forEach((c) => c.answer(status(500)));
    await flush();
    const before = calls.length;
    queueRewrap(s, id(30), s.randombytes_buf(32), master);
    await flush();
    expect(calls.length).toBe(before);
    expect(rewrapState().queued).toBe(0);
    // the next session tries again
    forgetRewrap();
    queueRewrap(s, id(31), s.randombytes_buf(32), master);
    await flush();
    expect(calls.at(-1)!.path).toBe(`/api/items/${id(31)}/rewrap`);
  });

  it("nothing is sent once the library was locked", async () => {
    queueRewrap(s, id(1), s.randombytes_buf(32), master);
    mem.masterKey = null;
    await flush();
    expect(calls).toHaveLength(0);
  });
});
