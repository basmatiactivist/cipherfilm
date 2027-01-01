// Comments and hearts in shared albums on the web (docs/SHARING.md section 18): per shared album, what the server
// lists (GET /api/shares/{id}/comments, kept current with ?since and the live topic "comments"), each comment checked
// on display (the author's signature with the key this browser trusts for them, then the text opened with its epoch's
// comment key), and posting, deleting and hearts. The texts live only in memory and go at every lock and sign-out
// (forgetComments). What this browser keeps: per album the newest comment time it showed (for the "new" count), under
// a name from the account's fingerprint, deleted at sign-out (forgetCommentsDevice).
import { api, ApiError } from "./api";
import { b64, getSodium, type Sodium } from "./crypto/sodium";
import { cleanCommentText, commentKey, encryptComment, signComment, type CommentPlace } from "./crypto/comment";
import {
  applyCommentsPage, emptyCommentState, heartsOn, newCommentId, openComments, unreadOf, type CommentState, type CommentView, type CommentsPage,
} from "./crypto/commentview";
import { deviceName, pinnedIdentity } from "./contacts";
import { ownSigning } from "./sigkey";
import { loadShares, shareById, shareKeyOf, ShareError, type Share } from "./shares";
import { loadStanding, standingNow } from "./share/safety";
import { isItemId } from "./items";
import { mem } from "./state";

export type { CommentView } from "./crypto/commentview";

interface Entry {
  st: CommentState;
  loading: Promise<void> | null;
  /** the block list this state was loaded under: another one loads it again from the start */
  blockedKey: string;
  /** the server has no comments (an older server) */
  unsupported?: boolean;
  /** what was shown last, kept until the state, the share's epoch or the blocks change */
  shown?: { st: CommentState; epoch: number; blocked: string; views: CommentView[] };
}

const entries = new Map<string, Entry>();
/** former members' pinned keys, looked up once per load */
const pinned = new Map<string, Uint8Array | null>();
const listeners = new Set<() => void>();
const changed = () => { for (const f of listeners) f(); };
export function onComments(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }

/** Comments exist only in shared albums (not selections), for the owner and joined members of a share that checked out. */
export const commentsFor = (share: Share | undefined | null): boolean => !!share && share.kind === "album" && share.state !== "invited" && !share.problem;

const blockedIds = (): Set<string> => new Set((standingNow()?.blocked ?? []).map((b) => b.user_id));
const blockKey = (b: Set<string>) => [...b].sort().join(",");

/** Loads what changed since the last load (or everything). A reset from the server starts again from the start. */
export function loadComments(share: Share): Promise<void> {
  if (!commentsFor(share)) return Promise.resolve();
  let e = entries.get(share.id);
  if (e?.loading) return e.loading;
  if (!e) { e = { st: emptyCommentState(), loading: null, blockedKey: "" }; entries.set(share.id, e); }
  const entry = e;
  const master = mem.masterKey;
  const p = (async () => {
    if (!standingNow()) await loadStanding().catch(() => {});
    const bk = blockKey(blockedIds());
    let st = bk === entry.blockedKey ? entry.st : emptyCommentState();
    for (let pages = 0, resets = 0; pages < 1000; pages++) {
      let page: CommentsPage;
      try {
        page = await api<CommentsPage>("GET", `/api/shares/${share.id}/comments${st.cursor ? `?since=${encodeURIComponent(st.cursor)}` : ""}`);
      } catch (err) {
        // an older server without comments (or the album is gone, which the albums' next load shows): nothing offered
        if (err instanceof ApiError && (err.status === 404 || err.status === 405)) { entry.unsupported = true; changed(); return; }
        throw err;
      }
      if (mem.masterKey !== master) return;
      if (page.reset) {
        if (++resets > 2) throw new Error("The comments couldn't be loaded. Try again later.");
        st = emptyCommentState();
        continue;
      }
      const next = applyCommentsPage(st, page);
      // a page that says "more" without moving the cursor on would loop: what came is kept (as sync.ts does)
      const stuck = next.cursor === st.cursor;
      st = next;
      if (!page.more || stuck) break;
    }
    // the keys of former members who wrote here, from the pins (looked up now: the check on display is synchronous)
    for (const c of st.comments.values()) {
      if (c.author_id !== mem.me?.user.id && !pinned.has(c.author_id) && !knownKey(share, c.author_id)) pinned.set(c.author_id, (await pinnedIdentity(c.author_id).catch(() => null))?.sigPubkey ?? null);
    }
    entry.st = st;
    entry.blockedKey = bk;
    changed();
  })().finally(() => { entry.loading = null; });
  entry.loading = p;
  return p;
}

/** The key this browser trusts for a person in this album: its own; the owner's checked identity; a member whose
 *  current key is the one the owner signed (status ok). null otherwise (the pins are the fallback, authorKey). */
function knownKey(share: Share, userId: string): Uint8Array | null {
  const self = mem.me?.user.id;
  if (userId === self) return null; // own key: from the master key, never stored here
  if (userId === share.owner.userId) return share.owner.id?.sigPubkey ?? null;
  const m = share.members.find((x) => x.userId === userId);
  return m && m.status === "ok" && m.id ? m.id.sigPubkey : null;
}

function authorKey(s: Sodium, share: Share, userId: string): Uint8Array | null {
  if (userId === mem.me?.user.id) return ownSigning(s).keys.pk;
  return knownKey(share, userId) ?? pinned.get(userId) ?? null;
}

/** The album's comments, checked and opened (oldest first), and its hearts. Empty before the first load. */
export async function commentsOf(share: Share): Promise<{ views: CommentView[]; state: CommentState }> {
  const e = entries.get(share.id);
  if (!e || !commentsFor(share)) return { views: [], state: emptyCommentState() };
  const blocked = blockedIds();
  const bk = blockKey(blocked);
  if (e.shown && e.shown.st === e.st && e.shown.epoch === share.epoch && e.shown.blocked === bk) return { views: e.shown.views, state: e.st };
  const s = await getSodium();
  let key: Uint8Array;
  try { key = shareKeyOf(share); } catch { return { views: [], state: e.st }; }
  const views = openComments(s, e.st, { shareId: share.id, epoch: share.epoch, shareKey: key, authorKey: (id) => authorKey(s, share, id), blocked });
  e.shown = { st: e.st, epoch: share.epoch, blocked: bk, views };
  return { views, state: e.st };
}

/** The hearts on a photo: how many, whether this account gave one, and who (user ids), without blocked people. */
export function heartsOf(shareId: string, itemId: string): { count: number; mine: boolean; who: string[] } {
  const e = entries.get(shareId);
  if (!e || !mem.me) return { count: 0, mine: false, who: [] };
  return heartsOn(e.st, itemId, mem.me.user.id, blockedIds());
}

/** The server answered that it has no comments (an older server): nothing of them is offered. */
export const commentsUnsupported = (shareId: string): boolean => !!entries.get(shareId)?.unsupported;

function failText(err: unknown): Error {
  if (err instanceof ApiError) {
    if (err.code === "needs_rotation") return new ShareError("The album's key is being renewed. Try again in a moment.");
    if (err.code === "clock") return new ShareError("Your device's clock is off. Set the right time and try again.");
    if (err.code === "too_many") return new ShareError("This album can't take any more comments.");
    if (err.code === "signature") return new ShareError("Your sharing key on the server isn't the one your devices make. Open Account › Sharing.");
    if (err.status === 429) return new ShareError("You've written many comments in the last hour. Try again later.");
    if (err.status === 403) return new ShareError("Sharing is turned off on this server, so comments can't be added now.");
    if (err.status === 404) return new ShareError("This photo or album isn't shared with you any more.");
  }
  return err instanceof Error ? err : new Error("That didn't work.");
}

/** Writes a comment on a photo (itemId) or on the album (null): encrypted and signed here, then sent. A new key made
 *  meanwhile (epoch_changed): the album is loaded again and the comment written once more under the new key. */
export async function postComment(share: Share, itemId: string | null, text: string): Promise<void> {
  const clean = cleanCommentText(text);
  if (clean === null) throw new ShareError("A comment has 1 to 1,000 characters, without special control characters.");
  if (!commentsFor(share) || !mem.me) throw new ShareError("You can't comment in this album.");
  if (itemId !== null && !isItemId(itemId)) throw new Error("bad item id");
  const s = await getSodium();
  for (let tries = 0; ; tries++) {
    const k = shareKeyOf(share);
    const place: CommentPlace = { shareId: share.id, epoch: share.epoch, itemId, commentId: newCommentId(s), authorId: mem.me.user.id, ts: Math.floor(Date.now() / 1000) };
    const ck = commentKey(s, k, share.epoch);
    let ct: Uint8Array;
    try { ct = encryptComment(s, clean, ck, place); } finally { s.memzero(ck); }
    const sig = signComment(s, ownSigning(s).keys, place, ct);
    try {
      await api("POST", `/api/shares/${share.id}/comments`, { id: place.commentId, item_id: itemId ?? "", epoch: place.epoch, ts: place.ts, ct: b64(s, ct), sig: b64(s, sig) });
      break;
    } catch (err) {
      if (tries === 0 && err instanceof ApiError && err.code === "epoch_changed") {
        const again = (await loadShares()).find((x) => x.id === share.id);
        if (!again || !commentsFor(again)) throw new ShareError("This album isn't shared with you any more.");
        share = again;
        continue;
      }
      throw failText(err);
    }
  }
  await loadComments(share);
}

/** Deletes a comment: one's own, or any in one's own album. */
export async function deleteComment(share: Share, commentId: string): Promise<void> {
  if (!isItemId(commentId)) throw new Error("bad comment id");
  try { await api("DELETE", `/api/shares/${share.id}/comments/${commentId}`); } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) throw failText(err);
  }
  await loadComments(share);
}

/** May this account delete the comment? Its author, and the album's owner any. */
export const canDeleteComment = (share: Share, c: CommentView): boolean => c.authorId === mem.me?.user.id || share.state === "owner";

/** Gives or takes back this account's heart on a photo. */
export async function setHeart(share: Share, itemId: string, on: boolean): Promise<void> {
  if (!isItemId(itemId)) throw new Error("bad item id");
  try { await api(on ? "PUT" : "DELETE", `/api/shares/${share.id}/items/${itemId}/heart`); } catch (err) {
    if (err instanceof ApiError && err.status === 429) throw new ShareError("You've given many hearts in the last hour. Try again later.");
    throw failText(err);
  }
  await loadComments(share);
}

// ---- what's new since the last look ----

const SEEN = "cf-comments-seen:";
let seen: { name: string; m: Record<string, number> } | null = null;
function seenStore(s: Sodium): { name: string; m: Record<string, number> } {
  const name = SEEN + deviceName(s);
  if (seen?.name === name) return seen;
  let m: Record<string, number> = {};
  try {
    const v = JSON.parse(localStorage.getItem(name) ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, n] of Object.entries(v)) if (isItemId(k) && Number.isSafeInteger(n)) m[k] = n as number;
  } catch { m = {}; }
  seen = { name, m };
  return seen;
}

/** Comments by others this browser hasn't shown yet: on the album (itemId null), one photo, or all (undefined). */
export function unreadIn(s: Sodium, shareId: string, views: readonly CommentView[], itemId?: string | null): number {
  if (!mem.me) return 0;
  return unreadOf(views, mem.me.user.id, seenStore(s).m[shareId] ?? 0, itemId);
}

/** The album's comments were shown: everything up to the newest counts as seen. */
export function markSeen(s: Sodium, shareId: string, views: readonly CommentView[]): void {
  const st = seenStore(s);
  const top = views.reduce((n, v) => Math.max(n, v.createdAt), st.m[shareId] ?? 0);
  if (top <= (st.m[shareId] ?? 0)) return;
  st.m[shareId] = top;
  try { localStorage.setItem(st.name, JSON.stringify(st.m)); } catch { /* storage off: this session only */ }
  changed();
}

// ---- live updates, lock, sign-out ----

/** Another device or person changed comments or hearts (live topic "comments"), or the albums changed ("shares"):
 *  the albums loaded here load what changed. */
export async function reloadComments(): Promise<void> {
  for (const id of [...entries.keys()]) {
    const share = shareById(id);
    if (!share || !commentsFor(share)) { entries.delete(id); continue; }
    await loadComments(share).catch(() => {});
  }
}

/** Lock and sign-out: every comment, opened or not, goes. */
export function forgetComments(): void {
  entries.clear();
  pinned.clear();
  seen = null;
  changed();
}

/** Sign-out: the "seen" marks this browser kept go too. */
export function forgetCommentsDevice(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(SEEN)) localStorage.removeItem(k); }
  } catch { /* storage off */ }
  seen = null;
}
