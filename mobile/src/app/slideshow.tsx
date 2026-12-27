import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, AppState, Pressable, StatusBar, StyleSheet, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Image } from "expo-image";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { advanceOn, ahead, eligible, fadeMs, INTERVALS, slideMs, slideOrder, step } from "@memories/slideshow";
import { asLocked } from "@edit/folders";
import { previewUri, type Item } from "../library";
import { libraryItems, withoutLocked } from "../libraryStore";
import { lockedFolderItems, mustLeaveFolder, useLockedFolder } from "../lockedFolder";
import { shareItemsNow } from "../sharesStore";
import { prefs, slideshowIds } from "../slideshowStart";
import { playable, prepareVideo } from "../videoPlay";
import { ThumbView, VideoView } from "../../modules/cf-native/src/CfNativeModule";
import { Icon, type IconName } from "../icons";
import { Loading, useReducedMotion } from "../Loader";
import { hideSystemBars } from "../immersive";
import { stage } from "../tokens";
import { locale, t } from "../i18n";

const IDLE_MS = 3000;
const KEEP = "cf-slideshow";

/** The slideshow: full screen on black, the photos one after another (a crossfade, or a cut with reduced motion), each
 *  video played to its end. A tap shows or hides the controls; Back ends it. The screen stays on while it plays. The
 *  items are the ones it was started with (slideshowStart.ts), by the shared rules (@memories/slideshow): never locked
 *  ones outside the locked folder, never the trash. Pictures and videos come the way the viewer gets them. */
export default function Slideshow() {
  const { start, within, shared } = useLocalSearchParams<{ start?: string; within?: string; shared?: string }>();
  const inLocked = within === "locked";
  const inset = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const [pool] = useState(() => {
    const all = shared ? withoutLocked(shareItemsNow(shared) ?? []) : inLocked ? lockedFolderItems() : libraryItems();
    const byId = new Map(all.map((i) => [i.id, i]));
    return eligible(slideshowIds().map((id) => byId.get(id)).filter((i): i is Item => !!i), { locked: inLocked });
  });
  const [order, setOrder] = useState(() => slideOrder(pool, { start, shuffle: prefs.shuffle }));
  const [index, setIndex] = useState(order.index);
  const [interval, setIntervalSec] = useState(prefs.interval);
  const [shuffle, setShuffle] = useState(prefs.shuffle);
  const [muted, setMuted] = useState(prefs.muted);
  const [playing, setPlaying] = useState(true);
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const [chrome, setChrome] = useState(true);
  const list = order.list;
  const it = list[index] as Item | undefined;

  // the locked folder closed meanwhile (it closes when the app leaves the screen): nothing of it stays on screen
  const { open: lockedOpen } = useLockedFolder();
  const gone = mustLeaveFolder(within, lockedOpen);
  useEffect(() => { if (gone) { if (router.canGoBack()) router.back(); else router.replace("/"); } }, [gone]);

  // full screen while on top; the screen stays on while it plays; the app going away pauses it
  useFocusEffect(useCallback(() => { hideSystemBars(true); return () => hideSystemBars(false); }, []));
  useEffect(() => {
    if (!playing) return;
    activateKeepAwakeAsync(KEEP).catch(() => {});
    return () => { deactivateKeepAwake(KEEP).catch(() => {}); };
  }, [playing]);
  useEffect(() => { const sub = AppState.addEventListener("change", (s) => { if (s !== "active") setPlaying(false); }); return () => sub.remove(); }, []);

  const go = (d: number) => { if (list.length > 1) setIndex((i) => step(i, d, list.length)); };
  const video = !!it && playable(it) && !failed.has(it.id);
  const mode = it ? advanceOn(it, video) : "timer";
  useEffect(() => {
    if (!it || !playing || mode !== "timer" || list.length < 2) return;
    const tm = setTimeout(() => go(1), slideMs(interval));
    return () => clearTimeout(tm);
  }, [index, playing, mode, interval, list.length]);
  // the next previews are decrypted ahead (kept in memory, not for locked items: those are never kept)
  useEffect(() => { for (const i of ahead(index, list.length, interval)) { const n = list[i] as Item; if (n.has_preview && !asLocked(n)) previewUri(n).catch(() => {}); } }, [index, list]);

  // the picture on screen: the previous one stays until the next one's preview is decrypted, then they crossfade
  const [pic, setPic] = useState<{ id: string; uri?: string }>({ id: "" });
  useEffect(() => {
    if (!it) return;
    let live = true;
    if (!it.has_preview) { setPic({ id: it.id }); return; }
    previewUri(it).then((u) => { if (live) setPic({ id: it.id, uri: u }); }, () => { if (live) setPic({ id: it.id }); });
    return () => { live = false; };
  }, [it?.id]);
  const [videoReady, setVideoReady] = useState<string | null>(null);
  useEffect(() => {
    if (!it || !video) { setVideoReady(null); return; }
    prepareVideo(it);
    setVideoReady(it.id);
  }, [it?.id, video]);

  // the controls hide after a moment while it plays (not with a screen reader on); a tap brings them back
  const [reader, setReader] = useState(false);
  useEffect(() => { AccessibilityInfo.isScreenReaderEnabled().then(setReader, () => {}); const s = AccessibilityInfo.addEventListener("screenReaderChanged", setReader); return () => s.remove(); }, []);
  const [poke, setPoke] = useState(0);
  useEffect(() => {
    if (!chrome || !playing || reader) return;
    const tm = setTimeout(() => setChrome(false), IDLE_MS);
    return () => clearTimeout(tm);
  }, [chrome, playing, reader, poke]);
  const touch = () => setPoke((n) => n + 1);

  const toggleShuffle = () => {
    const on = !shuffle;
    prefs.shuffle = on; setShuffle(on);
    const o = slideOrder(pool, { start: it?.id, shuffle: on });
    setOrder(o); setIndex(o.index); touch();
  };
  const pickInterval = (s: (typeof INTERVALS)[number]) => { prefs.interval = s; setIntervalSec(s); touch(); };
  const toggleSound = () => { prefs.muted = !muted; setMuted(!muted); touch(); };

  if (!it) {
    return (
      <View style={[st.black, st.center, { paddingTop: inset.top, paddingBottom: inset.bottom }]}>
        <StatusBar barStyle="light-content" />
        <Text variant="bodyLarge" style={{ color: stage.onStage, textAlign: "center", marginBottom: 16 }}>{t("Nothing to show here: a slideshow shows photos and videos.")}</Text>
        <Btn icon="x" label={t("Close")} onPress={() => router.back()} />
      </View>
    );
  }
  const fade = fadeMs(interval, reduced);
  const count = t("{n} of {total}", { n: (index + 1).toLocaleString(locale()), total: list.length.toLocaleString(locale()) });
  return (
    <View style={st.black}>
      <StatusBar barStyle="light-content" />
      <Pressable style={StyleSheet.absoluteFill} onPress={() => setChrome((c) => !c)} accessible={false}>
        {/* the previous picture stays while the next one's preview loads */}
        {pic.uri ? (
          <Image source={{ uri: pic.uri }} style={StyleSheet.absoluteFill} contentFit="contain" cachePolicy="none"
            transition={fade ? { duration: fade, effect: "cross-dissolve" } : undefined} accessibilityLabel={it.meta?.name} />
        ) : it.has_thumb && !asLocked(it) && !it.share ? (
          <ThumbView item={it.id} fit="contain" style={StyleSheet.absoluteFill} accessibilityLabel={it.meta?.name} />
        ) : (
          <View style={[StyleSheet.absoluteFill, st.center]}><Loading stage label={t("Loading the photo…")} /></View>
        )}
        {videoReady === it.id ? (
          <VideoView key={it.id} item={it.id} controls={false} muted={muted} paused={!playing}
            onEnded={() => (list.length > 1 ? go(1) : setPlaying(false))} onError={() => setFailed((s) => new Set(s).add(it.id))}
            style={StyleSheet.absoluteFill} />
        ) : null}
      </Pressable>
      <Text accessibilityLiveRegion="polite" style={st.sr}>{`${playing ? "" : t("Paused") + ". "}${it.meta?.name ? it.meta.name + ", " : ""}${count}`}</Text>
      {chrome ? (
        <>
          <View style={[st.top, { paddingTop: inset.top + 4, paddingLeft: inset.left + 4, paddingRight: inset.right + 4 }]}>
            <Btn icon="back" label={t("Close slideshow")} onPress={() => router.back()} />
            <Text variant="labelLarge" style={st.count}>{count}</Text>
          </View>
          <View style={[st.bottom, { paddingBottom: inset.bottom + 12, paddingLeft: inset.left + 8, paddingRight: inset.right + 8 }]}>
            <View style={st.row}>
              <Btn icon="back" label={t("Previous")} onPress={() => { go(-1); touch(); }} disabled={list.length < 2} />
              <Btn icon={playing ? "pause" : "play"} label={playing ? t("Pause") : t("Play")} onPress={() => { setPlaying((v) => !v); touch(); }} big />
              <Btn icon="forward" label={t("Next")} onPress={() => { go(1); touch(); }} disabled={list.length < 2} />
            </View>
            <View style={st.row} accessibilityRole="radiogroup" accessibilityLabel={t("Seconds per photo")}>
              {INTERVALS.map((s) => (
                <Pressable key={s} onPress={() => pickInterval(s)} accessibilityRole="radio" accessibilityState={{ checked: interval === s }}
                  accessibilityLabel={t("{n} seconds", { n: s })} style={[st.chip, interval === s && { backgroundColor: stage.stageOn }]}>
                  <Text variant="labelLarge" style={{ color: stage.onStage }}>{t("{n} s", { n: s })}</Text>
                </Pressable>
              ))}
              <Btn icon="shuffle" label={t("Shuffle")} onPress={toggleShuffle} on={shuffle} />
              <Btn icon={muted ? "soundOff" : "sound"} label={t("Video sound")} onPress={toggleSound} on={!muted} />
            </View>
          </View>
        </>
      ) : null}
    </View>
  );
}

function Btn({ icon, label, onPress, on, disabled, big }: { icon: IconName; label: string; onPress: () => void; on?: boolean; disabled?: boolean; big?: boolean }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} accessibilityLabel={label} accessibilityRole={on === undefined ? "button" : "switch"}
      accessibilityState={on === undefined ? { disabled } : { checked: on, disabled }} hitSlop={4}
      style={({ pressed }) => [st.btn, big && st.big, (on || pressed) && { backgroundColor: stage.stageOn }, disabled && { opacity: 0.4 }]}>
      <Icon name={icon} size={big ? 30 : 24} color={stage.onStage} />
    </Pressable>
  );
}

const st = StyleSheet.create({
  black: { flex: 1, backgroundColor: stage.stage },
  center: { alignItems: "center", justifyContent: "center", padding: 24 },
  top: { position: "absolute", top: 0, left: 0, right: 0, flexDirection: "row", alignItems: "center", backgroundColor: stage.stageBar },
  count: { color: stage.onStage, marginLeft: 8, fontVariant: ["tabular-nums"] },
  bottom: { position: "absolute", bottom: 0, left: 0, right: 0, paddingTop: 8, gap: 8, alignItems: "center", backgroundColor: stage.stageBar },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: 8 },
  btn: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
  big: { width: 64, height: 64, borderRadius: 32, backgroundColor: stage.stageNav },
  chip: { minWidth: 48, height: 48, paddingHorizontal: 12, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  sr: { position: "absolute", width: 1, height: 1, opacity: 0 },
});
