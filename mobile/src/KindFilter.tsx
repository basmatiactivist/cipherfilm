// All · Photos · Videos for a gallery screen (kinds.ts): one segmented row under the app bar, one tap to switch.
// It sits in the screen's fixed header, not in the scrolling part, so the memories row stays right on top of the
// days (DESIGN.md "Layout") and the filter is at hand at any scroll position; it gives way to the selection's bar.
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { useAppTheme } from "./ui";
import { Icon } from "./icons";
import { onWipe } from "./session";
import { forgetKinds, KIND_FILTERS, kindFor, rememberKind, type KindFilter as Kind, type KindScreen } from "./kinds";
import { radius, text } from "./tokens";
import { t } from "./i18n";

// another account (sign-out, a server change) starts at All again; a plain lock keeps the choice
onWipe((how) => { if (how === "ended") forgetKinds(); });

/** A screen's filter, remembered for it while the app runs. */
export function useKindFilter(screen: KindScreen): [Kind, (f: Kind) => void] {
  const [f, setF] = useState(() => kindFor(screen));
  return [f, (n: Kind) => { rememberKind(screen, n); setF(n); }];
}

const label = (f: Kind) => (f === "all" ? t("All") : f === "image" ? t("Photos") : t("Videos"));

export function KindFilter({ value, onChange }: { value: Kind; onChange: (f: Kind) => void }) {
  const th = useAppTheme();
  return (
    <View style={st.wrap}>
      <View accessibilityRole="radiogroup" accessibilityLabel={t("Show")} style={[st.group, { borderColor: th.colors.outline }]}>
        {KIND_FILTERS.map((f, i) => {
          const on = f === value;
          return (
            <Pressable key={f} onPress={() => { if (!on) onChange(f); }} accessibilityRole="radio" accessibilityState={{ checked: on }}
              accessibilityLabel={label(f)} hitSlop={{ top: 4, bottom: 4 }}
              style={({ pressed }) => [st.seg, i > 0 && { borderLeftWidth: StyleSheet.hairlineWidth * 2, borderLeftColor: th.colors.outline },
                { backgroundColor: on ? th.colors.primaryContainer : pressed ? th.colors.surfaceVariant : "transparent" }]}>
              <Text style={[text.label, { color: on ? th.colors.onPrimaryContainer : th.colors.onSurfaceVariant, fontWeight: on ? "700" : "600" }]}>{label(f)}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** What a screen shows when its filter finds nothing, with the way back to everything. */
export function KindEmpty({ kind, onAll }: { kind: Exclude<Kind, "all">; onAll: () => void }) {
  const th = useAppTheme();
  return (
    <View style={st.empty}>
      <View style={[st.disc, { backgroundColor: th.colors.primaryContainer }]}><Icon name={kind === "video" ? "video" : "photos"} size={30} color={th.colors.primary} /></View>
      <Text variant="headlineSmall" style={{ textAlign: "center" }}>{kind === "video" ? t("No videos here") : t("No photos here")}</Text>
      <Button mode="text" onPress={onAll} style={{ marginTop: 16 }} accessibilityHint={t("Shows photos and videos again")}>{t("Show all")}</Button>
    </View>
  );
}

const st = StyleSheet.create({
  wrap: { flexDirection: "row", paddingHorizontal: 16, paddingBottom: 8 },
  group: { flexDirection: "row", borderWidth: StyleSheet.hairlineWidth * 2, borderRadius: radius.control, overflow: "hidden" },
  seg: { minWidth: 88, height: 40, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
  disc: { width: 64, height: 64, borderRadius: 32, alignItems: "center", justifyContent: "center", marginBottom: 16 },
});
