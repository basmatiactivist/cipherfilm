// One page of the photo viewer (app/photo/[id].tsx): the photo, video or motion photo, zoomable, with its loading badge.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Animated, PanResponder, Pressable, StyleSheet, View, type GestureResponderEvent } from "react-native";
import { Image } from "expo-image";
import { Text } from "react-native-paper";
import { previewUri, type Item } from "../library";
import { pictureKey } from "@edit/edit";
import { asLocked } from "@edit/folders";
import { lockedThumbUri } from "../lockedFolder";
import { playable, prepareVideo } from "../videoPlay";
import { motionPart } from "../motionParts";
import { motionAutoplay, playsOnOpen } from "../motionSetting";
import { ThumbView, VideoView } from "../../modules/cf-native/src/CfNativeModule";
import { loops } from "@edit/create";
import { Icon } from "../icons";
import { sharedThumbUri } from "../shareItems";
import { stage } from "../tokens";
import { type Insets } from "../immersive";
import { taps } from "../taps";
import { t } from "../i18n";

export interface PageProps {
  item: Item; width: number; height: number; inset: Insets; active: boolean; onZoom: (zoomed: boolean) => void;
  /** the bars shown; a tap on the photo toggles them (onTap), the video's controls set them (onChrome) */
  chrome: boolean; onTap: () => void; onChrome: (shown: boolean) => void;
  onLoading: (item: string, loading: boolean) => void;
}

export function Page({ item, width, height, inset, active, onZoom, chrome, onTap, onChrome, onLoading }: PageProps) {
  const [uri, setUri] = useState<string>();
  // a video plays when its page is the one on screen; the player gets the item's key only for that
  // a shared video without its original (it has a place the person adding kept private): only its still
  const play = active && playable(item);
  const [ready, setReady] = useState(false);
  // until the player says it has the first part of the video
  const [buffering, setBuffering] = useState(true);
  useEffect(() => {
    if (!play) { setReady(false); return; }
    prepareVideo(item);
    setBuffering(true);
    setReady(true);
  }, [play, item.id]);
  const [sharp, setSharp] = useState(false);
  const [failed, setFailed] = useState(false); // the thumbnail stays; the badge doesn't turn on for ever
  useEffect(() => {
    let live = true;
    if (item.has_preview) previewUri(item).then((u) => { if (live) { setUri(u); setSharp(true); } }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [pictureKey(item.id, item.meta)]); // a new one after an edit
  const loading = ready ? buffering : !sharp && !failed && !!item.has_preview;
  useEffect(() => { onLoading(item.id, loading); }, [loading]);
  useEffect(() => () => onLoading(item.id, false), [item.id]);

  // a motion photo (docs/MOTION.md): its linked video plays once, muted, over the photo when the page opens (not with
  // the setting off or the system's reduced motion), and again on touch and hold or the Live badge; never while zoomed
  const part = item.kind === "image" ? motionPart(item) : undefined;
  const canMove = !!part && playable(part); // the linked video is a video item like any other (videoPlay.ts)
  const [moving, setMoving] = useState(0); // > 0 while it plays; a new number starts it again from the beginning
  const zoomed = useRef(false);
  const playMotion = useCallback(() => {
    if (!canMove || !part || zoomed.current) return;
    prepareVideo(part);
    setMoving((n) => n + 1);
  }, [canMove, part]);
  useEffect(() => {
    if (!active) { setMoving(0); return; }
    if (!canMove) return;
    let live = true;
    // asked each time: the system setting can change while the app runs
    AccessibilityInfo.isReduceMotionEnabled().catch(() => false).then((reduced) => { if (live && playsOnOpen(motionAutoplay(), reduced)) playMotion(); });
    return () => { live = false; };
  }, [active, canMove]);
  const zoom = useCallback((z: boolean) => { zoomed.current = z; if (z) setMoving(0); onZoom(z); }, [onZoom]);
  return (
    <View style={{ width, height, alignItems: "center", justifyContent: "center" }}>
      {/* a tap before the sharp photo is there shows or hides the bars too; on the photo Zoomable takes it, as one tap
          may still become two. Neither holds the video: a tap on it is the player's (it would count twice) */}
      {!uri ? (
        <Pressable onPress={onTap} onLongPress={canMove ? playMotion : undefined} delayLongPress={400} accessible={false} style={{ width, height }}>
          {item.has_thumb ? (asLocked(item) || item.share
            ? <MemoryStill item={item} width={width} height={height} />
            : <ThumbView item={item.id} fit="contain" style={{ width, height }} accessibilityLabel={item.meta?.name} />) : null}
        </Pressable>
      ) : null}
      {uri ? (
        <Zoomable width={width} height={height} active={active && !ready} onZoom={zoom} onTap={onTap} onHold={canMove ? playMotion : undefined}>
          {asLocked(item) || item.share
            ? <Image source={{ uri }} style={{ width, height }} contentFit="contain" cachePolicy="none" accessibilityLabel={item.meta?.name} />
            : <Image source={{ uri }} style={{ width, height }} contentFit="contain" cachePolicy="memory" accessibilityLabel={item.meta?.name} />}
        </Zoomable>
      ) : null}
      {ready ? (
        // the whole page, like the still under it (same fit, so it lines up); the controls keep clear of the bars and
        // come and go with them: a tap on the video shows or hides both
        <VideoView item={item.id} loop={loops(item.meta)} controlsInset={[inset.top + 56, inset.bottom + 80]} controls={chrome}
          onControls={(e) => onChrome(e.nativeEvent.visible)} onBuffering={(e) => setBuffering(e.nativeEvent.buffering)}
          style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }} />
      ) : null}
      {moving > 0 && part ? (
        // over the photo with the same fit; every touch goes through to the photo (swipe, zoom, tap, hold)
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <VideoView key={moving} item={part.id} bare onEnded={() => setMoving(0)} onError={() => setMoving(0)} style={StyleSheet.absoluteFill} />
        </View>
      ) : null}
      {canMove && chrome ? (
        <Pressable onPress={playMotion} accessibilityRole="button" accessibilityLabel={t("Play motion")}
          hitSlop={8} style={[st.live, { top: inset.top + 64, left: inset.left + 12 }]}>
          <Icon name="live" size={16} color={stage.onBadge} />
          <Text variant="labelMedium" style={{ color: stage.onBadge }}>{t("Live")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A locked item's thumbnail while its preview loads: decrypted into memory only (lockedFolder.ts), no image cache. */
function MemoryStill({ item, width, height }: { item: Item; width: number; height: number }) {
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => { let live = true; (item.share ? sharedThumbUri : lockedThumbUri)(item).then((u) => { if (live) setUri(u); }, () => {}); return () => { live = false; }; }, [item.id]);
  return uri ? <Image source={{ uri }} style={{ width, height }} contentFit="contain" cachePolicy="none" accessibilityLabel={item.meta?.name} /> : null;
}

const MAX_ZOOM = 5;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A photo that zooms like in the gallery app: double-tap for 2.5× there (again for all of it), or pinch up to 5×.
 *  While zoomed one finger moves it and the pager holds still; another page resets it. One tap is onTap (the bars). */
function Zoomable({ width, height, active, onZoom, onTap, onHold, children }: { width: number; height: number; active: boolean; onZoom: (zoomed: boolean) => void; onTap: () => void; onHold?: () => void; children: React.ReactNode }) {
  const scale = useRef(new Animated.Value(1)).current;
  const tx = useRef(new Animated.Value(0)).current;
  const ty = useRef(new Animated.Value(0)).current;
  const z = useRef({ scale: 1, x: 0, y: 0, mode: "", from: 0, dist: 0, startX: 0, startY: 0 }).current;
  const apply = (next: number, x: number, y: number, animate = false) => {
    const k = clamp(next, 1, MAX_ZOOM);
    const mx = (width * (k - 1)) / 2, my = (height * (k - 1)) / 2;
    z.scale = k; z.x = clamp(x, -mx, mx); z.y = clamp(y, -my, my);
    if (animate) {
      Animated.parallel([scale, tx, ty].map((v, i) => Animated.timing(v, { toValue: [z.scale, z.x, z.y][i], duration: 200, useNativeDriver: true }))).start();
    } else { scale.setValue(z.scale); tx.setValue(z.x); ty.setValue(z.y); }
    onZoom(z.scale > 1.01);
  };
  // the taps outlive renders; what they do is the current render's (its size, its onTap)
  const now = useRef({ single: onTap, double: (_: { x: number; y: number }) => {} });
  now.current.single = onTap;
  now.current.double = ({ x, y }) => {
    if (z.scale > 1.01) return apply(1, 0, 0, true);
    const k = 2.5;
    apply(k, (width / 2 - x) * (k - 1), (height / 2 - y) * (k - 1), true);
  };
  const [tapper] = useState(() => taps<{ x: number; y: number }>(() => now.current.single(), (at) => now.current.double(at)));
  useEffect(() => () => tapper.cancel(), []);
  useEffect(() => { tapper.cancel(); if (!active && z.scale !== 1) apply(1, 0, 0); }, [active]);
  const spread = (e: GestureResponderEvent) => {
    const [a, b] = e.nativeEvent.touches;
    return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
  };
  const wants = (e: GestureResponderEvent, g: { dx: number; dy: number }) =>
    active && (e.nativeEvent.touches.length === 2 || (z.scale > 1.01 && Math.abs(g.dx) + Math.abs(g.dy) > 4));
  const pan = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: wants,
    onMoveShouldSetPanResponder: wants,
    onPanResponderGrant: () => { z.mode = ""; },
    onPanResponderMove: (e, g) => {
      if (e.nativeEvent.touches.length >= 2) {
        if (z.mode !== "pinch") { z.mode = "pinch"; z.from = z.scale; z.dist = spread(e) || 1; }
        apply(z.from * (spread(e) / z.dist), z.x, z.y);
      } else {
        if (z.mode !== "pan") { z.mode = "pan"; z.startX = z.x - g.dx; z.startY = z.y - g.dy; }
        apply(z.scale, z.startX + g.dx, z.startY + g.dy);
      }
    },
    onPanResponderRelease: () => { if (z.scale < 1.05) apply(1, 0, 0, true); },
    onPanResponderTerminationRequest: () => false,
  }), [width, height, active]);
  const tap = (e: GestureResponderEvent) => tapper.tap({ x: e.nativeEvent.locationX, y: e.nativeEvent.locationY });
  return (
    <Animated.View {...pan.panHandlers} style={{ width, height, transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}>
      <Pressable onPress={tap} onLongPress={onHold} delayLongPress={400} accessible={false} style={{ width, height }}>{children}</Pressable>
    </Animated.View>
  );
}

const st = StyleSheet.create({
  live: { position: "absolute", flexDirection: "row", alignItems: "center", gap: 4, height: 26, paddingLeft: 6, paddingRight: 9, borderRadius: 13, backgroundColor: stage.badge },
});
