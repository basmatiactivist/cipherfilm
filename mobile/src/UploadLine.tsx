// While uploads started in the app run (uploadJobs.ts): one quiet line on Photos, as the Backup screen shows its run
// (a progress bar and how far), never a dialog. A tap opens the upload screen again, with its Stop.
import { Pressable, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { ProgressBar, Text } from "react-native-paper";
import { Icon } from "./icons";
import { useAppTheme } from "./ui";
import { radius, space } from "./tokens";
import { jobProgress, useUploadJobs } from "./uploadJobs";
import { progressText } from "./notifyText";
import { t } from "./i18n";

export function UploadLine() {
  const th = useAppTheme();
  const job = useUploadJobs();
  if (!job?.running) return null;
  const total = job.files.length;
  const over = job.files.filter((f) => f.state === "done" || f.state === "error").length;
  const at = Math.min(total, over + (job.files.some((f) => f.state === "working") ? 1 : 0));
  const title = total === 1 ? t("Uploading to Cipherfilm") : t("Uploading {n} of {total}", { n: at, total });
  const fraction = jobProgress(job);
  return (
    <Pressable onPress={() => router.push({ pathname: "/share", params: { from: "job" } })} accessibilityRole="button"
      accessibilityLabel={`${title}, ${progressText(fraction)}`} accessibilityHint={t("Shows the uploads")}
      style={[st.card, { backgroundColor: th.colors.surfaceVariant }]} android_ripple={{ color: th.colors.outlineVariant }}>
      <View style={st.row}>
        <Icon name="upload" size={20} color={th.colors.primary} />
        <Text variant="bodyMedium" style={{ flex: 1 }} numberOfLines={1}>{title}</Text>
        <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{progressText(fraction)}</Text>
      </View>
      <ProgressBar progress={fraction} color={th.colors.primary} style={{ height: 5, borderRadius: 3, marginTop: space.s2, backgroundColor: th.colors.outlineVariant }} />
    </Pressable>
  );
}

const st = StyleSheet.create({
  card: { marginHorizontal: space.s4, marginVertical: space.s2, paddingHorizontal: space.s4, paddingVertical: space.s3, borderRadius: radius.card, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: space.s3 },
});
