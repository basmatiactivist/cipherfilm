import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Comments and hearts in shared albums on the phone (comments.ts, docs/SHARING.md section 18) against a stand-in for
// the server's comment routes: pages applied and started again at a reset, a comment that verifies and opens, a new key
// meanwhile (409 epoch_changed: written once more under it), who may delete, what is unread, which key an author's
// signature is checked with, blocked people left out, and the words of the new-comment notice. Real crypto (the web's
// libsodium.js in place of the phone's native module, as the other sharing tests).
const files = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-file-system", () => {
  class Directory { constructor(public base: unknown, public name: string) {} get exists() { return true; } create() {} delete() { files.clear(); } }
  class File {
    path: string;
    constructor(dir: { name: string }, name: string) { this.path = `${dir.name}/${name}`; }
    get exists() { return files.has(this.path); }
    textSync() { return files.get(this.path) ?? ""; }
    write(text: string) { files.set(this.path, text); return Promise.resolve(); }
  }
  return { Directory, File, Paths: { document: "doc" } };
});
const hooks = vi.hoisted(() => ({ wipe: [] as (() => void)[] }));
const st = vi.hoisted(() => ({
  me: "", unlock: null as unknown, share: null as unknown, refreshed: null as unknown, blocked: [] as string[], doc: { v: 1, c: {} } as unknown,
  handle: (_m: string, _p: string, _b?: unknown): Promise<unknown> => Promise.resolve(null), refreshes: 0,
}));
vi.mock("./session", () => ({ onWipe: (f: () => void) => { hooks.wipe.push(f); }, onOwnSignOut: () => {}, session: () => ({ me: { user: { id: st.me } } }) }));
vi.mock("./api", () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public detail = "", public code = "", public body: unknown = null) { super(message); }
  }
  return { ApiError, api: (m: string, p: string, b?: unknown) => st.handle(m, p, b) };
});
vi.mock("./unlock", () => ({ currentUnlock: () => st.unlock }));
vi.mock("./sigkey", async () => {
  const { signingKeys, fingerprint } = await import("@crypto/sign");
  const { getSodium } = await import("@crypto/sodium");
  const s = await getSodium();
  const cache = new Map<Uint8Array, { keys: ReturnType<typeof signingKeys>; fp: Uint8Array }>();
  return { ownSigning: (_s: unknown, master: Uint8Array) => { if (!cache.has(master)) { const keys = signingKeys(s, master); cache.set(master, { keys, fp: fingerprint(s, keys.pk) }); } return cache.get(master)!; } };
});
vi.mock("./contacts", () => ({ loadContacts: async () => st.doc }));
vi.mock("./safety", () => ({ loadSharing: async () => ({ blocked: st.blocked.map((userId) => ({ userId, email: "", at: 0 })) }) }));
vi.mock("./sharesStore", () => ({
  shareById: (id: string) => ((st.share as { id: string } | null)?.id === id ? st.share : undefined),
  refreshShares: async () => { st.refreshes++; if (st.refreshed) st.share = st.refreshed; return st.share ? [st.share] : []; },
}));
vi.mock("./shares", () => ({
  storeId: () => "account",
  checkedId: (id: string) => { if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("bad id"); return id; },
}));

import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { fingerprint, signingKeys, type SigningKeys } from "@crypto/sign";
import { commentKey, decryptComment, verifyComment, type CommentPlace } from "@crypto/comment";
import { applyCommentsPage, emptyCommentState, inAlbumNow, openComments, type CommentsPage, type RawComment } from "@crypto/commentview";
import type { ContactsDoc, Identity } from "@crypto/contacts";
import { ApiError } from "./api";
import {
  authorKeys, authorName, buildComment, canDelete, canReport, commentsNow, deleteComment, fetchComments, heartsOf, markSeen, postComment,
  refreshComments, setHeart, unreadIn,
} from "./comments";
import type { MemberView, Share } from "./shares";
import type { Unlock } from "./unlock";
import { setLang } from "./i18n";
import { de } from "./i18n.de";
import { noticeOpens, noticeText, visibleNotices } from "./notices";
import { alertText } from "./noticeAlerts";

let s: Sodium;
const hexId = (n: number) => n.toString(16).padStart(32, "0");
const SHARE = "c".repeat(32);
const PHOTO = "d".repeat(32);

interface Person { id: string; email: string; master: Uint8Array; keys: SigningKeys; identity: Identity; unlock: Unlock }
function person(n: number, email: string): Person {
  const master = s.randombytes_buf(32);
  const keys = signingKeys(s, master);
  const id = hexId(n);
  const identity: Identity = { userId: id, email, sigPubkey: keys.pk, kemPubkey: new Uint8Array(0), fp: fingerprint(s, keys.pk) };
  const unlock = { me: { user: { id, email } }, masterKey: master, live: () => true, check: () => {} } as unknown as Unlock;
  return { id, email, master, keys, identity, unlock };
}

let owner: Person, member: Person, other: Person, gone: Person;
let key: Uint8Array;

const memberView = (p: Person, status: MemberView["status"], pin: "same" | "new" | "changed" = "same"): MemberView =>
  ({ userId: p.id, email: p.email, state: status === "left" ? "left" : "joined", role: "add", status, person: status === "left" ? null : { identity: p.identity, pin, compared: false } });

/** The album as `viewer` sees it once it checked out: the owner, the member (ok) and another member (unverified). */
function shareFor(viewer: Person, epoch = 1, k = key, extra: Partial<Share> = {}): Share {
  return {
    id: SHARE, kind: "album", state: viewer === owner ? "owner" : "joined", role: viewer === owner ? "owner" : "add", canAdd: true, frozen: false, epoch,
    needsRotation: false, keyDue: false, name: "Summer", ownerId: owner.id, ownerEmail: owner.email,
    owner: { identity: owner.identity, pin: viewer === owner ? "same" : "same", compared: false },
    members: [memberView(member, "ok"), memberView(other, "unverified")], links: [], itemCount: 1, createdAt: 1, key: k, raw: {} as Share["raw"], ...extra,
  };
}

/** The server's comments of the album, as rows; hearts; and what it answers. */
class Server {
  comments: (RawComment & { rev: number })[] = [];
  hearts = new Map<string, { item_id: string; user_id: string; at: number; rev: number }>();
  removed: { key: string; rev: number }[] = [];
  rev = 0; epoch = 1; created = 1_800_000_000;
  calls: { method: string; path: string; body: any }[] = [];
  refuse: ((body: any) => ApiError | null) | null = null;
  pageSize = 1000;
  resetOnce = false;

  async handle(method: string, path: string, body: any): Promise<unknown> {
    this.calls.push({ method, path, body });
    const base = `/api/shares/${SHARE}`;
    if (method === "GET" && path.startsWith(`${base}/comments`)) {
      const since = Number(new URL("http://x" + path).searchParams.get("since") ?? "0") || 0;
      if (this.resetOnce && since) { this.resetOnce = false; return { comments: [], hearts: [], removed: [], chain: {}, cursor: String(this.rev), more: false, reset: true }; }
      const cs = this.comments.filter((c) => c.rev > since).slice(0, this.pageSize);
      const top = cs.length === this.pageSize ? cs[cs.length - 1].rev : this.rev;
      return {
        comments: cs.map(({ rev: _r, ...c }) => c), hearts: [...this.hearts.values()].filter((h) => h.rev > since && h.rev <= top).map(({ rev: _r, ...h }) => h),
        removed: this.removed.filter((r) => r.rev > since && r.rev <= top).map((r) => r.key), chain: {}, cursor: String(top), more: top < this.rev, reset: false,
      } satisfies CommentsPage;
    }
    if (method === "POST" && path === `${base}/comments`) {
      const no = this.refuse?.(body);
      if (no) throw no;
      if (body.epoch !== this.epoch) throw new ApiError(409, "epoch_changed", "", "epoch_changed", { code: "epoch_changed", epoch: this.epoch });
      this.add({ ...body, author_id: st.me });
      return { ok: true, created_at: this.created };
    }
    let m: RegExpMatchArray | null;
    if (method === "DELETE" && (m = path.match(/\/comments\/([0-9a-f]{32})$/))) {
      const i = this.comments.findIndex((c) => c.id === m![1]);
      if (i < 0) throw new ApiError(404, "not found");
      this.comments.splice(i, 1);
      this.removed.push({ key: `c:${m[1]}`, rev: ++this.rev });
      return { ok: true };
    }
    if ((m = path.match(/\/items\/([0-9a-f]{32})\/heart$/))) {
      const k = `${m[1]}:${st.me}`;
      if (method === "PUT") this.hearts.set(k, { item_id: m[1], user_id: st.me, at: 1, rev: ++this.rev });
      else if (this.hearts.delete(k)) this.removed.push({ key: `h:${k}`, rev: ++this.rev });
      return { ok: true };
    }
    throw new ApiError(404, "not handled " + method + " " + path);
  }
  add(c: Omit<RawComment, "created_at"> & { created_at?: number }) {
    this.comments.push({ created_at: ++this.created, ...c, rev: ++this.rev } as RawComment & { rev: number });
  }
  /** a comment written by `p` on another device (their own app) */
  write(p: Person, text: string, itemId: string | null = null, epoch = this.epoch, k = key) {
    const b = buildComment(s, { id: SHARE, epoch, key: k }, itemId, text, p.id, p.keys, Math.floor(Date.now() / 1000));
    this.add({ ...b, author_id: p.id });
    return b.id;
  }
}

let server: Server;
const as = (p: Person) => { st.me = p.id; st.unlock = p.unlock; st.share = shareFor(p); };

beforeAll(async () => {
  s = await getSodium();
});
beforeEach(() => {
  for (const f of hooks.wipe) f(); // what the store holds goes, as at a lock
  files.clear();
  owner = person(1, "owner@example.test"); member = person(2, "member@example.test"); other = person(3, "other@example.test"); gone = person(4, "gone@example.test");
  key = s.randombytes_buf(32);
  server = new Server();
  st.handle = (m, p, b) => server.handle(m, p, b);
  st.blocked = []; st.doc = { v: 1, c: {} }; st.refreshed = null; st.refreshes = 0;
  as(member);
  setLang("en");
});

describe("loading the comments", () => {
  it("applies page after page from the cursor, and starts again from nothing at a reset", async () => {
    for (let i = 0; i < 5; i++) server.write(owner, `c${i}`);
    server.pageSize = 2;
    let state = await fetchComments(SHARE, emptyCommentState(), (p) => server.handle("GET", p, undefined) as Promise<CommentsPage>);
    expect(state.comments.size).toBe(5);
    const gets = server.calls.filter((c) => c.method === "GET").map((c) => c.path);
    expect(gets[0]).toBe(`/api/shares/${SHARE}/comments`); // from the start: no since
    expect(gets.slice(1).every((p) => p.includes("?since="))).toBe(true);
    expect(gets.length).toBe(3);

    // one removed and one new: only what changed comes, applied to what this phone has
    const first = [...state.comments.keys()][0];
    await server.handle("DELETE", `/api/shares/${SHARE}/comments/${first}`, undefined);
    server.write(member, "new");
    server.pageSize = 1000;
    state = await fetchComments(SHARE, state, (p) => server.handle("GET", p, undefined) as Promise<CommentsPage>);
    expect(state.comments.size).toBe(5);
    expect(state.comments.has(first)).toBe(false);

    // the server says reset: everything is loaded again from the start
    server.resetOnce = true;
    server.calls = [];
    const stale = applyCommentsPage(state, { comments: [], hearts: [], removed: [], chain: {}, cursor: state.cursor, more: false, reset: false });
    stale.comments.set("f".repeat(32), { ...[...state.comments.values()][0], id: "f".repeat(32) }); // a row the server no longer has
    state = await fetchComments(SHARE, stale, (p) => server.handle("GET", p, undefined) as Promise<CommentsPage>);
    expect(state.comments.has("f".repeat(32))).toBe(false);
    expect(state.comments.size).toBe(5);
    expect(server.calls.map((c) => c.path)[1]).toBe(`/api/shares/${SHARE}/comments`);
  });

  it("on a server without comments the buttons stay away (no error)", async () => {
    st.handle = async () => { throw new ApiError(404, "not found"); };
    await refreshComments(SHARE);
    expect(commentsNow(SHARE)?.unsupported).toBe(true);
    expect(commentsNow(SHARE)?.error).toBeUndefined();
  });
});

describe("writing a comment", () => {
  it("is encrypted under the epoch's comment key and signed for its place: it verifies and opens, and nothing else does", () => {
    const ts = 1_800_000_123;
    const b = buildComment(s, { id: SHARE, epoch: 1, key }, PHOTO, "  Lovely light\r\nhere ", member.id, member.keys, ts);
    expect(b.item_id).toBe(PHOTO);
    expect(b.epoch).toBe(1);
    const p: CommentPlace = { shareId: SHARE, epoch: 1, itemId: PHOTO, commentId: b.id, authorId: member.id, ts };
    const ct = unb64(s, b.ct);
    expect(verifyComment(s, member.keys.pk, p, ct, unb64(s, b.sig))).toBe(true);
    expect(verifyComment(s, owner.keys.pk, p, ct, unb64(s, b.sig))).toBe(false);
    expect(verifyComment(s, member.keys.pk, { ...p, itemId: null }, ct, unb64(s, b.sig))).toBe(false);
    expect(decryptComment(s, ct, commentKey(s, key, 1), p)).toBe("Lovely light\nhere");
    expect(() => decryptComment(s, ct, commentKey(s, s.randombytes_buf(32), 1), p)).toThrow();
  });

  it("refuses empty text, more than 1000 characters and control characters before anything is sent", () => {
    for (const bad of ["   ", "x".repeat(1001), "a\u202eb", "a\u0007b"]) expect(() => buildComment(s, { id: SHARE, epoch: 1, key }, null, bad, member.id, member.keys, 1)).toThrow(/1,000 characters/);
    expect(() => buildComment(s, { id: SHARE, epoch: 1, key }, null, "😀".repeat(1000), member.id, member.keys, 1)).not.toThrow();
  });

  it("goes to the server and shows for everyone, verified, with its text", async () => {
    await postComment(SHARE, null, "Hello album");
    const post = server.calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe(`/api/shares/${SHARE}/comments`);
    expect(Object.keys(post.body).sort()).toEqual(["ct", "epoch", "id", "item_id", "sig", "ts"]);
    expect(post.body.item_id).toBe("");
    expect(JSON.stringify(post.body)).not.toContain("Hello");
    const views = commentsNow(SHARE)!.views!;
    expect(views.map((v) => [v.text, v.status, v.authorId])).toEqual([["Hello album", "ok", member.id]]);
    // the owner's phone opens it too, with the member's signed key
    as(owner);
    await refreshComments(SHARE);
    expect(commentsNow(SHARE)!.views!.map((v) => v.text)).toEqual(["Hello album"]);
  });

  it("the album's key changed meanwhile (409 epoch_changed): the shares load again and it goes once more under the new key", async () => {
    const key2 = s.randombytes_buf(32);
    server.epoch = 2;
    st.refreshed = shareFor(member, 2, key2);
    await postComment(SHARE, PHOTO, "after the change");
    const posts = server.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.body.epoch)).toEqual([1, 2]);
    expect(st.refreshes).toBe(1);
    const b = posts[1].body;
    const p: CommentPlace = { shareId: SHARE, epoch: 2, itemId: PHOTO, commentId: b.id, authorId: member.id, ts: b.ts };
    expect(decryptComment(s, unb64(s, b.ct), commentKey(s, key2, 2), p)).toBe("after the change");
  });

  it("tries only once more, and says in plain words what the server refused", async () => {
    server.epoch = 3;
    st.refreshed = shareFor(member, 2, s.randombytes_buf(32));
    await expect(postComment(SHARE, null, "x")).rejects.toThrow("The album's key just changed. Try again.");
    expect(server.calls.filter((c) => c.method === "POST").length).toBe(2);
    server.epoch = 1; st.share = shareFor(member);
    const cases: [ApiError, string][] = [
      [new ApiError(409, "", "", "needs_rotation"), "The album's key is being renewed. Try again in a moment."],
      [new ApiError(400, "", "", "clock"), "Your phone's clock is off. Set the right time and try again."],
      [new ApiError(400, "", "", "too_many"), "This album can't take any more comments."],
      [new ApiError(429, "slow down"), "You've written many comments in the last hour. Try again later."],
      [new ApiError(400, "", "", "signature"), "Your sharing key on the server isn't the one your devices make."],
    ];
    for (const [e, msg] of cases) {
      server.refuse = () => e;
      await expect(postComment(SHARE, null, "x")).rejects.toThrow(msg);
    }
  });

  it("isn't possible in an album that didn't check out", async () => {
    st.share = shareFor(member, 1, key, { problem: "unverified", key: undefined });
    await expect(postComment(SHARE, null, "x")).rejects.toThrow("This shared album couldn't be verified.");
    expect(server.calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("deleting and reporting", () => {
  it("one's own comments; the owner any; others' can be reported, never one's own", () => {
    const sh = shareFor(member);
    expect(canDelete({ authorId: member.id }, member.id, sh)).toBe(true);
    expect(canDelete({ authorId: owner.id }, member.id, sh)).toBe(false);
    expect(canDelete({ authorId: other.id }, member.id, sh)).toBe(false);
    expect(canDelete({ authorId: member.id }, owner.id, shareFor(owner))).toBe(true);
    expect(canReport({ authorId: owner.id }, member.id)).toBe(true);
    expect(canReport({ authorId: member.id }, member.id)).toBe(false);
  });

  it("a deleted comment leaves the list (one already gone counts as deleted)", async () => {
    const id = server.write(owner, "to delete");
    await refreshComments(SHARE);
    expect(commentsNow(SHARE)!.views!.length).toBe(1);
    as(owner);
    await deleteComment(SHARE, id);
    expect(commentsNow(SHARE)!.views!.length).toBe(0);
    await expect(deleteComment(SHARE, id)).resolves.toBeUndefined();
  });

  it("names the author by the album: You, the owner's or a member's e-mail, else a former member", () => {
    const sh = shareFor(member);
    expect(authorName(member.id, member.id, sh)).toBe("You");
    expect(authorName(owner.id, member.id, sh)).toBe(owner.email);
    expect(authorName(other.id, member.id, sh)).toBe(other.email);
    expect(authorName(gone.id, member.id, sh)).toBe("A former member");
    setLang("de");
    expect(authorName(member.id, member.id, sh)).toBe("Sie");
    expect(authorName(gone.id, member.id, sh)).toBe("Ein ehemaliges Mitglied");
  });
});

describe("whose key checks a comment", () => {
  const doc = (...ps: Person[]): ContactsDoc => ({ v: 1, c: Object.fromEntries(ps.map((p) => [p.id, { e: p.email, k: b64(s, p.keys.pk), at: 1, ok: false }])) });

  it("one's own, the owner's checked key, a member whose signed key is the pinned one; a pinned former member; else none", () => {
    const f = authorKeys(s, shareFor(member), { id: member.id, sigPk: member.keys.pk }, doc(gone));
    expect(f(member.id)).toEqual(member.keys.pk);
    expect(f(owner.id)).toEqual(owner.keys.pk);
    expect(f(gone.id)).toEqual(gone.keys.pk); // a former member: the key pinned for them
    expect(f(other.id)).toBeNull(); // a member whose key isn't the one the owner signed, not pinned here
    expect(f(hexId(99))).toBeNull();
  });

  it("never a member whose key changed against the pin, nor anyone of an album that didn't check out", () => {
    const sh = shareFor(member, 1, key, { members: [memberView(other, "ok", "changed")] });
    expect(authorKeys(s, sh, { id: member.id, sigPk: member.keys.pk }, null)(other.id)).toBeNull();
    const bad = shareFor(member, 1, key, { problem: "unverified" });
    const f = authorKeys(s, bad, { id: member.id, sigPk: member.keys.pk }, null);
    expect(f(owner.id)).toBeNull();
    expect(f(member.id)).toEqual(member.keys.pk);
  });

  it("a comment by someone without a trusted key, or by a former member, shows as not verified, without its text", async () => {
    server.write(other, "who am I");
    server.write(gone, "from before");
    server.write(owner, "still here");
    st.doc = doc(gone);
    await refreshComments(SHARE);
    const v = commentsNow(SHARE)!.views!;
    // written in the same second: shown in id order, which is random here. A former member's pinned key checks their
    // signature, but nothing says they wrote it before they lost access (with the server they could add one dated so)
    expect(v.map((x) => [x.authorId, x.status, x.text]).sort()).toEqual([[other.id, "unverified", null], [gone.id, "unverified", null], [owner.id, "ok", "still here"]].sort());
  });

  it("a comment written under an older key the chain doesn't reach shows as unreadable", () => {
    const old = s.randombytes_buf(32);
    const b = buildComment(s, { id: SHARE, epoch: 1, key: old }, null, "old", owner.id, owner.keys, 5);
    const state = applyCommentsPage(emptyCommentState(), { comments: [{ ...b, author_id: owner.id, created_at: 5 }], hearts: [], removed: [], chain: {}, cursor: "1", more: false, reset: false });
    const sh = shareFor(member, 2);
    const views = openComments(s, state, { shareId: SHARE, epoch: 2, shareKey: key, authorKey: authorKeys(s, sh, { id: member.id, sigPk: member.keys.pk }, null), blocked: new Set(), current: inAlbumNow(sh.ownerId, sh.members) });
    expect(views.map((x) => x.status)).toEqual(["unreadable"]);
  });
});

describe("blocked people and hearts", () => {
  it("leaves blocked people's comments and hearts out; a heart given here shows at once", async () => {
    server.write(owner, "from the owner");
    server.write(other, "blocked one");
    server.hearts.set(`${PHOTO}:${other.id}`, { item_id: PHOTO, user_id: other.id, at: 1, rev: ++server.rev });
    server.hearts.set(`${PHOTO}:${owner.id}`, { item_id: PHOTO, user_id: owner.id, at: 1, rev: ++server.rev });
    st.blocked = [other.id];
    await refreshComments(SHARE);
    expect(commentsNow(SHARE)!.views!.map((v) => v.authorId)).toEqual([owner.id]);
    expect(heartsOf(commentsNow(SHARE), PHOTO, member.id)).toEqual({ count: 1, mine: false, who: [owner.id] });
    await setHeart(SHARE, PHOTO, true);
    expect(server.calls.some((c) => c.method === "PUT" && c.path === `/api/shares/${SHARE}/items/${PHOTO}/heart`)).toBe(true);
    expect(heartsOf(commentsNow(SHARE), PHOTO, member.id).mine).toBe(true);
    await setHeart(SHARE, PHOTO, false);
    expect(heartsOf(commentsNow(SHARE), PHOTO, member.id)).toEqual({ count: 1, mine: false, who: [owner.id] });
  });
});

describe("what is new", () => {
  it("counts others' comments since the album's comments were last opened; opening marks them seen, kept on the phone", async () => {
    server.write(owner, "one");
    server.write(owner, "two", PHOTO);
    await postComment(SHARE, null, "mine"); // one's own never counts
    expect(unreadIn(SHARE, member.id)).toBe(2);
    expect(unreadIn(SHARE, member.id, null)).toBe(1);
    expect(unreadIn(SHARE, member.id, PHOTO)).toBe(1);
    markSeen(SHARE);
    expect(unreadIn(SHARE, member.id)).toBe(0);
    expect([...files.values()].join()).not.toContain("one"); // the marker only: no text on disk
    server.write(owner, "three");
    await refreshComments(SHARE);
    expect(unreadIn(SHARE, member.id)).toBe(1);
    // the marker outlives a lock (in the app's private files), the comments don't
    for (const f of hooks.wipe) f();
    expect(commentsNow(SHARE)).toBeNull();
    await refreshComments(SHARE);
    expect(unreadIn(SHARE, member.id)).toBe(1);
  });
});

describe("the notice of a new comment", () => {
  const n = { id: 7, kind: "share_comment" as const, device: "", at: 1_800_000_000 };
  it("is kept, leads to Albums, and names no one, in English and German", () => {
    expect(visibleNotices({ notices: [{ ...n, actor: "" }] }, new Set()).map((x) => x.kind)).toEqual(["share_comment"]);
    expect(noticeOpens("share_comment")).toBe("albums");
    setLang("en");
    expect(noticeText(n)).toMatch(/^New comment in a shared album \(.+\)\.$/);
    expect(alertText(n)).toEqual({ title: "Shared albums", text: "New comment in a shared album", publicTitle: "Notice from Cipherfilm" });
    setLang("de");
    expect(noticeText(n)).toMatch(/^Neuer Kommentar in einem geteilten Album \(.+\)\.$/);
    expect(alertText(n).text).toBe("Neuer Kommentar in einem geteilten Album");
    expect(alertText(n).title).toBe("Geteilte Alben");
  });
});

describe("German", () => {
  // every literal of the comment screens has German (the app-wide check is i18n.test.ts); formal "Sie"
  const src = Object.values(import.meta.glob(["./comments.ts", "./CommentsSheet.tsx"], { query: "?raw", import: "default", eager: true })).join("\n");
  it("has every text of comments.ts and CommentsSheet.tsx", () => {
    const lits = [...src.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g), ...src.matchAll(/\btn\(\s*[^,]+,\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"/g)]
      .flatMap((m) => m.slice(1)).filter((x): x is string => typeof x === "string").map((x) => x.replace(/\\(.)/g, "$1"));
    expect(lits.length).toBeGreaterThan(20);
    expect(lits.filter((x) => !(x in de))).toEqual([]);
    for (const x of lits) expect(de[x]).not.toMatch(/\b(du|dich|dir|dein\w*)\b/i);
  });
});
