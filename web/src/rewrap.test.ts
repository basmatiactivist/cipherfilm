import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMe } from "./test-account";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import { encryptMeta, kemKeyPair, newItemKey, openSealedItemKeyV3, sealItemKeyV3, wrapItemKey } from "./crypto/item";
import { sealItemKey } from "./crypto/v2fixture";
import { RESEAL_AFTER_S, resealDue, resealV3, rewrapV1 } from "./crypto/reseal";

// Leftover version-2 item keys are sealed again to the account's X-Wing key (version 3) by the unlocked browser
// (docs/CRYPTO.md section 3): never to version 1 (which counts as made by the owner's devices), only once old enough,
// checked to open back to the same key, once per unlock, quiet on 404 and 409, stopped by 400 (an older server), 413
// or a few failures. Real crypto; the server is a stand-in.
const st = vi.hoisted(() => ({
  posts: [] as { id: string; wrapped: string }[],
  answer: (_id: string): number => 204,
  code: "",
  list: [] as unknown[],
}));
vi.mock("./api", () => {
  class ApiError extends Error { constructor(public status: number) { super(`status ${status}`); } get code() { return st.code; } }
  return {
    ApiError,
    api: async (method: string, path: string, body?: { wrapped_item_key: string }) => {
      if (method === "GET" && path.startsWith("/api/items")) return { items: st.list, next: "", cursor: "c" + Math.random(), quota_left: 1, unlimited: true };
      const id = /^\/api\/items\/([0-9a-f]{32})\/rewrap$/.exec(path)?.[1];
      if (method !== "POST" || !id) throw new Error(`unexpected ${method} ${path}`);
      st.posts.push({ id, wrapped: body!.wrapped_item_key });
      const status = st.answer(id);
      if (status !== 204) throw new ApiError(status);
      return null;
    },
    getBytes: async () => new Uint8Array(), putBytes: async () => {},
  };
});
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

import { mem } from "./state";
import { forgetReseal, kickReseal, noteSealedV2, resealState, RESEAL_MAX_FAILURES } from "./rewrap";

let s: Sodium;
const master = new Uint8Array(32).fill(4);
const old = Math.floor(Date.now() / 1000) - RESEAL_AFTER_S - 60;
const id = (n: number) => n.toString(16).padStart(32, "0");
const keys = new Map<string, Uint8Array>();
beforeAll(async () => { s = await getSodium(); });
function note(n: number, createdAt = old) {
  const k = s.randombytes_buf(32);
  keys.set(id(n), k.slice());
  noteSealedV2(id(n), createdAt, k);
}
async function drain() {
  const p = kickReseal();
  await vi.runAllTimersAsync();
  await p;
}
const opens = (p: { id: string; wrapped: string }) => {
  const w = unb64(s, p.wrapped);
  const kem = kemKeyPair(s, master);
  return w[0] === 3 && w.length === 1209 && s.memcmp(openSealedItemKeyV3(s, w, kem, p.id), keys.get(p.id)!);
};

describe("the checks before a key is sent", () => {
  it("version 3 and version 1 open back to the same key, for the same item only", () => {
    const k = newItemKey(s), kem = kemKeyPair(s, master);
    const w3 = resealV3(s, k, kem, id(1));
    expect(s.memcmp(openSealedItemKeyV3(s, w3, kem, id(1)), k)).toBe(true);
    expect(() => openSealedItemKeyV3(s, w3, kem, id(2))).toThrow();
    expect(rewrapV1(s, k, master, id(1))[0]).toBe(1);
    // a public key that isn't the pair's: what it seals doesn't open with the pair, so nothing would be sent
    const other = kemKeyPair(s, new Uint8Array(32).fill(5));
    expect(() => resealV3(s, k, { pk: other.pk, sk: kem.sk }, id(1))).toThrow();
  });
  it("only keys older than the time left to the uploading phone", () => {
    const now = 1_800_000_000_000;
    expect(resealDue(now / 1000 - RESEAL_AFTER_S, now)).toBe(true);
    expect(resealDue(now / 1000 - RESEAL_AFTER_S + 1, now)).toBe(false);
    expect(resealDue(0, now)).toBe(false);
    expect(resealDue(Number.NaN, now)).toBe(false);
    expect(RESEAL_AFTER_S).toBe(90 * 86400);
  });
});

describe("sealing leftover version 2 keys again with version 3", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    forgetReseal(); // a new unlock
    mem.me = { ...accountMe(s, master), kem_pubkey: "", old_android_apps: false } as never;
    mem.masterKey = master;
    Object.assign(st, { posts: [], answer: () => 204, list: [], code: "" });
    keys.clear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("sends version 3 keys that open to the same key with the pair from the master key, never version 1", async () => {
    note(1); note(2);
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(1), id(2)]);
    for (const p of st.posts) expect(opens(p)).toBe(true);
    expect(resealState().queued).toEqual([]);
  });

  it("leaves young keys to the phone that uploaded them, and a server without version 3 alone", async () => {
    note(1, Math.floor(Date.now() / 1000) - 3600);
    delete (mem.me as any).kem_pubkey;
    note(2);
    await drain();
    expect(st.posts).toEqual([]);
    expect(resealState().queued).toEqual([]);
  });

  it("nothing while an Android app too old for version 3 is signed in, or the server doesn't say", async () => {
    (mem.me as any).old_android_apps = true;
    note(1);
    delete (mem.me as any).old_android_apps; // a server from before
    note(2);
    await drain();
    expect(st.posts).toEqual([]);
    expect(resealState().queued).toEqual([]);
    // one that signs in while keys are queued: the rest waits for a later unlock
    forgetReseal();
    (mem.me as any).old_android_apps = false;
    note(3); note(4);
    (mem.me as any).old_android_apps = true;
    await drain();
    expect(st.posts).toEqual([]);
    expect(resealState()).toMatchObject({ givenUp: true, queued: [] });
  });

  it("each key once per unlock, again after the next unlock; a lock stops it and wipes the keys", async () => {
    note(1);
    note(1);
    await drain();
    expect(st.posts.length).toBe(1);
    note(1);
    await drain();
    expect(st.posts.length).toBe(1);
    forgetReseal();
    note(1);
    const k = [...(resealState().queued)];
    expect(k).toEqual([id(1)]);
    mem.masterKey = null; // locked before it ran
    await drain();
    expect(st.posts.length).toBe(1);
  });

  it("is quiet on 404 and 409, and goes on", async () => {
    st.answer = (i) => (i === id(1) ? 409 : i === id(2) ? 404 : 204);
    note(1); note(2); note(3);
    await drain();
    expect(st.posts.map((p) => p.id)).toEqual([id(1), id(2), id(3)]);
    expect(resealState().givenUp).toBe(false);
  });

  it("stops for this unlock when the server says an older Android app is signed in", async () => {
    st.answer = () => 409;
    st.code = "old_android_apps";
    note(1); note(2);
    await drain();
    expect(st.posts.length).toBe(1);
    expect(resealState()).toMatchObject({ givenUp: true, queued: [] });
  });

  it("stops for this unlock on 400 (a server that takes only version 1) and on 413 (the storage limit)", async () => {
    for (const status of [400, 413]) {
      forgetReseal();
      st.posts = [];
      st.answer = () => status;
      note(10 + status); note(11 + status);
      await drain();
      expect(st.posts.length).toBe(1);
      expect(resealState()).toMatchObject({ givenUp: true, queued: [] });
      note(12 + status);
      expect(resealState().queued).toEqual([]);
    }
  });

  it("stops after a few other failures in a row", async () => {
    st.answer = () => 500;
    for (let n = 1; n <= RESEAL_MAX_FAILURES + 2; n++) note(n);
    await drain();
    expect(st.posts.length).toBe(RESEAL_MAX_FAILURES);
    expect(resealState().givenUp).toBe(true);
  });
});

describe("the library queues what it opened", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    Object.assign(st, { posts: [], answer: () => 204, list: [] });
    keys.clear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("only version 2 keys that opened their metadata, never version 1 or 3 keys or a broken item", async () => {
    const items = await import("./items");
    items.forgetDecrypted();
    const me = accountMe(s, master);
    mem.me = { ...me, kem_pubkey: "", old_android_apps: false } as never;
    mem.masterKey = master;
    const kem = kemKeyPair(s, master);
    const meta = { name: "a.jpg", mime: "image/jpeg", size: 10, lastModified: 1, capture_ts: 1 };
    const rec = (n: number, wrap: (k: Uint8Array) => Uint8Array, metaKey?: Uint8Array) => {
      const k = newItemKey(s);
      keys.set(id(n), k);
      return { id: id(n), kind: "image", size: 10, segment_count: 1, created_at: old, has_thumb: false, has_preview: false,
        wrapped_item_key: b64(s, wrap(k)), meta_enc: b64(s, encryptMeta(s, meta, metaKey ?? k, id(n))) };
    };
    st.list = [
      rec(1, (k) => sealItemKey(s, k, me.publicKey, id(1))),
      rec(2, (k) => wrapItemKey(s, k, master, id(2))),
      rec(3, (k) => sealItemKeyV3(s, k, kem.pk, id(3))),
      rec(4, (k) => sealItemKey(s, k, me.publicKey, id(4)), newItemKey(s)), // its metadata is under another key: broken
    ];
    const got = await items.loadItems();
    expect(got.items.find((i) => i.id === id(4))?.broken).toBe(true);
    await vi.runAllTimersAsync();
    await kickReseal();
    expect(st.posts.map((p) => p.id)).toEqual([id(1)]);
    expect(opens(st.posts[0])).toBe(true);
    items.forgetDecrypted();
  });
});
