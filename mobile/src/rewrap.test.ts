import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Version 2 item keys met by the unlocked app are moved under the master key (docs/CRYPTO.md section 3): only this
// phone's own uploads, each once per unlock, checked to open back to the same key, quiet on 404 and 409, given up for
// the unlock after a few other failures in a row. Real crypto; the server, the session and ownUploads are stand-ins.
const st = vi.hoisted(() => ({
  master: new Uint8Array(32).fill(6) as Uint8Array | null,
  own: new Set<string>(),
  posts: [] as { id: string; wrapped: string }[],
  noted: [] as { id: string; wrapped: string }[],
  answer: (_id: string): number => 204,
  wipe: (() => {}) as (how: "locked" | "ended") => void,
  oldApps: false as boolean | undefined,
}));
vi.mock("./session", () => ({
  session: () => ({ masterKey: st.master, me: { user: { id: "alice" }, old_android_apps: st.oldApps } }),
  onWipe: (f: (how: "locked" | "ended") => void) => { st.wipe = f; },
}));
vi.mock("./ownUploads", () => ({
  provablyOwn: async (_u: string, items: { id: string }[]) => new Set(items.map((i) => i.id).filter((id) => st.own.has(id))),
  noteOwnUpload: async (_u: string, id: string, wrapped: string) => { st.noted.push({ id, wrapped }); },
}));
vi.mock("./api", () => {
  class ApiError extends Error { constructor(public status: number) { super(`status ${status}`); } }
  return {
    ApiError,
    api: async (method: string, path: string, body: { wrapped_item_key: string }) => {
      const id = /^\/api\/items\/([0-9a-f]{32})\/rewrap$/.exec(path)?.[1];
      if (method !== "POST" || !id) throw new Error(`unexpected ${method} ${path}`);
      st.posts.push({ id, wrapped: body.wrapped_item_key });
      const status = st.answer(id);
      if (status !== 204) throw new ApiError(status);
      return null;
    },
  };
});

import { getSodium, unb64, type Sodium } from "@crypto/sodium";
import { kemKeyPair, openSealedItemKeyV3, unwrapItemKey } from "@crypto/item";
import { RESEAL_AFTER_S } from "@crypto/reseal";
import { kickRewrap, noteSealedV2, noteSealedV3, rewrapState, REWRAP_MAX_FAILURES, REWRAP_MAX_MISSING } from "./rewrap";

const id = (n: number) => n.toString(16).padStart(32, "0");
let s: Sodium;
const keys = new Map<string, Uint8Array>();
// the server's created_at: a fresh upload (left to the phone that made it), or one older than RESEAL_AFTER_S
const young = () => Math.floor(Date.now() / 1000) - 60;
const aged = () => Math.floor(Date.now() / 1000) - RESEAL_AFTER_S - 60;
function note(n: number, createdAt = young()) {
  const k = s.randombytes_buf(32);
  keys.set(id(n), k.slice());
  noteSealedV2(id(n), `v2-${n}`, k, createdAt);
}
async function drain() {
  const p = kickRewrap((i, w) => done.push([i, w]));
  await vi.runAllTimersAsync();
  await p;
}
let done: [string, string][] = [];

describe("moving version 2 item keys under the master key", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    s = await getSodium();
    st.wipe("locked"); // a new unlock
    Object.assign(st, { master: new Uint8Array(32).fill(6), own: new Set<string>(), posts: [], noted: [], answer: () => 204, oldApps: false });
    keys.clear(); done = [];
  });
  afterEach(() => { vi.useRealTimers(); });

  it("sends this phone's own items as version 1, which opens to the same key", async () => {
    st.own = new Set([id(1), id(2)]);
    note(1); note(2);
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(1), id(2)]);
    for (const p of st.posts) {
      const w = unb64(s, p.wrapped);
      expect(w[0]).toBe(1);
      expect(w.length).toBe(73);
      expect(s.memcmp(unwrapItemKey(s, w, st.master!, p.id), keys.get(p.id)!)).toBe(true);
    }
    // still this phone's own (with the new wrapped key), and the library hears of it
    expect(st.noted).toEqual(st.posts);
    expect(done).toEqual(st.posts.map((p) => [p.id, p.wrapped]));
  });

  it("this phone's own background uploads sealed as version 3 go to version 1; another version 3 key stays", async () => {
    st.own = new Set([id(1)]);
    st.oldApps = true; // version 1 never waits for older Android apps
    for (const n of [1, 2]) {
      const k = s.randombytes_buf(32);
      keys.set(id(n), k.slice());
      noteSealedV3(id(n), `v3-${n}`, k, aged()); // old enough that a version 2 key would be sealed again
    }
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(1)]);
    const w = unb64(s, st.posts[0].wrapped);
    expect(w[0]).toBe(1);
    expect(s.memcmp(unwrapItemKey(s, w, st.master!, id(1)), keys.get(id(1))!)).toBe(true);
    expect(st.noted).toEqual(st.posts); // still this phone's own, with the version 1 key
    expect(rewrapState().queued).toEqual([]);
  });

  it("never an item this phone can't show it uploaded", async () => {
    st.own = new Set([id(2)]);
    note(1); note(2); note(3);
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(2)]);
    expect(rewrapState().queued).toEqual([]);
  });

  it("each item once per unlock, however often it is met", async () => {
    st.own = new Set([id(1)]);
    note(1); note(1);
    await drain();
    note(1);
    await drain();
    expect(st.posts).toHaveLength(1);
    st.wipe("locked"); // the next unlock may try it again (the library then has the version 1 key anyway)
    note(1);
    await drain();
    expect(st.posts).toHaveLength(2);
  });

  it("is quiet about 404 and 409 and goes on with the rest", async () => {
    st.own = new Set([id(1), id(2), id(3), id(4), id(5)]);
    st.answer = (i) => (i === id(5) ? 204 : i === id(1) || i === id(3) ? 404 : 409);
    for (let n = 1; n <= 5; n++) note(n);
    await drain();
    expect(st.posts).toHaveLength(5);
    expect(st.noted.map((p) => p.id)).toEqual([id(5)]); // only what moved
    expect(rewrapState().givenUp).toBe(false);
  });

  it("gives up for this unlock after a few other failures in a row", async () => {
    st.own = new Set(Array.from({ length: 8 }, (_, n) => id(n + 1)));
    st.answer = () => 500;
    for (let n = 1; n <= 8; n++) note(n);
    await drain();
    expect(st.posts).toHaveLength(REWRAP_MAX_FAILURES);
    expect(rewrapState()).toMatchObject({ givenUp: true, queued: [] });
    // nothing more in this unlock
    st.answer = () => 204;
    note(9);
    await drain();
    expect(st.posts).toHaveLength(REWRAP_MAX_FAILURES);
    // the next unlock starts over
    st.wipe("locked");
    note(1);
    await drain();
    expect(st.posts.at(-1)!.id).toBe(id(1));
  });

  it("a server from before version 3 (404 for every item) is left alone for the rest of the unlock", async () => {
    st.own = new Set(Array.from({ length: 12 }, (_, n) => id(n + 1)));
    st.answer = () => 404;
    for (let n = 1; n <= 12; n++) note(n);
    await drain();
    expect(st.posts).toHaveLength(REWRAP_MAX_MISSING);
    expect(rewrapState()).toMatchObject({ givenUp: true, queued: [] });
  });

  it("stops when the library locks and wipes what was queued", async () => {
    st.own = new Set([id(1), id(2), id(3)]);
    st.answer = (i) => { if (i === id(1)) { st.master = null; st.wipe("locked"); } return 204; };
    const kept: Uint8Array[] = [];
    for (const n of [1, 2, 3]) { const k = s.randombytes_buf(32); kept.push(k); noteSealedV2(id(n), "v2", k, young()); }
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(1)]);
    expect(st.noted).toEqual([]);
    expect(rewrapState().queued).toEqual([]);
    // the caller's keys are its own: the queue kept copies
    expect(kept.every((k) => k.some((b) => b !== 0))).toBe(true);

  });

  it("seals someone else's leftover version 2 keys again with version 3 once old enough, never version 1", async () => {
    st.own = new Set([id(1)]);
    note(1, aged()); // this phone's own: version 1, however old
    note(2, aged()); // not this phone's, old: version 3
    note(3); // not this phone's, young: left to the phone that uploaded it
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(1), id(2)]);
    const [v1, v3] = st.posts.map((p) => unb64(s, p.wrapped));
    expect([v1[0], v1.length]).toEqual([1, 73]);
    expect([v3[0], v3.length]).toEqual([3, 1209]);
    // sealed to the X-Wing pair from the master key, to the very same key and item
    expect(s.memcmp(openSealedItemKeyV3(s, v3, kemKeyPair(s, st.master!), id(2)), keys.get(id(2))!)).toBe(true);
    // only the version 1 one stays this phone's own; the library hears of both
    expect(st.noted.map((p) => p.id)).toEqual([id(1)]);
    expect(done.map(([i]) => i)).toEqual([id(1), id(2)]);
  });

  it("a server that takes no version 3 key (400, 413) gets none more in this unlock, and still its own version 1 ones", async () => {
    for (const status of [400, 413]) {
      st.wipe("locked");
      Object.assign(st, { posts: [], noted: [], own: new Set([id(9)]) });
      st.answer = (i) => (i === id(9) ? 204 : status);
      note(1, aged()); note(2, aged()); note(9, aged());
      await drain();
      expect(st.posts.map((p) => p.id)).toEqual([id(1), id(9)]);
      expect(rewrapState()).toMatchObject({ noV3: true, givenUp: false });
      expect(st.noted.map((p) => p.id)).toEqual([id(9)]);
    }
  });

  it("a device that moved the key first (409) is the end of it", async () => {
    st.own = new Set([id(1)]);
    st.answer = () => 409;
    note(1, aged()); note(2, aged());
    await drain();
    expect(st.posts).toHaveLength(2);
    expect(st.noted).toEqual([]);
    expect(done).toEqual([]);
  });

  it("no version 3 while an Android app too old for it is signed in (or the server doesn't say), still version 1", async () => {
    for (const oldApps of [true, undefined]) {
      st.wipe("locked");
      Object.assign(st, { posts: [], noted: [], own: new Set([id(9)]), oldApps });
      note(1, aged()); note(9, aged());
      await drain();
      expect(st.posts.map((p) => p.id)).toEqual([id(9)]);
    }
  });
});
