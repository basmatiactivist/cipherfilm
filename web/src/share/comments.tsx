// Comments and hearts in a shared album on screen (docs/SHARING.md section 18): the list with its composer, for the
// album as a whole (the album page's Comments dialog) or one photo (the viewer's details), and the heart button. The
// store is comments.ts; every comment is checked before its text is shown.
import type { ComponentChildren, VNode } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Icon } from "../icons";
import { Loading } from "../loader";
import { ErrorLine, KeepButton, useAction } from "../components";
import { getSodium } from "../crypto/sodium";
import { MAX_COMMENT_CHARS } from "../crypto/comment";
import { mem } from "../state";
import type { Item } from "../items";
import type { Share } from "../shares";
import {
  canDeleteComment, commentsFor, commentsOf, commentsUnsupported, deleteComment, heartsOf, loadComments, markSeen, onComments, postComment, setHeart, unreadIn,
  type CommentView,
} from "../comments";
import { ReportForm } from "./safetyui";

const when = (ts: number) => new Date(ts * 1000).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** The album's comments, checked and opened, kept current (loaded on first use, again on every change). */
export function useComments(share: Share): { views: CommentView[] | null; error: string; unsupported: boolean } {
  const [views, setViews] = useState<CommentView[] | null>(null);
  const [error, setError] = useState("");
  const [, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const show = () => { commentsOf(share).then((r) => { if (alive) { setViews(r.views); setTick((n) => n + 1); } }, () => {}); };
    const off = onComments(show);
    loadComments(share).then(() => { if (alive) setError(""); show(); }, (e) => { if (alive) { setError(e instanceof Error ? e.message : "The comments couldn't be loaded."); setViews([]); } });
    return () => { alive = false; off(); };
  }, [share.id, share.epoch, share]);
  return { views, error, unsupported: commentsUnsupported(share.id) };
}

/** The name shown for a comment's author. */
export function authorName(share: Share, userId: string): string {
  if (userId === mem.me?.user.id) return "You";
  if (userId === share.owner.userId) return share.owner.email;
  return share.members.find((m) => m.userId === userId && m.state !== "left")?.email ?? "A former member";
}

/** May this person be reported from here: the owner, or someone who joined the album (as the server's check). */
const reportable = (share: Share, userId: string) =>
  userId !== mem.me?.user.id && (userId === share.owner.userId || share.members.some((m) => m.userId === userId && m.state === "joined"));

function CommentRow(p: { share: Share; c: CommentView; setNote: (t: string) => void }) {
  const [mode, setMode] = useState<"delete" | "report" | null>(null);
  const { busy, error, run } = useAction();
  const c = p.c;
  const who = authorName(p.share, c.authorId);
  return (
    <li class={"comment" + (c.status === "ok" ? "" : " unchecked")}>
      <p class="commentmeta"><strong class="email">{who}</strong> <span class="small">{when(c.ts)}</span></p>
      {c.status === "ok" ? (
        <p class="commenttext" dir="auto">{c.text}</p>
      ) : (
        <p class="commenttext small" role="note"><Icon name="shield" size={16} />{c.status === "unreadable" ? "Written before the album's key changed; it can't be read here." : "This comment couldn't be verified, so its text isn't shown."}</p>
      )}
      {!mode && (canDeleteComment(p.share, c) || reportable(p.share, c.authorId)) && (
        <div class="row commentacts">
          {canDeleteComment(p.share, c) && <button class="link" onClick={() => setMode("delete")}>Delete</button>}
          {reportable(p.share, c.authorId) && <button class="link" onClick={() => setMode("report")}>Report…</button>}
        </div>
      )}
      {mode === "delete" && (
        <div class="choice" role="alertdialog" aria-label="Delete this comment?">
          <p><strong>Delete this comment?</strong> It's deleted for everyone in this album.</p>
          <ErrorLine text={error} />
          <div class="row">
            <button class="btn danger small" disabled={busy} onClick={() => run(async () => { await deleteComment(p.share, c.id); p.setNote("Comment deleted."); setMode(null); })}>Delete</button>
            <KeepButton label="Keep" onClick={() => setMode(null)} />
          </div>
        </div>
      )}
      {mode === "report" && (
        <ReportForm userId={c.authorId} email={who} shareId={p.share.id} commentId={c.id} onCancel={() => setMode(null)}
          onDone={(alsoBlocked) => { p.setNote(alsoBlocked ? `Sent to the administrators of this server. ${who} is blocked.` : "Sent to the administrators of this server."); setMode(null); }} />
      )}
    </li>
  );
}

function Composer(p: { share: Share; itemId: string | null }) {
  const [text, setText] = useState("");
  const { busy, error, run } = useAction();
  const left = MAX_COMMENT_CHARS - Array.from(text.trim()).length;
  const id = `comment-${p.itemId ?? "album"}`;
  if (p.share.frozen) return <p class="hint">Sharing is turned off on this server. Comments can't be added now.</p>;
  return (
    <form class="composer" onSubmit={(e) => { e.preventDefault(); if (!text.trim() || left < 0) return; run(async () => { await postComment(p.share, p.itemId, text); setText(""); }); }}>
      <label for={id} class="small">Write a comment</label>
      <textarea id={id} rows={2} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit(); }} />
      {left < 100 && <p class={"hint" + (left < 0 ? " error" : "")} aria-live="polite">{left >= 0 ? `${plural(left, "character")} left.` : `${plural(-left, "character")} too many.`}</p>}
      <ErrorLine text={error} />
      <div class="row"><button class="btn small" disabled={busy || !text.trim() || left < 0}>{busy ? "Sending…" : "Send"}</button></div>
    </form>
  );
}

/** The comments on one photo (itemId) or on the album (null), with the composer. Marks the album's comments seen when
 *  it shows the album's. */
export function CommentsPanel(p: { share: Share; itemId: string | null; setNote: (t: string) => void }) {
  const { views, error, unsupported } = useComments(p.share);
  useEffect(() => {
    if (p.itemId === null && views?.length) void getSodium().then((s) => markSeen(s, p.share.id, views));
  }, [views, p.itemId, p.share.id]);
  if (!commentsFor(p.share) || unsupported) return null;
  const list = (views ?? []).filter((c) => c.itemId === p.itemId);
  return (
    <section class="comments" aria-label={p.itemId ? "Comments on this photo" : "Comments on the album"}>
      {views === null ? <Loading inline label="Loading comments…" /> : list.length === 0 ? <p class="small">No comments yet.</p> : (
        <ul class="commentlist">{list.map((c) => <CommentRow key={c.id} share={p.share} c={c} setNote={p.setNote} />)}</ul>
      )}
      <ErrorLine text={error} />
      <Composer share={p.share} itemId={p.itemId} />
      <p class="small">Everyone in this album can read the comments. They're end-to-end encrypted: the server can't read them.</p>
    </section>
  );
}

/** The heart on a photo in a shared album: this account's, with how many gave one. */
export function HeartButton(p: { share: Share; item: Item }) {
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => onComments(() => setTick((n) => n + 1)), []);
  useEffect(() => { void loadComments(p.share).catch(() => {}); }, [p.share.id]);
  if (!commentsFor(p.share) || commentsUnsupported(p.share.id) || p.item.broken) return null;
  const h = heartsOf(p.share.id, p.item.id);
  return (
    <button class={"lbbtn heartbtn" + (h.mine ? " faved" : "")} aria-pressed={h.mine} disabled={busy || p.share.frozen}
      aria-label={h.count ? `Heart, ${plural(h.count, "heart")}` : "Heart"} title={err || (h.mine ? "Take back your heart" : "Give a heart")}
      onClick={async () => { setBusy(true); setErr(""); try { await setHeart(p.share, p.item.id, !h.mine); } catch (e) { setErr(e instanceof Error ? e.message : "That didn't work."); } finally { setBusy(false); } }}>
      <Icon name="heart" filled={h.mine} />{h.count > 0 && <span class="lbcountnum">{h.count}</span>}
    </button>
  );
}

/** How many comments by others on the album and its photos this browser hasn't shown yet. */
export function useUnread(share: Share): { album: number; photos: number } {
  const { views } = useComments(share);
  const [n, setN] = useState({ album: 0, photos: 0 });
  useEffect(() => {
    if (!views) return;
    void getSodium().then((s) => { const all = unreadIn(s, share.id, views); const album = unreadIn(s, share.id, views, null); setN({ album, photos: all - album }); });
  }, [views, share.id]);
  useEffect(() => onComments(() => { if (views) void getSodium().then((s) => { const all = unreadIn(s, share.id, views); const album = unreadIn(s, share.id, views, null); setN({ album, photos: all - album }); }); }), [views, share.id]);
  return n;
}

/** The number of comments on one photo (for the viewer's Comments button). */
export function useCommentCount(share: Share, itemId: string): number {
  const { views } = useComments(share);
  return (views ?? []).filter((c) => c.itemId === itemId).length;
}

/** The viewer's part for a shared album (Lightbox `social`): the heart and a Comments button in the top row, the
 *  photo's comments at the end of its details. Made once per album (useMemo), so the viewer keeps their state;
 *  the album as it is now comes through ref. */
export function socialFor(ref: { current: Share }, setNote: (t: string) => void): { Top: (q: { item: Item; openInfo: () => void }) => VNode | null; Panel: (q: { item: Item }) => VNode | null } {
  function Top(q: { item: Item; openInfo: () => void }) {
    const share = ref.current;
    const n = useCommentCount(share, q.item.id);
    if (!commentsFor(share) || commentsUnsupported(share.id) || q.item.broken) return null;
    return (
      <>
        <HeartButton share={share} item={q.item} />
        <button class="lbbtn" aria-label={n ? `Comments, ${plural(n, "comment")}` : "Comments"} title="Comments" onClick={q.openInfo}>
          <Icon name="comment" />{n > 0 && <span class="lbcountnum">{n}</span>}
        </button>
      </>
    );
  }
  function Panel(q: { item: Item }) {
    const share = ref.current;
    if (!commentsFor(share) || q.item.broken) return null;
    return <div class="infocomments"><h3><Icon name="comment" size={18} />Comments</h3><CommentsPanel share={share} itemId={q.item.id} setNote={setNote} /></div>;
  }
  return { Top, Panel };
}

/** The album page's Comments button, with how many are new, and its dialog with the album's own comments. */
export function AlbumComments(p: { share: Share; setNote: (t: string) => void; Dialog: (q: { title: string; onClose: () => void; icon?: "comment"; children: ComponentChildren }) => VNode }) {
  const [open, setOpen] = useState<{ photos: number } | null>(null);
  const unread = useUnread(p.share);
  const { unsupported } = useComments(p.share);
  if (!commentsFor(p.share) || unsupported) return null;
  const all = unread.album + unread.photos;
  return (
    <>
      <button class="btn secondary small" aria-label={all ? `Comments, ${all} new` : "Comments"} onClick={() => setOpen({ photos: unread.photos })}>
        <Icon name="comment" size={18} />Comments{all > 0 && <span class="pill">{all} new</span>}
      </button>
      {open && (
        <p.Dialog title="Comments on the album" icon="comment" onClose={() => setOpen(null)}>
          {open.photos > 0 && <p class="hint">{plural(open.photos, "new comment")} on photos in this album: open a photo and its details to read them.</p>}
          <CommentsPanel share={p.share} itemId={null} setNote={p.setNote} />
        </p.Dialog>
      )}
    </>
  );
}
