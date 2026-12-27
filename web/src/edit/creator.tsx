// Create from a selection (docs/EDITING.md, "Collages and animations"): a collage or a short animation made in this
// browser from the selected photos and uploaded as a new item. The photos themselves stay as they are.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Icon } from "../icons";
import { Loading } from "../loader";
import { cachedPreview, cachedThumb, previewUrl, thumbUrl } from "../cache";
import { uploadFile, type Item } from "../items";
import { loadPlaces } from "../map/locations";
import { label } from "../places/places";
import {
  canvasSize, cellAt, PAPER, cellRects, CENTER, createdFields, FRAME_MS, layoutOf, layoutsFor, MAX_ZOOM, panBy, placeImage, resultName,
  shapeFor, sharedPlace, swapped, THIN_GAP, withCreated, zoomTo, type CreateKind, type LayoutId, type Shape, type View,
} from "./create";
import { drawCollage, encodeAnimation } from "./render";

const SHAPE_NAMES: { s: Shape; label: string }[] = [{ s: "square", label: "Square" }, { s: "portrait", label: "Portrait" }, { s: "landscape", label: "Landscape" }];
const msLabel = (ms: number) => (ms < 1000 ? `${(ms / 1000).toLocaleString("en", { maximumFractionDigits: 2 })} s` : `${ms / 1000} s`);
/** Held this long without moving, a photo is picked up to swap with another cell. */
const HOLD_MS = 350;

export function Creator(p: { kind: CreateKind; items: Item[]; onClose: () => void; onCreated: (id: string, locked: boolean) => void }) {
  const { kind, items } = p;
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = dlg.current!; d.showModal(); return () => d.close(); }, []);

  // the pictures on screen: the previews (decrypted in memory), and each one's width / height once loaded
  const [urls, setUrls] = useState<(string | undefined)[]>(() => items.map((it) => cachedPreview(it) ?? cachedThumb(it)));
  const [aspects, setAspects] = useState<number[]>(() => items.map((it) => (it.meta?.width && it.meta?.height ? it.meta.width / it.meta.height : 1)));
  useEffect(() => {
    let alive = true;
    items.forEach((it, i) => {
      (it.has_preview ? previewUrl(it) : thumbUrl(it)).then((u) => alive && setUrls((x) => { const n = x.slice(); n[i] = u; return n; }), () => {});
    });
    return () => { alive = false; };
  }, []);
  const loaded = (i: number) => (e: Event) => {
    const im = e.currentTarget as HTMLImageElement;
    if (im.naturalWidth && im.naturalHeight) setAspects((a) => { const n = a.slice(); n[i] = im.naturalWidth / im.naturalHeight; return n; });
  };

  // which photo is where: order[k] is the selection's index in cell (or frame) k
  const [order, setOrder] = useState<number[]>(() => items.map((_, i) => i));
  const [layoutId, setLayoutId] = useState<LayoutId>("grid");
  const [shape, setShape] = useState<Shape>(() => (kind === "animation" ? shapeFor(aspects) : "square"));
  const [gap, setGap] = useState(true);
  const [views, setViews] = useState<View[]>(() => items.map(() => CENTER));
  const [sel, setSel] = useState(0);
  const [ms, setMs] = useState<number>(FRAME_MS[0]);
  const layout = layoutOf(items.length, layoutId);
  const ordered = order.map((i) => items[i]);

  // a place every photo shares (create.ts sharedPlace): offered to keep, on unless unticked
  const place = useMemo(() => sharedPlace(items), [items]);
  const [keepPlace, setKeepPlace] = useState(true);
  const [placeName, setPlaceName] = useState("");
  useEffect(() => { if (place) loadPlaces().then((pl) => setPlaceName(label(pl.nearest(place.lat, place.lon))), () => {}); }, [place]);
  const locked = items.some((it) => it.meta?.locked === true);

  // the stage: the canvas as large as it fits
  const stage = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { const cs = getComputedStyle(el); setRoom({ w: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), h: el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) }); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const full = canvasSize(shape, 1000);
  const fit = Math.max(0, Math.min(room.w / full.w, room.h / full.h));
  const dw = Math.floor(full.w * fit), dh = Math.floor(full.h * fit);
  const rects = cellRects(layout.cells, dw, dh, gap ? Math.max(1, Math.round(THIN_GAP * Math.min(dw, dh))) : 0);

  const setView = (k: number, v: View) => setViews((vs) => { const n = vs.slice(); n[k] = v; return n; });
  const aspectAt = (k: number) => aspects[order[k]] ?? 1;
  const cellAspect = (k: number) => (rects[k] ? rects[k].w / rects[k].h : 1);
  const swap = (a: number, b: number) => {
    if (a === b || b < 0) return;
    setOrder((o) => swapped(o, a, b));
    setViews((vs) => { const n = vs.slice(); n[a] = CENTER; n[b] = CENTER; return n; });
    setSel(b);
  };
  const chooseLayout = (id: LayoutId) => { setLayoutId(id); setViews(items.map(() => CENTER)); };
  const chooseShape = (s: Shape) => { setShape(s); setViews(items.map(() => CENTER)); };

  // pointers on the collage: drag pans the photo in its cell, holding first picks it up to swap, two fingers or the
  // wheel zoom
  const box = useRef<HTMLDivElement>(null);
  const touch = useRef<{ k: number; id: number; x: number; y: number; start: View; held: boolean; moved: boolean; timer: number; over: number } | null>(null);
  const pinch = useRef<{ k: number; d: number; z: number; pts: Map<number, { x: number; y: number }> } | null>(null);
  const [lifted, setLifted] = useState<{ from: number; over: number } | null>(null);
  const canvasPoint = (e: PointerEvent) => {
    const b = box.current!.getBoundingClientRect();
    return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
  };
  const down = (k: number) => (e: PointerEvent) => {
    e.preventDefault();
    setSel(k);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const pts = pinch.current?.k === k ? pinch.current.pts : new Map<number, { x: number; y: number }>();
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      // a second finger: a pinch, not a drag or a hold
      if (touch.current) clearTimeout(touch.current.timer);
      touch.current = null;
      const [a, b] = [...pts.values()];
      pinch.current = { k, d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: views[k].z, pts };
      return;
    }
    pinch.current = { k, d: 1, z: views[k].z, pts };
    const t = { k, id: e.pointerId, x: e.clientX, y: e.clientY, start: views[k], held: false, moved: false, over: k, timer: 0 };
    t.timer = window.setTimeout(() => { if (touch.current === t && !t.moved) { t.held = true; setLifted({ from: k, over: k }); } }, HOLD_MS);
    touch.current = t;
  };
  const move = (e: PointerEvent) => {
    const pc = pinch.current;
    if (pc?.pts.has(e.pointerId)) {
      pc.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pc.pts.size === 2) {
        const [a, b] = [...pc.pts.values()];
        setView(pc.k, zoomTo(views[pc.k], pc.z * (Math.hypot(a.x - b.x, a.y - b.y) / pc.d), aspectAt(pc.k), cellAspect(pc.k)));
        return;
      }
    }
    const t = touch.current;
    if (!t || t.id !== e.pointerId) return;
    const dx = e.clientX - t.x, dy = e.clientY - t.y;
    if (!t.moved && Math.hypot(dx, dy) > 6) t.moved = true;
    if (t.held) {
      const pt = canvasPoint(e);
      t.over = cellAt(layout.cells, pt.x, pt.y);
      setLifted({ from: t.k, over: t.over });
    } else if (t.moved) {
      const r = rects[t.k];
      setView(t.k, panBy(t.start, dx / r.w, dy / r.h, aspectAt(t.k), cellAspect(t.k)));
    }
  };
  const up = (e: PointerEvent) => {
    pinch.current?.pts.delete(e.pointerId);
    if (pinch.current && pinch.current.pts.size === 0) pinch.current = null;
    const t = touch.current;
    if (!t || t.id !== e.pointerId) return;
    clearTimeout(t.timer);
    if (t.held) swap(t.k, t.over);
    touch.current = null;
    setLifted(null);
  };
  const wheel = (k: number) => (e: WheelEvent) => {
    e.preventDefault();
    setSel(k);
    setView(k, zoomTo(views[k], views[k].z * Math.exp(-e.deltaY / 400), aspectAt(k), cellAspect(k)));
  };
  const keys = (k: number) => (e: KeyboardEvent) => {
    const step = 0.05;
    const dx = e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0, dy = e.key === "ArrowUp" ? step : e.key === "ArrowDown" ? -step : 0;
    if (dx || dy) { e.preventDefault(); setView(k, panBy(views[k], dx, dy, aspectAt(k), cellAspect(k))); return; }
    if (e.key === "+" || e.key === "=") { e.preventDefault(); setView(k, zoomTo(views[k], views[k].z * 1.15, aspectAt(k), cellAspect(k))); }
    if (e.key === "-") { e.preventDefault(); setView(k, zoomTo(views[k], views[k].z / 1.15, aspectAt(k), cellAspect(k))); }
  };

  // the animation's preview plays on its own
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (kind !== "animation") return;
    const t = setInterval(() => setFrame((f) => (f + 1) % items.length), ms);
    return () => clearInterval(t);
  }, [ms, kind]);
  const moveFrame = (k: number, by: -1 | 1) => { const j = k + by; if (j < 0 || j >= order.length) return; setOrder((o) => swapped(o, k, j)); setSel(j); };

  // making it
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const stop = useRef({ cancelled: false });
  useEffect(() => () => { stop.current.cancelled = true; }, []);
  const create = async () => {
    setErr("");
    stop.current = { cancelled: false };
    const now = Date.now();
    const fields = createdFields(kind, ordered, keepPlace);
    try {
      let file: File;
      if (kind === "collage") {
        setBusy("Drawing the collage…");
        const out = canvasSize(shape);
        const px = cellRects(layout.cells, out.w, out.h, gap ? Math.round(THIN_GAP * Math.min(out.w, out.h)) : 0);
        const jpeg = await drawCollage({ items: ordered, rects: px, views, w: out.w, h: out.h, gap, onStep: (d, t) => setBusy(`Drawing the collage… ${d} of ${t}`) });
        file = new File([jpeg as BlobPart], resultName("collage", now, "jpg"), { type: "image/jpeg", lastModified: now });
      } else {
        setBusy("Preparing the photos…");
        const v = await encodeAnimation(ordered, shape, ms, (what, d, t) => setBusy(what === "prepare" ? `Preparing the photos… ${d} of ${t}` : what === "encode" ? `Making the video… ${d} of ${t}` : `Recording the video… ${d} of ${t}`));
        file = new File([v.bytes as BlobPart], resultName("animation", now, v.ext), { type: v.mime, lastModified: now });
      }
      if (stop.current.cancelled) return;
      setBusy("Encrypting and uploading…");
      const id = await uploadFile(file, (d, t) => setBusy(`Encrypting and uploading… ${Math.round((d / (t || 1)) * 100)}%`), stop.current, { resume: false, meta: (m) => withCreated(m, fields) });
      p.onCreated(id, !!fields.locked);
      p.onClose();
    } catch (e) {
      if (!stop.current.cancelled) setErr(e instanceof Error ? e.message : "Couldn't make it.");
      setBusy(null);
    }
  };

  const what = kind === "collage" ? "collage" : "animation";
  const s = sel < order.length ? sel : 0;
  return (
    <dialog ref={dlg} class="lightbox editor creator" aria-label={kind === "collage" ? "Make a collage" : "Make an animation"} onCancel={(e) => { e.preventDefault(); if (!busy) p.onClose(); }}>
      <div class="lbtop">
        <button class="lbbtn" onClick={p.onClose} disabled={!!busy} aria-label="Cancel"><Icon name="x" /></button>
        <div class="lbtitle"><strong class="lbname">{kind === "collage" ? "Collage" : "Animation"}</strong><span class="lbcount">{items.length} photos</span></div>
      </div>
      <div class="stage edstage" ref={stage}>
        {kind === "collage" ? (
          <div class="crcanvas" ref={box} style={{ width: `${dw}px`, height: `${dh}px`, background: PAPER }}
            onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
            {rects.map((r, k) => {
              const i = order[k], v = views[k];
              const im = placeImage(r.w, r.h, aspects[i] ?? 1, v);
              return (
                <div key={k} class={"crcell" + (k === s ? " sel" : "") + (lifted?.from === k ? " lifted" : "") + (lifted && lifted.over === k && lifted.from !== k ? " target" : "")}
                  style={{ left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` }}
                  role="group" tabIndex={0} aria-label={`Photo ${k + 1} of ${rects.length}. Drag to move it in its place, hold and drag onto another place to swap. Arrow keys move it, plus and minus zoom.`}
                  onPointerDown={down(k)} onWheel={wheel(k)} onKeyDown={keys(k)} onFocus={() => setSel(k)}>
                  {urls[i] ? <img src={urls[i]} alt="" draggable={false} onLoad={loaded(i)} style={{ left: `${im.x}px`, top: `${im.y}px`, width: `${im.w}px`, height: `${im.h}px` }} /> : null}
                </div>
              );
            })}
          </div>
        ) : (
          <div class="crcanvas" style={{ width: `${dw}px`, height: `${dh}px` }} aria-label="Preview" role="img">
            {urls[order[frame % order.length]] ? <img class="crframe" src={urls[order[frame % order.length]]} alt="" draggable={false} /> : <Loading stage label="Decrypting…" />}
          </div>
        )}
      </div>
      <div class="lbbottom">
        <div class="crstrip" role="group" aria-label={kind === "collage" ? "Photos" : "Frames in order"}>
          {order.map((i, k) => (
            <button key={k} class={"crthumb" + (k === s ? " sel" : "")} aria-pressed={k === s} aria-label={`${kind === "collage" ? "Photo" : "Frame"} ${k + 1}`} onClick={() => setSel(k)}>
              {urls[i] ? <img src={urls[i]} alt="" draggable={false} onLoad={loaded(i)} /> : null}
            </button>
          ))}
        </div>
      </div>
      <aside class="infopanel edpanel" aria-label="Options">
        <div class="infohead"><h2><Icon name={kind === "collage" ? "collage" : "video"} size={18} />{kind === "collage" ? "Collage" : "Animation"}</h2></div>
        {kind === "collage" && (
          <div class="field">
            <span class="fieldlabel">Layout</span>
            <div class="edratios" role="group" aria-label="Layout">
              {layoutsFor(items.length).map((l) => <button key={l.id} class="btn secondary small" aria-pressed={layout.id === l.id} disabled={!!busy} onClick={() => chooseLayout(l.id)}>{l.label}</button>)}
            </div>
          </div>
        )}
        <div class="field">
          <span class="fieldlabel">Shape</span>
          <div class="edratios" role="group" aria-label="Shape">
            {SHAPE_NAMES.map((x) => <button key={x.s} class="btn secondary small" aria-pressed={shape === x.s} disabled={!!busy} onClick={() => chooseShape(x.s)}>{x.label}</button>)}
          </div>
        </div>
        {kind === "collage" ? (
          <>
            <div class="field">
              <span class="fieldlabel">Gaps</span>
              <div class="edratios" role="group" aria-label="Gaps">
                <button class="btn secondary small" aria-pressed={gap} disabled={!!busy} onClick={() => setGap(true)}>Thin</button>
                <button class="btn secondary small" aria-pressed={!gap} disabled={!!busy} onClick={() => setGap(false)}>None</button>
              </div>
            </div>
            <div class="field">
              <label for="cr-zoom">Zoom of photo {s + 1}</label>
              <input id="cr-zoom" type="range" min={1} max={MAX_ZOOM} step={0.05} value={views[s]?.z ?? 1} disabled={!!busy}
                onInput={(e) => setView(s, zoomTo(views[s], Number((e.target as HTMLInputElement).value), aspectAt(s), cellAspect(s)))} />
              <div class="row">
                <button class="btn secondary small" disabled={!!busy || order.length < 2} onClick={() => swap(s, (s + 1) % order.length)}>Swap with next</button>
                <button class="btn secondary small" disabled={!!busy} onClick={() => setView(s, CENTER)}>Reset</button>
              </div>
              <p class="small">Drag a photo to move it in its place, hold it and drag it onto another place to swap them. Scroll or pinch to zoom.</p>
            </div>
          </>
        ) : (
          <>
            <div class="field">
              <span class="fieldlabel">Each photo shows for</span>
              <div class="edratios" role="group" aria-label="Each photo shows for">
                {[...FRAME_MS].sort((a, b) => a - b).map((x) => <button key={x} class="btn secondary small" aria-pressed={ms === x} disabled={!!busy} onClick={() => setMs(x)}>{msLabel(x)}</button>)}
              </div>
            </div>
            <div class="field">
              <span class="fieldlabel">Frame {s + 1}</span>
              <div class="row">
                <button class="btn secondary small" disabled={!!busy || s === 0} onClick={() => moveFrame(s, -1)}>Earlier</button>
                <button class="btn secondary small" disabled={!!busy || s === order.length - 1} onClick={() => moveFrame(s, 1)}>Later</button>
                <button class="btn secondary small" disabled={!!busy} onClick={() => setOrder((o) => o.slice().reverse())}>Reverse order</button>
              </div>
            </div>
          </>
        )}
        {place && (
          <label class="check">
            <input type="checkbox" checked={keepPlace} disabled={!!busy} onChange={(e) => setKeepPlace((e.target as HTMLInputElement).checked)} />
            <span>Keep the place{placeName ? ` (${placeName})` : ""}</span>
          </label>
        )}
        {err && <p class="error" role="alert">{err}</p>}
        {busy && <p class="small" role="status">{busy}</p>}
        <div class="row edactions">
          <button class="btn" onClick={create} disabled={!!busy || !rects.length} aria-busy={!!busy}>{busy ? "Making…" : `Make ${what}`}</button>
          <button class="btn secondary" onClick={p.onClose} disabled={!!busy}>Cancel</button>
        </div>
        <p class="small">Made on this device and added {locked ? "to the locked folder" : "to your library"} as a new {kind === "collage" ? "photo" : "video"}, encrypted like the rest. The photos stay as they are. It gets the date of the newest photo{place ? "" : " and no place"}.</p>
      </aside>
    </dialog>
  );
}
