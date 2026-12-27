// Make a collage or an animation from the selected photos (docs/EDITING.md, "Collages and animations"): a full screen
// over the grid (not a screen of its own, so the locked folder stays open behind it), the rules in @edit/create, the
// making and the upload in create.ts. The photos themselves stay as they are.
import { useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Modal, PanResponder, Pressable, ScrollView, StyleSheet, Switch, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { Image } from "expo-image";
import { Button, IconButton, Portal, ProgressBar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  canvasSize, cellAt, cellRects, CENTER, FRAME_MS, layoutOf, layoutsFor, MAX_ZOOM, panBy, PAPER, placeImage, shapeFor, sharedPlace, swapped, THIN_GAP, zoomTo,
  type CreateKind, type LayoutId, type Shape, type View as CellView,
} from "@edit/create";
import { previewUri, thumbBytes, type Item } from "./library";
import N from "../modules/cf-native/src/CfNativeModule";
import { createItem } from "./create";
import { loadPlaces, localLabel } from "./places";
import { Problem, useAppTheme, Dialog } from "./ui";
import { stage } from "./tokens";
import { t, tn } from "./i18n";

const SHAPES: { s: Shape; label: string }[] = [{ s: "square", label: "Square" }, { s: "portrait", label: "Portrait" }, { s: "landscape", label: "Landscape" }];
const LAYOUT_LABEL: Record<LayoutId, string> = { grid: "Grid", stack: "Stacked", bigtop: "Big on top", bigleft: "Big on the left" };
const HOLD_MS = 350;
/** The picture to show: the preview, or the thumbnail of a photo without one (as data: URIs, in memory only). */
async function pictureUri(it: Item): Promise<string> {
  if (it.has_preview) return previewUri(it);
  const b = await thumbBytes(it);
  try { return "data:image/jpeg;base64," + N.base64(b); } finally { b.fill(0); }
}
const secs = (ms: number) => t("{n} s", { n: (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 }) });

export function CreateSheet({ kind, items, onClose, onCreated }: { kind: CreateKind; items: Item[]; onClose: () => void; onCreated: (locked: boolean) => void }) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();

  // the previews on screen (decrypted into memory) and each one's width / height once shown
  const [uris, setUris] = useState<(string | undefined)[]>(() => items.map(() => undefined));
  const [aspects, setAspects] = useState<(number | undefined)[]>(() => items.map(() => undefined));
  useEffect(() => {
    let alive = true;
    items.forEach((it, i) => pictureUri(it).then((u) => alive && setUris((x) => { const n = x.slice(); n[i] = u; return n; }), () => {}));
    return () => { alive = false; };
  }, []);
  const loaded = (i: number) => (e: { source: { width: number; height: number } }) => {
    if (e.source.width && e.source.height) setAspects((a) => { if (a[i]) return a; const n = a.slice(); n[i] = e.source.width / e.source.height; return n; });
  };
  const ready = aspects.every((a) => !!a);

  const [order, setOrder] = useState(() => items.map((_, i) => i));
  const [layoutId, setLayoutId] = useState<LayoutId>("grid");
  const [shape, setShape] = useState<Shape>("square");
  const [shapeTouched, setShapeTouched] = useState(false);
  // an animation takes the shape most of its photos have, until the person picks one
  useEffect(() => { if (kind === "animation" && ready && !shapeTouched) setShape(shapeFor(aspects as number[])); }, [ready]);
  const [gap, setGap] = useState(true);
  const [views, setViews] = useState<CellView[]>(() => items.map(() => CENTER));
  const [sel, setSel] = useState(0);
  const [ms, setMs] = useState<number>(FRAME_MS[0]);
  const layout = layoutOf(items.length, layoutId);

  const place = useMemo(() => sharedPlace(items), [items]);
  const [keepPlace, setKeepPlace] = useState(true);
  const [placeName, setPlaceName] = useState("");
  useEffect(() => {
    if (!place) return;
    loadPlaces().then((p) => { const hit = p.nearest(place.lat, place.lon); if (hit) setPlaceName(localLabel(p, hit)); }).catch(() => {});
  }, [place]);
  const locked = items.some((it) => it.meta?.locked === true);

  // the canvas as large as the screen's width allows, at most half its height
  const full = canvasSize(shape, 1000);
  const room = { w: width - inset.left - inset.right - 32, h: Math.max(200, height * 0.5) };
  const fit = Math.min(room.w / full.w, room.h / full.h);
  const dw = Math.floor(full.w * fit), dh = Math.floor(full.h * fit);
  const rects = cellRects(layout.cells, dw, dh, gap ? Math.max(1, Math.round(THIN_GAP * Math.min(dw, dh))) : 0);

  // touches on the collage: a drag pans the photo in its cell, holding first picks it up to swap, two fingers zoom
  // where the finger went down, in the canvas (its cells take no touches, so the canvas itself is the target)
  const down = useRef({ x: 0, y: 0 });
  const live = useRef({ views, order, rects, aspects, layout });
  live.current = { views, order, rects, aspects, layout };
  const g = useRef<{ k: number; start: CellView; held: boolean; moved: boolean; timer?: ReturnType<typeof setTimeout>; over: number; pinch?: { d: number; z: number } } | null>(null);
  const [lifted, setLifted] = useState<{ from: number; over: number } | null>(null);
  // the page doesn't scroll while a finger is on the collage
  const [touching, setTouching] = useState(false);
  const setView = (k: number, v: CellView) => setViews((vs) => { const n = vs.slice(); n[k] = v; return n; });
  const aspectOf = (k: number) => live.current.aspects[live.current.order[k]] ?? 1;
  const cellAspect = (k: number) => { const r = live.current.rects[k]; return r ? r.w / r.h : 1; };
  const swap = (a: number, b: number) => {
    if (a === b || b < 0) return;
    setOrder((o) => swapped(o, a, b));
    setViews((vs) => { const n = vs.slice(); n[a] = CENTER; n[b] = CENTER; return n; });
    setSel(b);
  };
  const at = (dx = 0, dy = 0) => cellAt(live.current.layout.cells, (down.current.x + dx) / dw, (down.current.y + dy) / dh);
  const spread2 = (e: GestureResponderEvent) => { const [a, b] = e.nativeEvent.touches; return a && b ? Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) : 0; };
  const touch = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (e) => {
      down.current = { x: e.nativeEvent.locationX, y: e.nativeEvent.locationY };
      const k = at();
      if (k < 0) { g.current = null; return; }
      setSel(k);
      setTouching(true);
      const cur = { k, start: live.current.views[k], held: false, moved: false, over: k } as NonNullable<typeof g.current>;
      cur.timer = setTimeout(() => { if (g.current === cur && !cur.moved && !cur.pinch) { cur.held = true; setLifted({ from: k, over: k }); } }, HOLD_MS);
      g.current = cur;
    },
    onPanResponderMove: (e, s) => {
      const cur = g.current;
      if (!cur) return;
      if (e.nativeEvent.touches.length >= 2 && !cur.held) {
        cur.moved = true;
        const d = spread2(e);
        if (!cur.pinch) cur.pinch = { d: d || 1, z: live.current.views[cur.k].z };
        else setView(cur.k, zoomTo(live.current.views[cur.k], cur.pinch.z * (d / cur.pinch.d), aspectOf(cur.k), cellAspect(cur.k)));
        return;
      }
      if (cur.pinch) return; // a pinch doesn't turn into a drag when one finger lifts
      if (!cur.moved && Math.hypot(s.dx, s.dy) > 8) cur.moved = true;
      if (cur.held) {
        cur.over = at(s.dx, s.dy);
        setLifted({ from: cur.k, over: cur.over });
      } else if (cur.moved) {
        const r = live.current.rects[cur.k];
        setView(cur.k, panBy(cur.start, s.dx / r.w, s.dy / r.h, aspectOf(cur.k), cellAspect(cur.k)));
      }
    },
    onPanResponderRelease: () => end(),
    onPanResponderTerminate: () => end(),
  }), [dw, dh]);
  const end = () => {
    const cur = g.current;
    if (cur?.timer) clearTimeout(cur.timer);
    if (cur?.held) swap(cur.k, cur.over);
    g.current = null;
    setLifted(null);
    setTouching(false);
  };
  const chooseLayout = (id: LayoutId) => { setLayoutId(id); setViews(items.map(() => CENTER)); };
  const chooseShape = (s: Shape) => { setShape(s); setShapeTouched(true); setViews(items.map(() => CENTER)); };

  // the animation's preview plays by itself
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (kind !== "animation") return;
    const tm = setInterval(() => setFrame((f) => (f + 1) % items.length), ms);
    return () => clearInterval(tm);
  }, [ms, kind]);
  const moveFrame = (k: number, by: -1 | 1) => { const j = k + by; if (j < 0 || j >= order.length) return; setOrder((o) => swapped(o, k, j)); setSel(j); };

  // making it
  const [busy, setBusy] = useState<{ label: string; progress: number } | null>(null);
  const [err, setErr] = useState("");
  const signal = useRef({ cancelled: false });
  useEffect(() => () => { signal.current.cancelled = true; }, []);
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => { if (!busy) onClose(); return true; });
    return () => sub.remove();
  }, [busy]);
  const make = async () => {
    setErr("");
    signal.current = { cancelled: false };
    setBusy({ label: t("Decrypting the photos"), progress: 0 });
    try {
      const r = await createItem({
        kind, items: order.map((i) => items[i]), aspects: order.map((i) => aspects[i] ?? 1), shape, keepPlace: keepPlace && !!place,
        layout, views, gap, ms,
      }, (label, progress) => setBusy({ label, progress }), signal.current);
      onCreated(r.locked);
      onClose();
    } catch (e) {
      if (!signal.current.cancelled) setErr(e instanceof Error ? e.message : t("That didn't work."));
    } finally {
      setBusy(null);
    }
  };

  const s = sel < order.length ? sel : 0;
  const chip = (on: boolean, label: string, onPress: () => void, key: string) => (
    <Button key={key} compact mode={on ? "contained-tonal" : "outlined"} onPress={onPress} disabled={!!busy} accessibilityState={{ selected: on }}>{label}</Button>
  );
  return (
    <Modal visible animationType="slide" onRequestClose={() => { if (!busy) onClose(); }} statusBarTranslucent navigationBarTranslucent>
      <View style={[st.fill, { backgroundColor: th.colors.background }]}>
        <View style={[st.bar, { paddingTop: inset.top + 4, paddingLeft: inset.left + 4, paddingRight: inset.right + 8 }]}>
          <IconButton icon="x" iconColor={stage.onStage} accessibilityLabel={t("Cancel")} onPress={onClose} disabled={!!busy} />
          <Text variant="titleMedium" style={st.title} numberOfLines={1}>{kind === "collage" ? t("Collage") : t("Animation")}</Text>
          <Button mode="contained" onPress={make} disabled={!!busy || !ready}>{t("Make")}</Button>
        </View>
        <ScrollView scrollEnabled={!lifted && !touching} contentContainerStyle={{ paddingBottom: inset.bottom + 32 }}>
          <View style={[st.stage, { minHeight: dh + 32 }]}>
            {kind === "collage" ? (
              <View {...touch.panHandlers} style={{ width: dw, height: dh, backgroundColor: PAPER }}
                accessible accessibilityLabel={t("Collage. Drag a photo to move it in its place, hold it and drag it onto another place to swap them, pinch to zoom.")}>
                {rects.map((r, k) => {
                  const i = order[k];
                  const im = placeImage(r.w, r.h, aspects[i] ?? 1, views[k]);
                  const on = k === s, target = lifted && lifted.over === k && lifted.from !== k;
                  return (
                    <View key={k} pointerEvents="none" style={{ position: "absolute", left: r.x, top: r.y, width: r.w, height: r.h, overflow: "hidden", opacity: lifted?.from === k ? 0.6 : 1 }}>
                      {uris[i] ? <Image source={{ uri: uris[i] }} cachePolicy="none" contentFit="fill" onLoad={loaded(i)} style={{ position: "absolute", left: im.x, top: im.y, width: im.w, height: im.h }} /> : null}
                      {on || target ? <View style={[StyleSheet.absoluteFill, { borderWidth: target ? 3 : 2, borderColor: target ? th.colors.primary : stage.onStage, borderStyle: target ? "dashed" : "solid" }]} /> : null}
                    </View>
                  );
                })}
              </View>
            ) : (
              <View style={{ width: dw, height: dh, overflow: "hidden" }} accessible accessibilityLabel={t("Preview")}>
                {uris[order[frame % order.length]] ? <Image source={{ uri: uris[order[frame % order.length]] }} cachePolicy="none" contentFit="cover" style={StyleSheet.absoluteFill} /> : null}
                {/* every preview once, out of sight, for its size */}
                {uris.map((u, i) => (u && !aspects[i] ? <Image key={i} source={{ uri: u }} cachePolicy="none" onLoad={loaded(i)} style={st.hidden} /> : null))}
              </View>
            )}
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={st.strip}>
            {order.map((i, k) => (
              <Thumb key={k} uri={uris[i]} on={k === s} label={kind === "collage" ? t("Photo {n}", { n: k + 1 }) : t("Frame {n}", { n: k + 1 })} onPress={() => setSel(k)} onLoad={loaded(i)} />
            ))}
          </ScrollView>
          <View style={st.form}>
            {kind === "collage" ? (
              <>
                <Text variant="titleSmall" style={st.head}>{t("Layout")}</Text>
                <View style={st.chips}>{layoutsFor(items.length).map((l) => chip(layout.id === l.id, t(LAYOUT_LABEL[l.id]), () => chooseLayout(l.id), l.id))}</View>
              </>
            ) : null}
            <Text variant="titleSmall" style={st.head}>{t("Shape")}</Text>
            <View style={st.chips}>{SHAPES.map((x) => chip(shape === x.s, t(x.label), () => chooseShape(x.s), x.s))}</View>
            {kind === "collage" ? (
              <>
                <Text variant="titleSmall" style={st.head}>{t("Gaps")}</Text>
                <View style={st.chips}>{chip(gap, t("Thin"), () => setGap(true), "thin")}{chip(!gap, t("None"), () => setGap(false), "none")}</View>
                <Text variant="titleSmall" style={st.head}>{t("Photo {n}", { n: s + 1 })}</Text>
                <View style={st.chips}>
                  <Button compact mode="outlined" icon="minus" disabled={!!busy || views[s].z <= 1} onPress={() => setView(s, zoomTo(views[s], views[s].z / 1.25, aspectOf(s), cellAspect(s)))}>{t("Zoom out")}</Button>
                  <Button compact mode="outlined" icon="plus" disabled={!!busy || views[s].z >= MAX_ZOOM} onPress={() => setView(s, zoomTo(views[s], views[s].z * 1.25, aspectOf(s), cellAspect(s)))}>{t("Zoom in")}</Button>
                  <Button compact mode="outlined" disabled={!!busy} onPress={() => swap(s, (s + 1) % order.length)}>{t("Swap with next")}</Button>
                </View>
                <Text variant="bodySmall" style={[st.hint, { color: th.colors.onSurfaceVariant }]}>{t("Drag a photo to move it in its place. Hold it and drag it onto another place to swap them. Pinch to zoom.")}</Text>
              </>
            ) : (
              <>
                <Text variant="titleSmall" style={st.head}>{t("Each photo shows for")}</Text>
                <View style={st.chips}>{[...FRAME_MS].sort((a, b) => a - b).map((x) => chip(ms === x, secs(x), () => setMs(x), String(x)))}</View>
                <Text variant="titleSmall" style={st.head}>{t("Frame {n}", { n: s + 1 })}</Text>
                <View style={st.chips}>
                  <Button compact mode="outlined" disabled={!!busy || s === 0} onPress={() => moveFrame(s, -1)}>{t("Earlier")}</Button>
                  <Button compact mode="outlined" disabled={!!busy || s === order.length - 1} onPress={() => moveFrame(s, 1)}>{t("Later")}</Button>
                  <Button compact mode="outlined" disabled={!!busy} onPress={() => setOrder((o) => o.slice().reverse())}>{t("Reverse order")}</Button>
                </View>
              </>
            )}
            {place ? (
              <View style={st.switchRow}>
                <Text variant="bodyLarge" style={{ flex: 1 }}>{placeName ? t("Keep the place ({place})", { place: placeName }) : t("Keep the place")}</Text>
                <Switch value={keepPlace} onValueChange={setKeepPlace} disabled={!!busy} accessibilityLabel={t("Keep the place")} />
              </View>
            ) : null}
            <Problem>{err}</Problem>
            <Text variant="bodySmall" style={[st.hint, { color: th.colors.onSurfaceVariant }]}>
              {[
                kind === "collage"
                  ? (locked ? t("Made on this phone and added to the locked folder as a new photo, encrypted like the rest.") : t("Made on this phone and added to your library as a new photo, encrypted like the rest."))
                  : (locked ? t("Made on this phone and added to the locked folder as a new video, encrypted like the rest.") : t("Made on this phone and added to your library as a new video, encrypted like the rest.")),
                t("The photos stay as they are."),
                place ? t("It gets the date of the newest photo.") : t("It gets the date of the newest photo and no place."),
              ].join(" ")}
            </Text>
            <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{tn(items.length, "{n} photo", "{n} photos")}</Text>
          </View>
        </ScrollView>
        <Portal>
          <Dialog visible={!!busy} dismissable={false}>
            <Dialog.Content>
              <Text variant="bodyLarge" style={{ marginBottom: 12 }}>{busy?.label}…</Text>
              <ProgressBar progress={busy?.progress ?? 0} indeterminate={!busy?.progress} color={th.colors.primary} style={{ height: 5, borderRadius: 3, backgroundColor: th.colors.outlineVariant }} />
            </Dialog.Content>
          </Dialog>
        </Portal>
      </View>
    </Modal>
  );
}

function Thumb({ uri, on, label, onPress, onLoad }: { uri?: string; on: boolean; label: string; onPress: () => void; onLoad: (e: { source: { width: number; height: number } }) => void }) {
  const th = useAppTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }}
      style={[st.thumb, { borderColor: on ? th.colors.primary : "transparent", backgroundColor: th.colors.surfaceVariant }]}>
      {uri ? <Image source={{ uri }} cachePolicy="none" contentFit="cover" onLoad={onLoad} style={StyleSheet.absoluteFill} /> : null}
    </Pressable>
  );
}

const st = StyleSheet.create({
  fill: { flex: 1 },
  bar: { flexDirection: "row", alignItems: "center", backgroundColor: stage.stage, paddingBottom: 4 },
  title: { flex: 1, color: stage.onStage },
  stage: { backgroundColor: stage.stage, alignItems: "center", justifyContent: "center", padding: 16 },
  strip: { gap: 8, paddingHorizontal: 16, paddingVertical: 12 },
  thumb: { width: 56, height: 56, borderRadius: 8, borderWidth: 2, overflow: "hidden" },
  hidden: { position: "absolute", width: 1, height: 1, opacity: 0 },
  form: { paddingHorizontal: 16 },
  head: { marginTop: 16, marginBottom: 8 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  hint: { marginTop: 12 },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: 16 },
});
