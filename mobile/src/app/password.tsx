// Account › Change password: the current password and the new one; then the new recovery key that comes with every
// password change (docs/CRYPTO.md, "Password change"), shown with Copy and Share. Only after "I saved it" and Save
// (with the second step while two-step sign-in is on) are the password and the key stored, together, and the old
// recovery key stops working. Leaving before that changes nothing: the old password and recovery key keep working,
// and nothing of the new key is kept anywhere.
import { useEffect, useState } from "react";
import { BackHandler, ScrollView, Share, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import N from "../../modules/cf-native/src/CfNativeModule";
import { changePassword, type PasswordChange, useSession } from "../session";
import { ChangeEnded, KeyNotKept, MIN_PASSWORD, passwordProblem, recoveryNote } from "../passwordChange";
import { Field, Problem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { busyIcon } from "../Loader";
import { useAction } from "../useAction";
import { stepButtons, stepError, stepNeeded } from "../twoStep";
import { SecondStepFields, stepReady, takeStep, useSecondStep, useStepWays } from "../SecondStep";
import { text } from "../tokens";
import { t } from "../i18n";

export default function ChangePassword() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const [cur, setCur] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [pending, setPending] = useState<PasswordChange | null>(null);
  const [done, setDone] = useState(false);
  const [dropped, setDropped] = useState(false); // left the key screen: nothing was changed
  const form = useAction();
  // the key screen, left without saving: back to the form, the new password and key are dropped
  const drop = () => { setPending(null); setDropped(true); };
  useEffect(() => {
    if (!pending) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => { drop(); return true; });
    return () => sub.remove();
  }, [pending]);
  const go = () => {
    const p = passwordProblem(pw, pw2);
    if (p) return form.setError(p);
    form.run(async () => {
      setDropped(false);
      setPending(await changePassword(cur, pw));
    });
  };

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => { if (pending) drop(); else router.back(); }} />
        <Appbar.Content title={pending ? t("Save your new recovery key") : t("Change password")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 24 }} keyboardShouldPersistTaps="handled">
        <View style={st.block}>
          {done ? (
            <>
              <Text variant="bodyMedium">{t("Password changed. Your new recovery key is saved, and the old one no longer works. Your other devices were signed out.")}</Text>
              <Button mode="contained" onPress={() => router.back()} style={{ marginTop: 16 }} contentStyle={{ height: 48 }}>{t("Done")}</Button>
            </>
          ) : pending ? (
            <KeyView pending={pending} onSaved={() => { setPending(null); setCur(""); setPw(""); setPw2(""); setDone(true); }}
              onRestart={() => { setPending(null); setCur(""); }} />
          ) : (
            <>
              <Text variant="bodyMedium">{t("Your photos stay as they are. Your other devices are signed out, and you get a new recovery key: the old one stops working.")}</Text>
              {dropped ? <Text variant="bodyMedium" style={{ marginTop: 12, color: th.colors.onSurfaceVariant }}>{t("Nothing was changed. Your password and recovery key are as before.")}</Text> : null}
              <View style={{ marginTop: 16, gap: 8 }}>
                <Field label={t("Current password")} value={cur} onChangeText={setCur} password textContentType="password" autoComplete="current-password" />
                <Field label={t("New password")} value={pw} onChangeText={setPw} password textContentType="newPassword" autoComplete="new-password"
                  hint={t("At least {n} characters. A few random words is a good choice.", { n: MIN_PASSWORD })} />
                <Field label={t("Repeat new password")} value={pw2} onChangeText={setPw2} password textContentType="newPassword" autoComplete="new-password"
                  returnKeyType="go" onSubmitEditing={go} />
              </View>
              <Problem>{form.error}</Problem>
              <Button mode="contained" onPress={go} icon={form.busy ? busyIcon : undefined} disabled={form.busy || !cur || !pw || !pw2}
                style={{ marginTop: 16 }} contentStyle={{ height: 48 }}>{form.busy ? t("Creating keys…") : t("Continue")}</Button>
            </>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

/** The new recovery key: 24 words, Copy and Share, then "I saved it" and Save, which stores the password and the key.
 *  With two-step sign-in on (or when the server says it was turned on meanwhile), the second step goes with Save. */
function KeyView({ pending, onSaved, onRestart }: { pending: PasswordChange; onSaved: () => void; onRestart: () => void }) {
  const th = useAppTheme();
  const { me } = useSession();
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [needsStep, setNeedsStep] = useState(false);
  const [ended, setEnded] = useState<"" | "start" | "kept">("");
  const step = useSecondStep();
  const second = !!me?.two_factor || needsStep;
  const ways = useStepWays(second);
  const buttons = ways ? stepButtons(ways, step.recovery) : { passkey: false, code: false };
  const save = useAction();
  const go = (withPasskey: boolean) => save.run(async () => {
    try {
      await pending.commit(second && ways ? await takeStep(step, withPasskey) : null);
    } catch (e) {
      if (e instanceof ChangeEnded) setEnded("start");
      if (e instanceof KeyNotKept) setEnded("kept");
      if (stepNeeded(e)) setNeedsStep(true);
      throw stepError(e);
    }
    onSaved();
  });
  const words = pending.words;
  const all = words.join(" ");
  return (
    <>
      <Text variant="bodyMedium">{t("Your new password comes with a new recovery key. Once you save, the password changes and your old recovery key stops working.")}</Text>
      <View style={[st.words, { backgroundColor: th.colors.surfaceVariant }]} accessibilityLabel={t("Recovery key, 24 words in order")}>
        {words.map((w, i) => (
          <View key={i} style={st.word}>
            <Text variant="bodySmall" style={[st.n, { color: th.colors.onSurfaceVariant }]}>{i + 1}</Text>
            <Text variant="titleMedium" selectable={false} style={st.w}>{w}</Text>
          </View>
        ))}
      </View>
      <View style={st.row}>
        <Button mode="outlined" icon={copied ? "check" : undefined} style={st.half}
          onPress={() => { N.copySecret(t("Recovery key"), all); setCopied(true); }}>{copied ? t("Copied for a minute") : t("Copy")}</Button>
        {/* to a password manager or notes app the person picks; nothing goes anywhere without that choice */}
        <Button mode="outlined" icon={() => <Icon name="share" color={th.colors.primary} size={18} />} style={st.half}
          onPress={() => { Share.share({ message: recoveryNote(pending.email, words) }).catch(() => {}); }}>{t("Share")}</Button>
      </View>
      <Text variant="bodyMedium" style={{ fontWeight: "600", marginTop: 8 }}>{t("If you lose both your password and your recovery key, your photos are lost. Not even the administrator can recover them.")}</Text>
      <Text variant="bodySmall" style={{ marginTop: 8, color: th.colors.onSurfaceVariant }}>{t("Server backups made before today still need your old password or old recovery key. Keep the old key until those backups are gone.")}</Text>
      {ended ? (
        <>
          <Problem>{save.error}</Problem>
          <Button mode="contained" onPress={ended === "kept" ? () => router.back() : onRestart} style={{ marginTop: 16 }} contentStyle={{ height: 48 }}>
            {ended === "kept" ? t("Back to Account") : t("Start again")}
          </Button>
        </>
      ) : (
        <>
          <Button mode={saved ? "contained" : "outlined"} icon={saved ? "check" : undefined} onPress={() => setSaved(true)} style={{ marginTop: 16, marginBottom: 8 }}>{t("I saved it")}</Button>
          {second && ways ? (
            <>
              <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("Your account uses two-step sign-in: confirm with a second step too.")}</Text>
              <SecondStepFields step={step} ways={ways} />
            </>
          ) : null}
          <Problem>{save.error ? t("The new password isn't saved yet. {why}", { why: save.error }) : undefined}</Problem>
          {second && ways && buttons.passkey ? (
            <Button mode="outlined" onPress={() => go(true)} disabled={!saved || save.busy} style={{ marginBottom: 8 }}>{t("Save with a passkey")}</Button>
          ) : null}
          {!second || !ways || buttons.code ? (
            <Button mode="contained" onPress={() => go(false)} icon={save.busy ? busyIcon : undefined}
              disabled={!saved || save.busy || (second && (!ways || !stepReady(step, ways)))} contentStyle={{ height: 48 }}>{save.busy ? t("Saving…") : t("Save")}</Button>
          ) : null}
        </>
      )}
    </>
  );
}

const st = StyleSheet.create({
  block: { paddingHorizontal: 16, paddingVertical: 16 },
  words: { borderRadius: 8, padding: 12, marginVertical: 16, flexDirection: "row", flexWrap: "wrap" },
  word: { width: "50%", flexDirection: "row", alignItems: "baseline", paddingVertical: 4 },
  n: { width: 28, textAlign: "right", marginRight: 8, fontVariant: ["tabular-nums"] },
  w: { fontFamily: "monospace" },
  row: { flexDirection: "row", gap: 8, marginBottom: 8 },
  half: { flex: 1 },
});
