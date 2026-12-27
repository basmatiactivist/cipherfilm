// The slideshow: full screen on black, the photos one after another (a crossfade, or a cut with reduced motion), each
// video played to its end. Started from the viewer, an album, a trip and a selection (library.tsx). The rules (which
// items, order, timing) are in memories/slideshow.ts. Pictures are the same decrypted previews and thumbnails the
// viewer shows (cache.ts, object URLs in memory only) and videos play the way the viewer plays them (videosrc.ts): no
// other requests, nothing new on the server. The choices (interval, shuffle, sound) are kept in this browser.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Item } from "./items";
import { cachedPreview, cachedThumb, dropImage, previewUrl, thumbUrl, wantImage } from "./cache";
import { pictureKey } from "./edit/edit";
import { Icon } from "./icons";
import { Loading } from "./loader";
import { useVideoSrc } from "./videosrc";
import { advanceOn, ahead, eligible, fadeMs, INTERVALS, normInterval, slideMs, slideOrder, step, type Interval } from "./memories/slideshow";

const KEY = "cf-slideshow";
const IDLE_MS = 3000;

interface Prefs { interval: Interval; shuffle: boolean; muted: boolean }
function loadPrefs(): Prefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { interval: normInterval(v.interval), shuffle: v.shuffle === true, muted: v.muted !== false };
  } catch { return { interval: normInterval(undefined), shuffle: false, muted: true }; }
}
const savePrefs = (p: Prefs) => { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode: for this show only */ } };

/** A picture: the thumbnail at once, the sharp preview when it has loaded. */
function Pic(p: { item: Item }) {
  const it = p.item;
  const [url, setUrl] = useState<string | undefined>(() => cachedPreview(it) ?? cachedThumb(it));
  useEffect(() => {
    let alive = true;
    let sharp = !!cachedPreview(it);
    setUrl(cachedPreview(it) ?? cachedThumb(it));
    if (sharp || it.broken) return;
    if (it.has_thumb && !cachedThumb(it)) {
      wantImage("thumb", it.id);
      thumbUrl(it).then((u) => { if (alive && !sharp) setUrl(u); }, () => {}).finally(() => dropImage("thumb", it.id));
    }
    if (it.has_preview) previewUrl(it).then((u) => { sharp = true; if (alive) setUrl(u); }, () => {});
    return () => { alive = false; };
  }, [pictureKey(it.id, it.meta)]);
  return url ? <img src={url} alt="" draggable={false} /> : null;
}

/** The next pictures' previews (or thumbnails), fetched ahead. */
function preload(it: Item | undefined) {
  if (!it || it.broken) return;
  if (it.has_preview) { if (!cachedPreview(it)) previewUrl(it).catch(() => {}); return; }
  if (it.has_thumb && !cachedThumb(it)) { wantImage("thumb", it.id); thumbUrl(it).catch(() => {}).finally(() => dropImage("thumb", it.id)); }
}

/** A video on its slide: plays from the start, to its end (onEnded); onFail when it can't play here. */
function Video(p: { item: Item; playing: boolean; muted: boolean; onEnded: () => void; onFail: () => void }) {
  const { src, err, status } = useVideoSrc(p.item);
  const v = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (err) p.onFail(); }, [err]);
  useEffect(() => {
    const el = v.current;
    if (!el) return;
    if (p.playing) el.play().catch(() => { /* the browser wants sound off to start on its own */ if (!el.muted) { el.muted = true; el.play().catch(p.onFail); } });
    else el.pause();
  }, [p.playing, src]);
  if (err) return <Pic item={p.item} />;
  if (!src) return <><Pic item={p.item} /><Loading stage label={status} /></>;
  return (
    <video ref={v} key={src} src={src} muted={p.muted} playsInline preload="auto" poster={cachedPreview(p.item) ?? cachedThumb(p.item)}
      aria-label={p.item.meta?.name} onEnded={p.onEnded} onError={p.onFail} />
  );
}

export function Slideshow(p: { items: Item[]; start?: string; locked?: boolean; onClose: (lastId: string | undefined) => void }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [prefs, setPrefs] = useState(loadPrefs);
  const pool = useMemo(() => eligible(p.items, { locked: p.locked }), []); // what was listed when the show started
  const [order, setOrder] = useState(() => slideOrder(pool, { start: p.start, shuffle: prefs.shuffle }));
  const [index, setIndex] = useState(order.index);
  const [under, setUnder] = useState<number | null>(null);
  const [playing, setPlaying] = useState(true);
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const [tv, setTv] = useState(false);
  const [idle, setIdle] = useState(false);
  const reduced = useMemo(() => matchMedia("(prefers-reduced-motion: reduce)").matches, []);
  const list = order.list;
  const it = list[index] as Item | undefined;
  const last = useRef(it?.id);
  last.current = it?.id;
  const set = (patch: Partial<Prefs>) => setPrefs((o) => { const n = { ...o, ...patch }; savePrefs(n); return n; });

  useEffect(() => {
    const d = dlg.current!;
    const opener = document.activeElement as HTMLElement | null;
    d.showModal();
    d.focus(); // the show itself, not its first button: Space plays and pauses, the bar can fade
    return () => { d.close(); setTimeout(() => opener?.isConnected && opener.focus()); };
  }, []);

  // the screen stays on while the show plays, where the browser allows it
  useEffect(() => {
    if (!playing || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null, alive = true;
    const take = () => { if (document.visibilityState === "visible") navigator.wakeLock.request("screen").then((l) => { if (alive) lock = l; else l.release(); }, () => {}); };
    take();
    document.addEventListener("visibilitychange", take);
    return () => { alive = false; document.removeEventListener("visibilitychange", take); lock?.release().catch(() => {}); };
  }, [playing]);

  const go = (d: number) => {
    if (list.length < 2) return;
    setUnder(index);
    setIndex((i) => step(i, d, list.length));
  };
  // a photo (or a video that can't play) moves on by the timer; a playing video when it ends
  const mode = it ? advanceOn(it, !failed.has(it.id) && !it.noOriginal) : "timer";
  useEffect(() => {
    if (!it || !playing || tv || mode !== "timer" || list.length < 2) return;
    const t = setTimeout(() => go(1), slideMs(prefs.interval));
    return () => clearTimeout(t);
  }, [index, playing, tv, mode, prefs.interval, list.length]);
  useEffect(() => { for (const i of ahead(index, list.length, prefs.interval)) preload(list[i] as Item); }, [index, list]);
  // the layer under the new one goes once the crossfade is over
  const fade = fadeMs(prefs.interval, reduced);
  useEffect(() => { if (under === null) return; const t = setTimeout(() => setUnder(null), fade + 50); return () => clearTimeout(t); }, [under, index]);

  // the controls fade while the show plays and nothing moves; a move, a key or focus on them brings them back
  const poke = useRef<() => void>(() => {});
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    poke.current = () => { setIdle(false); clearTimeout(t); if (playing && !tv) t = setTimeout(() => setIdle(true), IDLE_MS); };
    poke.current();
    return () => clearTimeout(t);
  }, [playing, tv]);

  const reshuffle = () => {
    const shuffle = !prefs.shuffle;
    set({ shuffle });
    const o = slideOrder(pool, { start: it?.id, shuffle });
    setUnder(null);
    setOrder(o);
    setIndex(o.index);
  };
  const close = () => p.onClose(last.current);
  const onKey = (e: KeyboardEvent) => {
    poke.current();
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const onControl = !!(e.target as HTMLElement | null)?.closest?.("button, a, select");
    if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
    else if (e.key === " " && !onControl) { e.preventDefault(); setPlaying((v) => !v); }
    else if (e.key === "m" || e.key === "M") set({ muted: !prefs.muted });
  };

  const layer = (i: number, current: boolean) => {
    const x = list[i] as Item | undefined;
    if (!x) return null;
    const video = current && x.kind === "video" && !x.noOriginal && !failed.has(x.id);
    return (
      <div key={`${i}:${x.id}`} class={"sslayer" + (current ? " in" : "")} aria-hidden={video ? undefined : "true"}>
        {video
          ? <Video item={x} playing={playing && !tv} muted={prefs.muted} onEnded={() => (list.length > 1 ? go(1) : setPlaying(false))} onFail={() => setFailed((s) => new Set(s).add(x.id))} />
          : <Pic item={x} />}
      </div>
    );
  };

  const name = it?.meta?.name ?? "";
  return (
    <dialog ref={dlg} tabIndex={-1} class={"slideshow" + (idle ? " idle" : "") + (reduced ? " rm" : "")} aria-label="Slideshow" style={{ "--ss-fade": `${fade}ms` }}
      onCancel={(e) => { e.preventDefault(); if (tv) setTv(false); else close(); }} onKeyDown={onKey} onPointerMove={() => poke.current()} onPointerDown={() => poke.current()} onFocusIn={() => poke.current()}>
      {!it ? (
        <div class="ssempty"><p>Nothing to show here: a slideshow shows photos and videos.</p><button class="stbtn" onClick={close}>Close</button></div>
      ) : (
        <>
          <div class="sslayers" onClick={() => setPlaying((v) => !v)}>
            {under !== null && under !== index ? layer(under, false) : null}
            {layer(index, true)}
          </div>
          <p class="sr" aria-live="polite">{playing ? "" : "Paused. "}{name ? `${name}, ` : ""}{index + 1} of {list.length}</p>
          <div class="ssbar" role="toolbar" aria-label="Slideshow controls">
            <span class="sscount" aria-hidden="true">{index + 1} / {list.length}</span>
            <button class="lbbtn" onClick={() => go(-1)} disabled={list.length < 2} aria-label="Previous" title="Previous (←)"><Icon name="back" /></button>
            <button class="lbbtn" onClick={() => setPlaying((v) => !v)} aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause (Space)" : "Play (Space)"}><Icon name={playing ? "pause" : "play"} /></button>
            <button class="lbbtn" onClick={() => go(1)} disabled={list.length < 2} aria-label="Next" title="Next (→)"><Icon name="next" /></button>
            <span class="sssep" aria-hidden="true" />
            <div class="ssint" role="group" aria-label="Seconds per photo">
              {INTERVALS.map((s) => <button key={s} class="lbbtn sstext" aria-pressed={prefs.interval === s} title={`${s} seconds per photo`} onClick={() => set({ interval: s })}>{s} s</button>)}
            </div>
            <button class="lbbtn" aria-pressed={prefs.shuffle} aria-label="Shuffle" title="Shuffle" onClick={reshuffle}><Icon name="shuffle" /></button>
            <button class="lbbtn" aria-pressed={!prefs.muted} aria-label="Video sound" title={prefs.muted ? "Video sound is off (M)" : "Video sound is on (M)"} onClick={() => set({ muted: !prefs.muted })}><Icon name={prefs.muted ? "soundOff" : "sound"} /></button>
            <button class="lbbtn" aria-expanded={tv} aria-controls="sstv" aria-label="Show on a TV" title="Show on a TV" onClick={() => setTv((v) => !v)}><Icon name="tv" /></button>
            <button class="lbbtn" onClick={close} aria-label="Close slideshow" title="Close (Esc)"><Icon name="x" /></button>
          </div>
          {tv && (
            <section id="sstv" class="sstv" aria-labelledby="sstvhead">
              <div class="infohead"><h2 id="sstvhead"><Icon name="tv" size={18} />Show on a TV</h2><button class="lbbtn" aria-label="Close" onClick={() => setTv(false)}><Icon name="x" /></button></div>
              <p>Your browser can show this tab on a TV or another screen: open the browser's menu and choose <strong>Cast…</strong> or <strong>Present</strong> (the name depends on the browser), then pick the screen and this tab.</p>
              <p>The photos are decrypted here in this browser. The browser then sends the picture of this tab over your local network to that screen, so it is no longer only on this device. Choose only screens you trust.</p>
              <p class="small">The slideshow waits while this is open.</p>
            </section>
          )}
        </>
      )}
    </dialog>
  );
}
