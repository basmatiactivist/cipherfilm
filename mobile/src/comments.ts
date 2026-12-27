// Comments and hearts in shared albums (docs/SHARING.md section 18) on the phone: each album's comments as the server
// lists them (GET /api/shares/{id}/comments, page after page from the cursor), checked and opened here with the shared
// code (@crypto/commentview: the author's signature with the key this phone trusts for them, the text with its epoch's
// comment key), a new comment encrypted and signed here (@crypto/comment), hearts, deleting and what is new since the
// album's comments were last opened.
//
// The text stays in memory only, dropped at every lock: never in a file. What this phone keeps of it on disk is the
// unread marker, per album the highest created_at (the server's clock) seen, in the app's private files like the
// roster seqs (shares.ts), named by the account's keys, deleted at the person's own sign-out.
import { useSyncExternalStore } from "react";
import { Directory, File, Paths } from "expo-file-system";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { cleanCommentText, commentKey, encryptComment, signComment } from "@crypto/comment";
import {
  applyCommentsPage, emptyCommentState, heartsOn, newCommentId, openComments, unreadOf, type CommentState, type CommentsPage, type CommentView,
} from "@crypto/commentview";
import type { SigningKeys } from "@crypto/sign";
import type { ContactsDoc } from "@crypto/contacts";
import { api, ApiError } from "./api";
import { onOwnSignOut, onWipe, session } from "./session";
import { currentUnlock } from "./unlock";
import { ownSigning } from "./sigkey";
import { loadContacts } from "./contacts";
import { loadSharing } from "./safety";
import { refreshShares, shareById } from "./sharesStore";
import { checkedId, storeId, type Share } from "./shares";
import { t } from "./i18n";

export type { CommentView };

// ---- loading (no state here) ----

/** The server has no comments (an older one): nothing of them is shown. */
const noComments = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405);

/** Every page from the state's cursor on, applied; a reset starts again from the beginning (at most twice). */
export async function fetchComments(shareId: string, st: CommentState, get: (path: string) => Promise<CommentsPage> = (p) => api<CommentsPage>("GET", p)): Promise<CommentState> {
  let cur = st;
  let resets = 0;
  for (let i = 0; i < 1000; i++) {
    const page = await get(`/api/shares/${checkedId(shareId)}/comments${cur.cursor ? `?since=${encodeURIComponent(cur.cursor)}` : ""}`);
    if (page?.reset) {
      if (++resets > 2) throw new Error(t("The comments couldn't be loaded. Try again later."));
      cur = emptyCommentState();
      continue;
    }
    const next = applyCommentsPage(cur, page);
    // a page that says "more" without moving on would loop: what came is kept
    if (!page.more || next.cursor === cur.cursor) return next;
    cur = next;
  }
  return cur;
}

/**
 * The sharing key this phone trusts for each author: its own; the owner's checked and pinned key; a member's where the
 * owner signed exactly their current, pinned key (status ok); else the key pinned for that person (a former member);
 * else none (the comment shows as not verified). Never a key only the server hands out.
 */
export function authorKeys(s: Sodium, sh: Share, me: { id: string; sigPk: Uint8Array }, doc: ContactsDoc | null): (userId: string) => Uint8Array | null {
  const known = new Map<string, Uint8Array>([[me.id, me.sigPk]]);
  if (!sh.problem) {
    const o = sh.owner;
    if (sh.state !== "owner" && o.identity && o.identity.userId === sh.ownerId && (o.pin === "same" || o.pin === "new")) known.set(sh.ownerId, o.identity.sigPubkey);
    for (const m of sh.members) {
      const id = m.person?.identity;
      if (m.status === "ok" && id && id.userId === m.userId && (m.person!.pin === "same" || m.person!.pin === "new")) known.set(m.userId, id.sigPubkey);
    }
  }
  return (userId) => {
    const k = known.get(userId);
    if (k) return k;
    const c = doc?.c[userId];
    if (!c) return null;
    try { return unb64(s, c.k); } catch { return null; }
  };
}

/** Who wrote it, as the list shows it: "You", their e-mail from the album, else "A former member". */
export function authorName(userId: string, myId: string, sh: Pick<Share, "ownerId" | "ownerEmail" | "members">): string {
  if (userId === myId) return t("You");
  if (userId === sh.ownerId && sh.ownerEmail) return sh.ownerEmail;
  const m = sh.members.find((x) => x.userId === userId);
  return m?.email || t("A former member");
}

/** Its author may delete a comment, and the album's owner any comment in it. */
export const canDelete = (v: Pick<CommentView, "authorId">, myId: string, sh: Pick<Share, "state">): boolean => v.authorId === myId || sh.state === "owner";
/** Others' comments can be reported. */
export const canReport = (v: Pick<CommentView, "authorId">, myId: string): boolean => v.authorId !== myId;

/** A new comment's request body: the text cleaned, encrypted under the epoch's comment key and signed for its place. */
export function buildComment(s: Sodium, sh: Pick<Share, "id" | "epoch" | "key">, itemId: string | null, text: string, authorId: string, keys: SigningKeys, ts: number, id = newCommentId(s)) {
  const clean = cleanCommentText(text);
  if (!clean) throw new Error(t("A comment has 1 to 1,000 characters, without special control characters."));
  if (!sh.key) throw new Error(t("This shared album couldn't be verified."));
  const place = { shareId: sh.id, epoch: sh.epoch, itemId, commentId: id, authorId, ts };
  const ck = commentKey(s, sh.key, sh.epoch);
  try {
    const ct = encryptComment(s, clean, ck, place);
    return { id, item_id: itemId ?? "", epoch: sh.epoch, ts, ct: b64(s, ct), sig: b64(s, signComment(s, keys, place, ct)) };
  } finally {
    s.memzero(ck);
  }
}

const codeOf = (e: unknown) => (e instanceof ApiError ? e.code || ((e.body as { code?: string } | null)?.code ?? "") : "");

/** A refused comment in plain words. */
export function commentError(e: unknown): Error {
  const code = codeOf(e);
  if (code === "needs_rotation") return new Error(t("The album's key is being renewed. Try again in a moment."));
  if (code === "epoch_changed") return new Error(t("The album's key just changed. Try again."));
  if (code === "clock") return new Error(t("Your phone's clock is off. Set the right time and try again."));
  if (code === "too_many") return new Error(t("This album can't take any more comments."));
  if (code === "signature") return new Error(t("Your sharing key on the server isn't the one your devices make. Someone may have changed it. People you share with see a warning until it is fixed."));
  if (e instanceof ApiError && e.status === 429) return new Error(t("You've written many comments in the last hour. Try again later."));
  return e instanceof Error ? e : new Error(String(e));
}

/**
 * Sends a comment on the album (itemId null) or one of its photos. The album's key changed meanwhile (409
 * epoch_changed): the shares are loaded again and it is written once more under the new key.
 */
export async function postComment(shareId: string, itemId: string | null, text: string): Promise<void> {
  const u = currentUnlock();
  const s = await getSodium();
  const { keys } = ownSigning(s, u.masterKey);
  let sh = shareById(shareId);
  for (let attempt = 0; ; attempt++) {
    if (!sh || !sh.key || sh.problem || sh.state === "invited") throw new Error(t("This shared album couldn't be verified."));
    u.check();
    const body = buildComment(s, sh, itemId === null ? null : checkedId(itemId), text, u.me.user.id, keys, Math.floor(Date.now() / 1000));
    try {
      await api("POST", `/api/shares/${checkedId(shareId)}/comments`, body);
      break;
    } catch (e) {
      if (codeOf(e) === "epoch_changed" && attempt === 0) {
        sh = (await refreshShares()).find((x) => x.id === shareId);
        continue;
      }
      throw commentError(e);
    }
  }
  await refreshComments(shareId).catch(() => {});
}

/** Deletes a comment (the server lets its author and the album's owner). One already gone counts as deleted. */
export async function deleteComment(shareId: string, commentId: string): Promise<void> {
  try {
    await api("DELETE", `/api/shares/${checkedId(shareId)}/comments/${checkedId(commentId)}`);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
  }
  const e = entries.get(shareId);
  if (e) {
    const comments = new Map(e.st.comments);
    comments.delete(commentId);
    setEntry(shareId, { st: { ...e.st, comments }, views: e.views?.filter((v) => v.id !== commentId) ?? null });
  }
  await refreshComments(shareId).catch(() => {});
}

/** Hearts a photo or takes the heart back; shown at once, then loaded again. */
export async function setHeart(shareId: string, itemId: string, on: boolean): Promise<void> {
  const me = session().me?.user.id ?? "";
  try {
    await api(on ? "PUT" : "DELETE", `/api/shares/${checkedId(shareId)}/items/${checkedId(itemId)}/heart`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) throw new Error(t("You've given many hearts in the last hour. Try again later."));
    throw commentError(e);
  }
  const e = entries.get(shareId);
  if (e && me) {
    const hearts = new Map(e.st.hearts);
    if (on) hearts.set(`${itemId}:${me}`, { item_id: itemId, user_id: me, at: Math.floor(Date.now() / 1000) }); else hearts.delete(`${itemId}:${me}`);
    setEntry(shareId, { st: { ...e.st, hearts } });
  }
  await refreshComments(shareId).catch(() => {});
}

// ---- the store: per album, while unlocked ----

export interface Entry {
  st: CommentState;
  /** checked and opened, oldest first; null until opened (or when the album didn't check out) */
  views: CommentView[] | null;
  loading: boolean;
  error?: string;
  /** the server has no comments (an older one): the buttons are hidden */
  unsupported?: boolean;
  /** the share (and contacts) the views were opened with */
  openedWith?: { share: Share; blocked: number };
}

let entries = new Map<string, Entry>();
let blocked: ReadonlySet<string> = new Set();
let blockedGen = 0;
let blockedLoaded: Promise<void> | null = null;
let gen = 0;
const subs = new Set<() => void>();
let snap = { entries, blocked, seen: {} as Record<string, number> };
const emit = () => { snap = { entries, blocked, seen: seenMarks().m }; subs.forEach((f) => f()); };
function setEntry(id: string, p: Partial<Entry>) {
  const cur = entries.get(id) ?? { st: emptyCommentState(), views: null, loading: false };
  entries = new Map(entries).set(id, { ...cur, ...p });
  emit();
}

onWipe(() => {
  gen++;
  entries = new Map();
  blocked = new Set();
  blockedLoaded = null;
  inflight.clear();
  again.clear();
  seen = null;
  emit();
});

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useCommentsStore = () => useSyncExternalStore(subscribe, () => snap);
export const commentsNow = (id: string) => entries.get(id) ?? null;
export const blockedNow = () => blocked;

/** The people this account blocked (GET /api/me/sharing), once per unlock and after every "comments" ping. A block
 *  list that changed loads every album's comments again from the start (the server leaves blocked people's rows out). */
function ensureBlocked(): Promise<void> {
  if (blockedLoaded) return blockedLoaded;
  const mine = gen;
  blockedLoaded = loadSharing().then((st) => {
    if (mine !== gen) return;
    const next = new Set(st.blocked.map((b) => b.userId));
    const same = next.size === blocked.size && [...next].every((x) => blocked.has(x));
    if (same) return;
    blocked = next;
    blockedGen++;
    for (const [id, e] of entries) entries = new Map(entries).set(id, { ...e, st: emptyCommentState() });
    emit();
  }, () => { if (mine === gen) blockedLoaded = null; /* tried again at the next load; shown as before meanwhile */ });
  return blockedLoaded;
}

const inflight = new Map<string, Promise<void>>();
const again = new Set<string>();

/** One album's comments and hearts, loaded from where this phone left off, and opened. */
export function refreshComments(id: string): Promise<void> {
  const running = inflight.get(id);
  if (running) { again.add(id); return running; }
  const mine = gen;
  if (!entries.get(id)?.loading) setEntry(id, { loading: true });
  const p = (async () => {
    try {
      await ensureBlocked();
      const before = entries.get(id)?.st ?? emptyCommentState();
      let st: CommentState;
      try {
        st = await fetchComments(id, before);
      } catch (e) {
        if (noComments(e) && mine === gen) { setEntry(id, { loading: false, unsupported: true, error: undefined }); return; }
        throw e;
      }
      if (mine !== gen) return;
      setEntry(id, { st, loading: false, error: undefined, unsupported: false });
      await openFor(id, true);
    } catch (e) {
      if (mine === gen) setEntry(id, { loading: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      inflight.delete(id);
      if (again.delete(id) && mine === gen) void refreshComments(id);
    }
  })();
  inflight.set(id, p);
  return p;
}

/** Opens the album's comments with its current share (a new key, members checked anew, the block list): again only
 *  when one of those or the comments changed. */
export async function openFor(id: string, force = false): Promise<void> {
  const e = entries.get(id);
  const sh = shareById(id);
  if (!e) return;
  if (!sh || !sh.key || sh.problem || sh.state === "invited") { if (e.views) setEntry(id, { views: null, openedWith: undefined }); return; }
  if (!force && e.openedWith?.share === sh && e.openedWith.blocked === blockedGen && e.views) return;
  const mine = gen;
  const s = await getSodium();
  const u = currentUnlock();
  const { keys } = ownSigning(s, u.masterKey);
  const doc = await loadContacts().catch(() => null);
  if (mine !== gen || !sh.key) return;
  const views = openComments(s, e.st, { shareId: id, epoch: sh.epoch, shareKey: sh.key, authorKey: authorKeys(s, sh, { id: u.me.user.id, sigPk: keys.pk }, doc), blocked });
  // newer comments arrived meanwhile: they open in their own turn
  if (mine !== gen || entries.get(id)?.st !== e.st) return;
  setEntry(id, { views, openedWith: { share: sh, blocked: blockedGen } });
}

/** A live update (the "comments" topic, also sent at a block or unblock; or "shares": a new key): every album whose
 *  comments were loaded is loaded again, and the block list with them. */
export function commentsChanged() {
  if (!entries.size) return;
  blockedLoaded = null;
  for (const id of entries.keys()) void refreshComments(id);
}

/** The hearts on a photo, without blocked people's. */
export function heartsOf(e: Entry | null, itemId: string, me: string, bl: ReadonlySet<string> = blocked) {
  return heartsOn(e?.st ?? emptyCommentState(), itemId, me, bl);
}

// ---- what is new since the album's comments were last opened ----

const SEEN_DIR = () => new Directory(Paths.document, "cf-comments");
let seen: { owner: string; m: Record<string, number> } | null = null;

function seenMarks(): { owner: string; m: Record<string, number> } {
  if (seen) return seen;
  let owner = "";
  let m: Record<string, number> = {};
  try {
    const u = currentUnlock();
    // the sodium instance is ready once the library is unlocked (it opened the master key)
    const s = sodiumNow;
    if (!s) return { owner: "", m: {} };
    owner = storeId(s, u);
    const f = new File(SEEN_DIR(), `${owner}.json`);
    if (f.exists) {
      const x = JSON.parse(f.textSync());
      for (const [k, v] of Object.entries(x ?? {})) if (/^[0-9a-f]{32}$/.test(k) && typeof v === "number" && Number.isSafeInteger(v)) m[k] = v;
    }
  } catch { return { owner: "", m: {} }; }
  seen = { owner, m };
  return seen;
}
let sodiumNow: Sodium | null = null;
void getSodium().then((s) => { sodiumNow = s; }, () => {});

/** The highest created_at seen of the album's comments (0: never opened here). */
export const seenOf = (id: string): number => seenMarks().m[id] ?? 0;

/** The album's comments were opened: everything up to the newest is seen. */
export function markSeen(id: string) {
  const views = entries.get(id)?.views;
  if (!views?.length) return;
  const top = Math.max(...views.map((v) => v.createdAt));
  const cur = seenMarks();
  if (!cur.owner || top <= (cur.m[id] ?? 0)) return;
  seen = { owner: cur.owner, m: { ...cur.m, [id]: top } };
  try {
    SEEN_DIR().create({ intermediates: true, idempotent: true });
    new File(SEEN_DIR(), `${cur.owner}.json`).write(JSON.stringify(seen.m)).catch(() => {});
  } catch { /* this run only */ }
  emit();
}

/** Comments by others since the album's comments were last opened (all of them: on the album and its photos). */
export function unreadIn(id: string, me: string, itemId?: string | null): number {
  const views = entries.get(id)?.views;
  return views ? unreadOf(views, me, seenOf(id), itemId) : 0;
}

onOwnSignOut(() => { seen = null; try { const d = SEEN_DIR(); if (d.exists) d.delete(); } catch { /* best effort */ } });
