// The suggestion after a backup or an upload from this phone (freeSpaceOffer.ts): a quiet card on Photos and on the
// Backup screen, never a dialog. It only leads to Free up space, which decides on the server's list what is safe.
import { StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Button, Text } from "react-native-paper";
import { Icon } from "./icons";
import { useAppTheme } from "./ui";
import { radius, space } from "./tokens";
import { useSession } from "./session";
import { galleryWhy, putAway, setNever, shouldOffer, updateOffer, useOffer } from "./freeSpaceOffer";
import { t, tn } from "./i18n";

export function FreeSpaceCard() {
  const th = useAppTheme();
  const userId = useSession().me?.user.id;
  const offer = useOffer();
  if (!offer || !shouldOffer(offer, userId, Date.now())) return null;
  const n = offer.pending;
  return (
    <View style={[st.card, { backgroundColor: th.colors.surfaceVariant }]} accessibilityRole="summary">
      <View style={st.row}>
        <Icon name="phone" size={24} color={th.colors.primary} />
        <View style={{ flex: 1 }}>
          <Text variant="titleSmall">{tn(n, "{n} backed-up photo or video is still on this phone", "{n} backed-up photos and videos are still on this phone")}</Text>
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: space.s1 }}>{galleryWhy()}</Text>
        </View>
      </View>
      <View style={st.actions}>
        <Button mode="text" compact onPress={() => updateOffer((o) => setNever(o, true))}>{t("Don't ask again")}</Button>
        <Button mode="text" compact onPress={() => updateOffer((o) => putAway(o, Date.now()))}>{t("Not now")}</Button>
        <Button mode="contained" compact onPress={() => router.push("/free-space")}>{t("Free up space")}</Button>
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  card: { marginHorizontal: space.s4, marginVertical: space.s2, padding: space.s4, borderRadius: radius.card },
  row: { flexDirection: "row", alignItems: "flex-start", gap: space.s3 },
  actions: { flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: space.s2, marginTop: space.s3 },
});
