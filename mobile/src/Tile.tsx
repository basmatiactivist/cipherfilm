import { memo, useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Image } from "expo-image";
import { Text } from "react-native-paper";
import { when, type Item } from "./library";
import { ThumbView } from "../modules/cf-native/src/CfNativeModule";
import { Icon } from "./icons";
import { useAppTheme } from "./ui";
import { radius, stage } from "./tokens";
import { locale, t } from "./i18n";
import { motionPart } from "./motionParts";

let fmtTaken: Intl.DateTimeFormat | undefined;
let fmtLocale = "";
const taken = (ms: number) => {
  if (!fmtTaken || fmtLocale !== locale()) { fmtLocale = locale(); fmtTaken = new Intl.DateTimeFormat(fmtLocale, { dateStyle: "medium", timeStyle: "short" }); }
  return fmtTaken.format(new Date(ms));
};

interface Props {
  item: Item;
  size: number;
  selecting: boolean;
  selected: boolean;
  onPress: (it: Item) => void;
  onLongPress: (it: Item) => void;
  /** its picture is on screen, or there is none to wait for (the gallery's first screen waits for these) */
  onShown?: (id: string) => void;
  /** the thumbnail decrypted in JavaScript, into memory only, instead of natively (the locked folder: lockedFolder.ts) */
  thumb?: (it: Item) => Promise<string | null>;
}

/** One square in the library grid: the decrypted thumbnail (native, by id: Thumbs.kt), or a plain-words tile if it can't be verified. In selection
 *  mode every tile shows a circle; a selected one shrinks into its cell with a filled check, as in Google Photos. */
export const Tile = memo(function Tile({ item, size, selecting, selected, onPress, onLongPress, onShown, thumb }: Props) {
  const th = useAppTheme();
  const [failed, setFailed] = useState(false);
  useEffect(() => { if (!item.has_thumb || item.broken || failed) onShown?.(item.id); }, [item.id, failed]);
  // what a screen reader says: the kind and when it was taken, like the gallery app (file names are often just numbers)
  // a motion photo (docs/MOTION.md): its linked video is kept for it (motionParts.ts)
  const live = !item.broken && item.kind === "image" && !!motionPart(item);
  const label = item.broken ? t("Couldn't be verified") : item.kind === "video" ? t("Video, {date}", { date: taken(when(item)) }) : live ? t("Motion photo, {date}", { date: taken(when(item)) }) : t("Photo, {date}", { date: taken(when(item)) });
  const inset = selected ? Math.round(size * 0.09) : 0;
  return (
    <Pressable
      onPress={() => onPress(item)} onLongPress={() => onLongPress(item)} delayLongPress={300}
      accessibilityRole="imagebutton" accessibilityLabel={label} accessibilityState={selecting ? { selected } : undefined}
      style={{ width: size, height: size, backgroundColor: selected ? th.colors.primaryContainer : "transparent", borderRadius: radius.tile }}>
      {({ pressed }) => (
        <>
          <View style={[st.tile, { margin: inset, borderRadius: selected ? radius.card : radius.tile, backgroundColor: item.broken ? th.colors.errorContainer : th.colors.surfaceVariant, opacity: pressed && !selecting ? 0.85 : 1 }]}>
            {item.has_thumb && !item.broken ? (thumb
              ? <MemoryThumb item={item} load={thumb} onFailed={() => setFailed(true)} onShown={() => onShown?.(item.id)} />
              : <ThumbView item={item.id} style={StyleSheet.absoluteFill} onFailed={() => setFailed(true)} onShown={() => onShown?.(item.id)} />) : null}
            {item.broken || failed ? (
              <View style={st.center}><Text variant="labelSmall" style={{ color: item.broken ? th.colors.onErrorContainer : th.colors.onSurfaceVariant, textAlign: "center" }}>{item.broken ? t("Couldn't be verified") : t("No preview")}</Text></View>
            ) : null}
            {item.kind === "video" && !item.broken ? <View style={st.badge}><Icon name="video" size={16} color={stage.onBadge} /></View> : null}
            {live ? <View style={st.live}><Icon name="live" size={14} color={stage.onBadge} /><Text variant="labelSmall" style={{ color: stage.onBadge }}>{t("Live")}</Text></View> : null}
          </View>
          {selecting ? (
            selected ? (
              <View style={[st.check, { backgroundColor: th.colors.primary, borderColor: th.colors.background }]}><Icon name="check" size={16} color={th.colors.onPrimary} /></View>
            ) : (
              <View style={[st.ring, { backgroundColor: th.cf.dot, borderColor: th.colors.primary }]} />
            )
          ) : null}
        </>
      )}
    </Pressable>
  );
});

/** A thumbnail decrypted in JavaScript (a data: URI held in memory), shown without any image cache. */
function MemoryThumb({ item, load, onFailed, onShown }: { item: Item; load: (it: Item) => Promise<string | null>; onFailed: () => void; onShown: () => void }) {
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    load(item).then((u) => { if (!live) return; if (u) setUri(u); else onFailed(); }, () => { if (live) onFailed(); });
    return () => { live = false; };
  }, [item.id]);
  return uri ? <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="none" onDisplay={onShown} /> : null;
}

const st = StyleSheet.create({
  tile: { flex: 1, overflow: "hidden" },
  center: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", padding: 6 },
  badge: { position: "absolute", right: 6, bottom: 6, width: 26, height: 26, borderRadius: 13, backgroundColor: stage.badge, alignItems: "center", justifyContent: "center" },
  live: { position: "absolute", right: 6, bottom: 6, height: 22, paddingLeft: 5, paddingRight: 7, gap: 3, borderRadius: 11, backgroundColor: stage.badge, flexDirection: "row", alignItems: "center" },
  ring: { position: "absolute", left: 4, top: 4, width: 26, height: 26, borderRadius: 13, borderWidth: 2 },
  check: { position: "absolute", left: 4, top: 4, width: 26, height: 26, borderRadius: 13, borderWidth: 2, alignItems: "center", justifyContent: "center" },
});
