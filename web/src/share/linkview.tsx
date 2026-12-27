// The link page, /s#<f> (docs/SHARING.md section 4.5): a shared album or a few photos, opened by someone without an
// account. It is started by boot.ts before any of the account's code is loaded, and never touches the account: no
// session, no /api/me, no cookies (credentials "omit"), no localStorage, sessionStorage, IndexedDB or caches; the
// keys and pictures are in this page's memory only and are gone when it closes. Someone signed in in the same browser
// stays signed in, with their library untouched. linkview.test.ts checks the storage part.
import "../styles.css";
import { render } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { getSodium } from "../crypto/sodium";
import { parseLinkFragment } from "../crypto/link";
import { Icon, Logo } from "../icons";
import { Loader, Loading } from "../loader";
import { ThumbBatcher } from "../thumbbatch";
import {
  decryptThumbOf, findLink, forgetLink, LinkError, listItems, openLink, originalBytes, previewBytes, thumbRaw, thumbsRaw,
  type LinkItem, type LinkStart, type OpenedLink,
} from "./linkclient";
import { BLOB_LIMIT, clearStreams, downloadAll, downloadOne, forgetStream, prepareStream, streamingAvailable } from "./linkmedia";
import { playMime } from "../sw-range";
import { linkMotion, motionRef } from "../motion/link";
import { MotionImage } from "../motion/ui";

const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

type Phase =
  | { n: "opening" }
  | { n: "password"; start: LinkStart; wrong?: string }
  | { n: "open"; link: OpenedLink; items: LinkItem[] | null }
  | { n: "error"; text: string };

const BAD_LINK = "This link is incomplete. Copy the whole link, including the part after #, and open it again.";

/** The page's state machine, kept apart from the markup so the tests can drive it. */
export class LinkPageModel {
  link: OpenedLink | null = null;
  items: LinkItem[] = [];
  private f: Uint8Array | null;
  private password = "";
  start: LinkStart | null = null;

  constructor(hash: string, private s: Awaited<ReturnType<typeof getSodium>>) {
    this.f = parseLinkFragment(s, hash);
  }

  /** Finds the link; "password" when it has one and none was typed yet. */
  async begin(): Promise<"password" | "open"> {
    if (!this.f) throw new Error(BAD_LINK);
    this.start = await findLink(this.s, this.f);
    if (this.start.kdf && !this.password) return "password";
    await this.open();
    return "open";
  }

  async open(password?: string): Promise<OpenedLink> {
    if (!this.f || !this.start) throw new Error(BAD_LINK);
    if (password !== undefined) this.password = password;
    const link = await openLink(this.s, this.f, this.start, this.start.kdf ? this.password : undefined);
    this.close();
    this.link = link;
    return link;
  }

  async load(): Promise<LinkItem[]> {
    if (!this.link) throw new Error(BAD_LINK);
    const items = await listItems(this.link);
    for (const it of this.items) if (it.itemKey) this.s.memzero(it.itemKey);
    this.items = items;
    return items;
  }

  /** The session ended (12 hours, a server restart, a new key): open the link again by itself; a link with a password
   *  asks for it again. */
  async reopen(): Promise<"password" | "open"> {
    this.password = "";
    this.close();
    this.start = null;
    return this.begin();
  }

  close() {
    forgetLink(this.s, this.link, this.items);
    this.link = null;
    this.items = [];
  }
}

export function LinkPage() {
  const [phase, setPhase] = useState<Phase>({ n: "opening" });
  const model = useRef<LinkPageModel | null>(null);

  const fail = (e: unknown) => setPhase({ n: "error", text: msg(e) });
  const loadItems = async (m: LinkPageModel) => {
    const link = m.link!;
    setPhase({ n: "open", link, items: null });
    const items = await m.load();
    setPhase({ n: "open", link, items });
  };
  const go = async (again = false) => {
    try {
      const m = model.current ??= new LinkPageModel(location.hash, await getSodium());
      clearStreams();
      const r = again ? await m.reopen() : await m.begin();
      if (r === "password") return setPhase({ n: "password", start: m.start! });
      await loadItems(m);
    } catch (e) {
      if (e instanceof LinkError && e.problem === "ended" && !again) return go(true);
      fail(e);
    }
  };
  useEffect(() => {
    document.title = "Shared with you · Cipherfilm";
    go();
    // a new fragment typed into the same tab is another link
    const onHash = () => { model.current?.close(); model.current = null; setPhase({ n: "opening" }); go(); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const submitPassword = async (pw: string) => {
    const m = model.current!;
    try {
      await m.open(pw);
      await loadItems(m);
    } catch (e) {
      if (e instanceof LinkError && e.problem === "wrong") return setPhase({ n: "password", start: m.start!, wrong: e.message });
      if (e instanceof LinkError && e.problem === "limited") return setPhase({ n: "password", start: m.start!, wrong: e.message });
      fail(e);
    }
  };

  return (
    <>
      <a class="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <header class="bar"><Logo /><span class="brandname">Cipherfilm</span></header>
      <main id="main" tabIndex={-1} class="linkpage">
        {phase.n === "opening" && <Loading label="Opening the shared photos…" />}
        {phase.n === "password" && <PasswordCard wrong={phase.wrong} onSubmit={submitPassword} />}
        {phase.n === "error" && (
          <section class="card" aria-labelledby="card-title">
            <h1 id="card-title">Can't open these photos</h1>
            <p role="alert">{phase.text}</p>
            {phase.text !== BAD_LINK && <button class="btn secondary" onClick={() => { setPhase({ n: "opening" }); go(true); }}>Try again</button>}
          </section>
        )}
        {phase.n === "open" && (
          <Shared link={phase.link} items={phase.items} onEnded={() => { setPhase({ n: "opening" }); go(true); }} />
        )}
        <p class="small linkfoot">Shared privately with Cipherfilm. The server can't see these photos.</p>
      </main>
    </>
  );
}

function PasswordCard(p: { wrong?: string; onSubmit: (pw: string) => Promise<void> }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { ref.current?.focus(); }, [p.wrong]);
  return (
    <section class="card" aria-labelledby="card-title">
      <h1 id="card-title">Enter the password</h1>
      <p>The person who shared these photos set a password. Ask them for it if you don't have it.</p>
      <form onSubmit={async (e) => { e.preventDefault(); if (!pw || busy) return; setBusy(true); try { await p.onSubmit(pw); } finally { setBusy(false); } }}>
        <div class="field">
          <label for="link-password">Password</label>
          <input ref={ref} id="link-password" type="password" value={pw} required autocomplete="off" autocapitalize="none" spellcheck={false}
            aria-describedby={p.wrong ? "link-password-error" : undefined} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        </div>
        {p.wrong && <p class="error" id="link-password-error" role="alert">{p.wrong}</p>}
        <button type="submit" class="btn" disabled={busy} aria-busy={busy}>{busy ? <><Loader />Opening…</> : "Open"}</button>
      </form>
    </section>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A link that holds exactly one photo or video opens it in the full viewer, with nothing behind it; more keep the grid. */
export const singleView = (shown: LinkItem[]): boolean => shown.length === 1;

function Shared(p: { link: OpenedLink; items: LinkItem[] | null; onEnded: () => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const thumbs = useThumbs(p.link);
  // a motion photo's video (docs/MOTION.md) isn't listed on its own: it plays in its photo
  const linked = useMemo(() => linkMotion(p.items ?? []), [p.items]);
  const items = p.items ? linked.shown : null;
  const parts = linked.parts;
  const shown = (items ?? []).filter((i) => !i.broken);
  const broken = (items ?? []).length - shown.length;
  const onError = (e: unknown) => {
    if (e instanceof LinkError && e.problem === "ended") return p.onEnded();
    setError(msg(e));
  };
  const all = async () => {
    setBusy(true); setError("");
    // a Live Photo's MOV is downloaded with its photo (an embedded one's video is inside the photo's file)
    const movs = shown.flatMap((i) => { const v = parts.get(i.id); return v && motionRef(i.meta)?.from === "pair" ? [v] : []; });
    try { await downloadAll(p.link, [...shown, ...movs], p.link.name); } catch (e) { onError(e); } finally { setBusy(false); }
  };
  const expires = p.link.expiresAt ? new Intl.DateTimeFormat("en", { day: "numeric", month: "long", year: "numeric" }).format(p.link.expiresAt * 1000) : "";
  if (items && singleView(shown)) {
    return <Viewer single={expires ? `Link works until ${expires}` : "Shared with you"} link={p.link} items={shown} parts={parts} index={0} thumbs={thumbs} onIndex={() => {}} onClose={() => {}} onEnded={p.onEnded} />;
  }
  return (
    <>
      <div class="pagehead linkhead">
        <div>
          <h1 class="pagetitle" dir="auto">{p.link.name || "Shared photos"}</h1>
          <p class="small">{items ? plural(shown.length, "photo", "photos") : plural(p.link.count, "photo", "photos")}{expires ? ` · Link works until ${expires}` : ""}</p>
        </div>
        {shown.length > 0 && (
          <button class="btn secondary small" disabled={busy} aria-busy={busy} onClick={all}>
            {busy ? <Loader /> : <Icon name="download" size={18} />}<span>{shown.length === 1 ? "Download" : "Download all"}</span>
          </button>
        )}
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      {broken > 0 && <p class="warning small">{plural(broken, "photo couldn't be verified, so it isn't", "photos couldn't be verified, so they aren't")} shown.</p>}
      {items === null ? <Loading label="Decrypting…" /> : shown.length === 0 ? (
        <section class="panel empty"><span class="emptyicon"><Icon name="photos" size={32} /></span><h2>Nothing here yet</h2><p>No photos are shared in this link right now.</p></section>
      ) : (
        <ul class="linkgrid" aria-label="Shared photos">
          {shown.map((it, i) => (
            <li key={it.id}>
              <button class="tile" data-id={it.id} aria-label={it.meta?.name ?? "Photo"} onClick={() => setOpen(i)}>
                <Thumb item={it} thumbs={thumbs} />
                {it.kind === "video" && <span class="badge"><Icon name="video" size={16} /></span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {open !== null && shown[open] && (
        <Viewer link={p.link} items={shown} parts={parts} index={open} thumbs={thumbs} onIndex={setOpen} onClose={() => setOpen(null)} onEnded={p.onEnded} />
      )}
    </>
  );
}

/** Thumbnails, decrypted once and kept as object URLs in memory for as long as the page shows the link. */
interface Thumbs { get(it: LinkItem): Promise<string>; cached(id: string): string | undefined }

function useThumbs(link: OpenedLink): Thumbs {
  const ref = useRef<{ token: string; urls: Map<string, string>; batch: ThumbBatcher } | null>(null);
  if (!ref.current || ref.current.token !== link.token) {
    ref.current?.urls.forEach((u) => URL.revokeObjectURL(u));
    ref.current = { token: link.token, urls: new Map(), batch: new ThumbBatcher((ids) => thumbsRaw(link, ids), (id) => thumbRaw(link, id)) };
  }
  useEffect(() => () => { ref.current?.urls.forEach((u) => URL.revokeObjectURL(u)); }, []);
  const st = ref.current;
  return {
    cached: (id) => st.urls.get(id),
    async get(it) {
      const had = st.urls.get(it.id);
      if (had) return had;
      const plain = await decryptThumbOf(it, await st.batch.get(it.id, () => true));
      const url = URL.createObjectURL(new Blob([plain as BlobPart], { type: "image/jpeg" }));
      st.urls.set(it.id, url);
      return url;
    },
  };
}

function Thumb({ item, thumbs }: { item: LinkItem; thumbs: Thumbs }) {
  const [url, setUrl] = useState(() => thumbs.cached(item.id));
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (url || !item.has_thumb) return;
    let alive = true;
    const el = ref.current;
    const load = () => thumbs.get(item).then((u) => alive && setUrl(u), () => alive && setFailed(true));
    if (!el || typeof IntersectionObserver === "undefined") { load(); return () => { alive = false; }; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); load(); } }, { rootMargin: "400px" });
    io.observe(el);
    return () => { alive = false; io.disconnect(); };
  }, [item.id]);
  return (
    <span ref={ref} class="linkthumb">
      {url ? <img src={url} alt="" draggable={false} /> : <span class="ph"><Icon name={failed ? "slash" : item.kind === "video" ? "video" : "photos"} size={28} /></span>}
    </span>
  );
}

/** single: the link's only photo, shown as the page itself (no way back to a grid, no previous or next); the text is
 *  what stands under the name instead of "1 of 1". */
function Viewer(p: { link: OpenedLink; items: LinkItem[]; parts: Map<string, LinkItem>; index: number; thumbs: Thumbs; onIndex: (i: number) => void; onClose: () => void; onEnded: () => void; single?: string }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const startX = useRef<number | null>(null);
  const it = p.items[p.index];
  const [url, setUrl] = useState<string | undefined>();
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const shownId = useRef(it.id);
  shownId.current = it.id;
  useEffect(() => {
    const d = dlg.current!;
    d.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
      d.close();
      setTimeout(() => document.querySelector<HTMLElement>(`.tile[data-id="${CSS.escape(shownId.current)}"]`)?.focus());
    };
  }, []);
  useEffect(() => {
    setErr("");
    setUrl(p.thumbs.cached(it.id));
    let alive = true;
    let made = "";
    if (it.kind !== "video" || !it.orig) {
      const load = it.has_preview ? previewBytes(p.link, it).then((b) => (made = URL.createObjectURL(new Blob([b as BlobPart], { type: "image/jpeg" })))) :
        it.has_thumb ? p.thumbs.get(it) : null;
      load?.then((u) => alive && setUrl(u), (e) => {
        if (e instanceof LinkError && e.problem === "ended") return p.onEnded();
        if (alive) setErr("This photo couldn't be loaded or verified, so it isn't shown.");
      });
    }
    return () => { alive = false; if (made) setTimeout(() => URL.revokeObjectURL(made), 1000); };
  }, [it.id]);

  const go = (d: number) => { const i = p.index + d; if (i >= 0 && i < p.items.length) p.onIndex(i); };
  const download = async () => {
    if (busy) return;
    setBusy(true);
    try { await downloadOne(p.link, it); } catch (e) {
      if (e instanceof LinkError && e.problem === "ended") return p.onEnded();
      setErr(msg(e));
    } finally { setBusy(false); }
  };
  const name = it.meta?.name ?? "Photo";
  const canDownload = it.orig || it.has_preview;
  return (
    <dialog ref={dlg} class={"lightbox" + (p.single ? " single" : "")} aria-label={p.single ? name : `${name}, ${p.index + 1} of ${p.items.length}`}
      onCancel={(e) => { e.preventDefault(); p.onClose(); }}
      onKeyDown={(e) => { if (e.key === "ArrowLeft") go(-1); else if (e.key === "ArrowRight") go(1); else if ((e.key === "d" || e.key === "D") && !e.metaKey && !e.ctrlKey && canDownload) download(); }}>
      <div class="lbtop">
        {p.single ? <span class="lbmark"><Logo size={26} /></span> : <button class="lbbtn" onClick={p.onClose} aria-label="Close"><Icon name="back" /></button>}
        <div class="lbtitle"><strong class="lbname" dir="auto">{p.single && p.link.name ? p.link.name : name}</strong><span class="lbcount" aria-live="polite">{p.single ?? `${p.index + 1} of ${p.items.length}`}</span></div>
        {canDownload && (
          <button class="lbbtn" aria-label={it.orig ? "Download" : "Download preview"} title={it.orig ? "Download (D)" : "Download preview (D): the original isn't shared"} disabled={busy} onClick={download}>
            {busy ? <Loader /> : <Icon name="download" />}
          </button>
        )}
      </div>
      <div class="stage"
        onPointerDown={(e) => { if (e.pointerType !== "mouse") startX.current = e.clientX; }}
        onPointerUp={(e) => { if (startX.current === null) return; const dx = e.clientX - startX.current; startX.current = null; if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1); }}>
        {!p.single && <button class="nav prev" onClick={() => go(-1)} disabled={p.index === 0} aria-label="Previous"><Icon name="back" size={24} /></button>}
        {err ? <p class="lbmsg">{err}</p> : it.kind === "video" && it.orig ? (
          <LinkVideo key={it.id} link={p.link} item={it} poster={p.thumbs.cached(it.id)} onEnded={p.onEnded} />
        ) : url && it.kind === "image" && p.parts.get(it.id)?.orig ? (
          <LinkMotion key={it.id} link={p.link} part={p.parts.get(it.id)!} url={url} name={name} />
        ) : url ? (
          <img src={url} alt={name} draggable={false} />
        ) : it.has_preview || it.has_thumb ? (
          <Loading stage label="Decrypting…" />
        ) : (
          <p class="lbmsg">No preview for this file.{it.orig ? " Download it to open it." : ""}</p>
        )}
        {!p.single && <button class="nav next" onClick={() => go(1)} disabled={p.index === p.items.length - 1} aria-label="Next"><Icon name="next" size={24} /></button>}
      </div>
      <div class="lbbottom">
        {it.kind === "video" && !it.orig && <p class="small lbnote">Only a still of this video is shared.</p>}
        {it.kind !== "video" && !it.orig && <p class="small lbnote">The original file isn't shared; you can download this preview.</p>}
        {p.single && <p class="small lbnote">Shared privately with Cipherfilm. The server can't see this {it.kind === "video" ? "video" : "photo"}.</p>}
      </div>
    </dialog>
  );
}

/** A shared motion photo: its video plays in it (motion/ui.tsx). */
function LinkMotion(p: { link: OpenedLink; part: LinkItem; url: string; name: string }) {
  return (
    <MotionImage url={p.url} name={p.name} load={async (keep) => {
      if (await streamingAvailable()) { keep(() => forgetStream(p.part.id)); return prepareStream(p.link, p.part); }
      if (p.part.size > BLOB_LIMIT) return null;
      const u = URL.createObjectURL(new Blob((await originalBytes(p.link, p.part)) as BlobPart[], { type: playMime(p.part.meta?.mime ?? "", p.part.meta?.name ?? "") }));
      keep(() => URL.revokeObjectURL(u));
      return u;
    }} />
  );
}

function LinkVideo(p: { link: OpenedLink; item: LinkItem; poster?: string; onEnded: () => void }) {
  const [src, setSrc] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    let blobUrl = "";
    (async () => {
      try {
        if (await streamingAvailable()) {
          const u = await prepareStream(p.link, p.item);
          if (alive) setSrc(u);
        } else if (p.item.size <= BLOB_LIMIT) {
          const parts = await originalBytes(p.link, p.item);
          blobUrl = URL.createObjectURL(new Blob(parts as BlobPart[], { type: playMime(p.item.meta?.mime ?? "", p.item.meta?.name ?? "") }));
          if (alive) setSrc(blobUrl);
        } else if (alive) setErr("This video is too large to play in this browser. Download it to watch it.");
      } catch (e) {
        if (e instanceof LinkError && e.problem === "ended") return p.onEnded();
        if (alive) setErr("This video couldn't be loaded or verified.");
      }
    })();
    return () => { alive = false; forgetStream(p.item.id); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [p.item.id]);
  if (err) return <p class="lbmsg">{err}</p>;
  if (!src) return <Loading stage label="Preparing video…" />;
  return <video key={src} src={src} controls playsInline preload="metadata" poster={p.poster} aria-label={p.item.meta?.name}
    onError={() => setErr("This video can't be played here. This browser may not support its format. Download it instead.")} />;
}

/** Renders the link page into the app's element (boot.ts). */
export function start(el: HTMLElement) {
  render(<LinkPage />, el);
}
