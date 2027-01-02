import type { Sodium } from "./sodium";
import { unb64 } from "./sodium";
import { commentKeys, decryptComment, verifyComment, type CommentPlace } from "./comment";

// The comments and hearts of one shared album as the server lists them (GET /api/shares/{id}/comments, docs/SHARING.md
// section 18), kept current page by page, and what the apps show of them: each comment checked (the author's
// signature with the key this device trusts for them, then the text opened with its epoch's comment key). Shared by
// the web app and Android (@crypto/commentview); no requests in here.

export interface RawComment { id: string; item_id: string; author_id: string; epoch: number; ts: number; ct: string; sig: string; created_at: number }
export interface RawHeart { item_id: string; user_id: string; at: number }
export interface CommentsPage {
  comments: RawComment[];
  hearts: RawHeart[];
  /** "c:<comment id>" or "h:<item id>:<user id>" */
  removed: string[];
  /** epoch -> that epoch's comment key wrapped under the next epoch's (crypto/comment.ts) */
  chain: Record<string, string>;
  cursor: string;
  more: boolean;
  reset: boolean;
}

export interface CommentState {
  cursor: string;
  comments: Map<string, RawComment>;
  /** by "<item id>:<user id>" */
  hearts: Map<string, RawHeart>;
  chain: Map<number, string>;
}

export const emptyCommentState = (): CommentState => ({ cursor: "", comments: new Map(), hearts: new Map(), chain: new Map() });

const idRe = /^[0-9a-f]{32}$/;

export interface FetchCommentsOptions {
  /** the text when the server keeps starting over (more than two resets in one load) */
  failed: string;
  /** the error for a share id that isn't one (checked before it goes into the path) */
  badId: () => Error;
  /** checked after every page: true (the account locked or changed meanwhile) ends the load, nothing of it kept */
  stopped?: () => boolean;
}

/** Every page from the state's cursor on, applied (both apps: web comments.ts, the phone's comments.ts). A reset starts
 *  again from the beginning, at most twice; at most 1000 pages; a page that says "more" without moving the cursor on
 *  would loop, so what came is kept. null when `stopped` said so. */
export async function fetchComments(shareId: string, st: CommentState, get: (path: string) => Promise<CommentsPage>, o: FetchCommentsOptions & { stopped?: undefined }): Promise<CommentState>;
export async function fetchComments(shareId: string, st: CommentState, get: (path: string) => Promise<CommentsPage>, o: FetchCommentsOptions): Promise<CommentState | null>;
export async function fetchComments(shareId: string, st: CommentState, get: (path: string) => Promise<CommentsPage>, o: FetchCommentsOptions): Promise<CommentState | null> {
  if (!idRe.test(shareId)) throw o.badId();
  let cur = st;
  for (let pages = 0, resets = 0; pages < 1000; pages++) {
    const page = await get(`/api/shares/${shareId}/comments${cur.cursor ? `?since=${encodeURIComponent(cur.cursor)}` : ""}`);
    if (o.stopped?.()) return null;
    if (page?.reset) {
      if (++resets > 2) throw new Error(o.failed);
      cur = emptyCommentState();
      continue;
    }
    const next = applyCommentsPage(cur, page);
    if (!page.more || next.cursor === cur.cursor) return next;
    cur = next;
  }
  return cur;
}

/** A page applied to the state (a new state; the old one is left as it was). A page with reset: start again from an
 *  empty state and no cursor (the caller loads again). Rows that aren't well-formed are left out. */
export function applyCommentsPage(st: CommentState, page: CommentsPage): CommentState {
  if (page.reset) return emptyCommentState();
  const out: CommentState = { cursor: typeof page.cursor === "string" ? page.cursor : st.cursor, comments: new Map(st.comments), hearts: new Map(st.hearts), chain: new Map(st.chain) };
  for (const r of Array.isArray(page.removed) ? page.removed : []) {
    if (typeof r !== "string") continue;
    if (r.startsWith("c:")) out.comments.delete(r.slice(2));
    else if (r.startsWith("h:")) out.hearts.delete(r.slice(2));
  }
  for (const c of Array.isArray(page.comments) ? page.comments : []) {
    if (!c || !idRe.test(c.id) || !idRe.test(c.author_id) || (c.item_id !== "" && !idRe.test(c.item_id)) || !Number.isSafeInteger(c.epoch) ||
      !Number.isSafeInteger(c.ts) || typeof c.ct !== "string" || typeof c.sig !== "string") continue;
    out.comments.set(c.id, c);
  }
  for (const h of Array.isArray(page.hearts) ? page.hearts : []) {
    if (!h || !idRe.test(h.item_id) || !idRe.test(h.user_id)) continue;
    out.hearts.set(`${h.item_id}:${h.user_id}`, h);
  }
  if (page.chain && typeof page.chain === "object") {
    for (const [e, w] of Object.entries(page.chain)) if (/^[1-9][0-9]{0,9}$/.test(e) && typeof w === "string") out.chain.set(Number(e), w);
  }
  return out;
}

export interface CommentView {
  id: string;
  /** null: on the album as a whole */
  itemId: string | null;
  authorId: string;
  /** when the author wrote it (signed), unix seconds */
  ts: number;
  /** when the server took it, unix seconds (not signed: for what's new since a visit, never shown as the date) */
  createdAt: number;
  /** the text; null unless status is "ok" */
  text: string | null;
  /** ok: the author's signature verified and the text opened; unverified: the signature or the text didn't check out,
   *  this device has no key it trusts for the author, or the author is no longer in the album (inAlbumNow); unreadable: written under an older key this device can't
   *  reach (a new key made by an app from before comments) */
  status: "ok" | "unverified" | "unreadable";
}

export interface OpenContext {
  shareId: string;
  /** the share's current epoch and its key */
  epoch: number;
  shareKey: Uint8Array;
  /** the sharing key this device trusts for a person (its own, the owner's or a member's pinned and signed key, a
   *  former member's pin); null: none */
  authorKey: (userId: string) => Uint8Array | null;
  /** people this account blocked: their comments and hearts aren't shown */
  blocked: ReadonlySet<string>;
  /** whether the person is in the album now (inAlbumNow): a comment by anyone else shows as not verified */
  current: (userId: string) => boolean;
}

/**
 * Who is in the album now: its owner, and the members of the roster the owner signed last that the server still
 * lists (not "left"). A former member may have kept an older epoch's key (or the current one, while the new key is
 * still due), and nothing the server can't make up says when they wrote a comment: their signed time is their own
 * word, the server's created_at the server's. So with the server's help they could add comments dated before they
 * lost access; their comments show as not verified instead.
 */
export function inAlbumNow(ownerId: string, members: readonly { userId: string; state: string }[]): (userId: string) => boolean {
  const now = new Set(members.filter((m) => m.state !== "left").map((m) => m.userId));
  now.add(ownerId);
  return (userId) => now.has(userId);
}

/** Every comment checked and opened, oldest first. Comments of blocked people are left out. */
export function openComments(s: Sodium, st: CommentState, ctx: OpenContext): CommentView[] {
  const chain = new Map<number, Uint8Array>();
  for (const [e, w] of st.chain) { try { chain.set(e, unb64(s, w)); } catch { /* a link that isn't base64 ends the chain there */ } }
  const keys = commentKeys(s, ctx.shareKey, ctx.shareId, ctx.epoch, chain);
  try {
    const out: CommentView[] = [];
    for (const c of st.comments.values()) {
      if (ctx.blocked.has(c.author_id)) continue;
      const itemId = c.item_id === "" ? null : c.item_id;
      const v: CommentView = { id: c.id, itemId, authorId: c.author_id, ts: c.ts, createdAt: Number.isSafeInteger(c.created_at) ? c.created_at : c.ts, text: null, status: "unverified" };
      out.push(v);
      const p: CommentPlace = { shareId: ctx.shareId, epoch: c.epoch, itemId, commentId: c.id, authorId: c.author_id, ts: c.ts };
      if (!ctx.current(c.author_id)) continue; // a former member's: not verified (inAlbumNow)
      const pk = ctx.authorKey(c.author_id);
      let ct: Uint8Array, sig: Uint8Array;
      try { ct = unb64(s, c.ct); sig = unb64(s, c.sig); } catch { continue; }
      if (!pk || !verifyComment(s, pk, p, ct, sig)) continue;
      const k = keys.get(c.epoch);
      if (!k) { v.status = c.epoch > ctx.epoch ? "unverified" : "unreadable"; continue; }
      try { v.text = decryptComment(s, ct, k, p); v.status = "ok"; } catch { /* unverified */ }
    }
    return out.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  } finally {
    for (const k of keys.values()) s.memzero(k);
  }
}

/** The hearts on one photo, without blocked people's; mine: this account hearted it. */
export function heartsOn(st: CommentState, itemId: string, self: string, blocked: ReadonlySet<string>): { count: number; mine: boolean; who: string[] } {
  const who: string[] = [];
  for (const h of st.hearts.values()) if (h.item_id === itemId && !blocked.has(h.user_id)) who.push(h.user_id);
  return { count: who.length, mine: who.includes(self), who };
}

/** Comments by others the server took after `seen` (unix seconds, the server's clock as in created_at), on the album as a whole (itemId null), one photo, or all
 *  (undefined). */
export function unreadOf(views: readonly CommentView[], self: string, seen: number, itemId?: string | null): number {
  return views.filter((v) => v.authorId !== self && v.createdAt > seen && (itemId === undefined || v.itemId === itemId)).length;
}

/** 16 random bytes as a server id, for a new comment. */
export const newCommentId = (s: Sodium): string => Array.from(s.randombytes_buf(16), (b) => b.toString(16).padStart(2, "0")).join("");
