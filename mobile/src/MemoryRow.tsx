// The memories at the top of Photos: one row of large cards that scrolls sideways (the order is @memories/row, shared
// with the web app). On this day opens that year's photos in the viewer, a custom review and a year recap play as a
// story, a trip opens its page. Each card is a cover photo with its label on a soft gradient. Nothing here is new data:
// the cards are the existing memories, reviews, trips and recaps, all worked out on this phone.
import { useMemo } from "react";
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import { Text } from "react-native-paper";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { composeRow, tripCover, yearCards } from "@memories/row";
import { recapYears } from "@memories/recap";
import { tripDates, whereText } from "@memories/trips";
import { ThumbView } from "../modules/cf-native/src/CfNativeModule";
import { Icon } from "./icons";
import type { Item } from "./library";
import { yearsAgo, type Memory } from "./memories";
import type { Card } from "./CardRow";
import type { Trip } from "./trips";
import { setViewerList } from "./viewerList";
import { cardSize } from "./cardSize";
import { useAppTheme } from "./ui";
import { radius, space, stage, text } from "./tokens";
import { locale, t, tn } from "./i18n";

interface Shown { key: string; cover?: Item; label: string; sub: string; name: string; onPress: () => void }

export function MemoryRow({ memories, reviews, trips, items }: { memories: Memory<Item>[]; reviews: (Card & { due: boolean })[]; trips: Trip<Item>[] | null; items: Item[] | null }) {
  const th = useAppTheme();
  const { width: screen } = useWindowDimensions();
  const years = useMemo(() => (items ? yearCards(items, recapYears(items)) : []), [items]);
  const cards = useMemo<Shown[]>(() => {
    const date = new Intl.DateTimeFormat(locale(), { day: "numeric", month: "short", year: "numeric" });
    const month = new Intl.DateTimeFormat(locale(), { month: "long" });
    const monthYear = new Intl.DateTimeFormat(locale(), { month: "long", year: "numeric" });
    return composeRow({ memories, reviews, trips, years }).map((e): Shown => {
      switch (e.kind) {
        case "memory": {
          const m = e.v, d = date.format(new Date(m.date));
          return {
            key: e.key, cover: m.cover, label: yearsAgo(m.yearsAgo), sub: d, name: `${yearsAgo(m.yearsAgo)}, ${d}, ${tn(m.total, "{n} item", "{n} items")}`,
            onPress: () => { setViewerList(m.items.map((i) => i.id)); router.push({ pathname: "/photo/[id]", params: { id: m.items[0].id, within: "memory" } }); },
          };
        }
        case "review":
          return { key: e.key, cover: e.v.cover, label: e.v.title, sub: e.v.sub ?? "", name: e.v.label ?? [e.v.title, e.v.sub].filter(Boolean).join(", "), onPress: e.v.onPress ?? (() => {}) };
        case "trip": {
          const tr = e.v;
          const where = whereText(tr.where, t("and"), (n) => t("{n} more", { n })) || t("Trip");
          const when = tripDates(tr.start, tr.end, (ts) => month.format(ts), (ts) => monthYear.format(ts));
          return {
            key: e.key, cover: tripCover(tr.items), label: where, sub: when, name: `${where}, ${when}, ${tn(tr.items.length, "{n} item", "{n} items")}`,
            onPress: () => router.push({ pathname: "/trip/[key]", params: { key: tr.key } }),
          };
        }
        case "year":
          return {
            key: e.key, cover: e.v.cover, label: t("{year} in review", { year: e.v.year }), sub: tn(e.v.count, "{n} item", "{n} items"),
            name: `${t("{year} in review", { year: e.v.year })}, ${tn(e.v.count, "{n} item", "{n} items")}`,
            onPress: () => router.push({ pathname: "/recap/story/[year]", params: { year: String(e.v.year) } }),
          };
      }
    });
  }, [memories, reviews, trips, years]);
  if (!cards.length) return null;
  const { width: w, height: h } = cardSize(screen);
  return (
    <View style={st.wrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={st.row} snapToInterval={w + space.s3} decelerationRate="fast"
        accessibilityRole="list" accessibilityLabel={t("Memories")}>
        {cards.map((c) => {
          const thumb = c.cover?.has_thumb && !c.cover.broken ? c.cover.id : undefined;
          return (
            <Pressable key={c.key} onPress={c.onPress} accessibilityRole="button" accessibilityLabel={c.name} style={{ width: w }}>
              {({ pressed }) => (
                <View style={[st.card, { width: w, height: h, backgroundColor: th.colors.surfaceVariant, opacity: pressed ? 0.85 : 1 }]}>
                  {thumb ? <ThumbView item={thumb} style={StyleSheet.absoluteFill} /> : <View style={[StyleSheet.absoluteFill, st.blank]}><Icon name="photos" size={28} color={th.colors.onSurfaceVariant} /></View>}
                  <Svg style={StyleSheet.absoluteFill} width="100%" height="100%" pointerEvents="none">
                    <Defs>
                      <LinearGradient id="scrim" x1="0" y1="1" x2="0" y2="0">
                        <Stop offset="0" stopColor={stage.scrim} stopOpacity={1} />
                        <Stop offset="0.55" stopColor={stage.scrim} stopOpacity={0} />
                      </LinearGradient>
                    </Defs>
                    <Rect x="0" y="0" width="100%" height="100%" fill="url(#scrim)" />
                  </Svg>
                  <View style={st.text}>
                    <Text numberOfLines={2} style={st.label}>{c.label}</Text>
                    {c.sub ? <Text numberOfLines={1} style={st.sub}>{c.sub}</Text> : null}
                  </View>
                </View>
              )}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const st = StyleSheet.create({
  wrap: { paddingTop: space.s2, paddingBottom: space.s3 },
  row: { gap: space.s3, paddingHorizontal: space.s1 },
  card: { borderRadius: radius.card, overflow: "hidden" },
  blank: { alignItems: "center", justifyContent: "center" },
  text: { position: "absolute", left: 0, right: 0, bottom: 0, padding: space.s3, gap: 2 },
  // the serif, as for album names (time and place); white on the gradient in both modes
  label: { ...text.heading, color: stage.onStage },
  sub: { ...text.small, color: stage.onStage, opacity: 0.88 },
});
