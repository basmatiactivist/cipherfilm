// The sharing rules screen (shown before the first share, invitation accepted or link: "I agree" or "Not now", which
// cancels what needed it), and the dialogs to block a person and to report one (or the album) to the administrators
// of this server. The calls are in safety.ts.
import { useEffect, useRef, useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { Button, RadioButton, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Dialog, Field, Problem, SwitchItem, Title, useAppTheme } from "./ui";
import { busyIcon } from "./Loader";
import { t } from "./i18n";
import { block, cleanReportText, reasonLabel, report, REPORT_REASONS, REPORT_TEXT_MAX, rulesLines, setRulesAsker, type ReportReason } from "./safety";

/** Mounted once at the root (app/_layout.tsx): the rules, when an action asks for them. */
export function SharingRulesHost() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const waiting = useRef<((ok: boolean) => void)[]>([]);
  useEffect(() => {
    setRulesAsker(() => new Promise<boolean>((resolve) => { waiting.current.push(resolve); setOpen(true); }));
    return () => setRulesAsker(null);
  }, []);
  const answer = (ok: boolean) => {
    const w = waiting.current; waiting.current = [];
    setOpen(false);
    w.forEach((f) => f(ok));
  };
  return (
    <Modal visible={open} animationType="fade" onRequestClose={() => answer(false)} statusBarTranslucent navigationBarTranslucent>
      <View style={{ flex: 1, backgroundColor: th.colors.background, paddingTop: inset.top, paddingBottom: inset.bottom }}>
        <ScrollView contentContainerStyle={{ padding: 24, flexGrow: 1, justifyContent: "center" }}>
          <View style={{ width: "100%", maxWidth: 440, alignSelf: "center" }}>
            <Title>{t("Before you share")}</Title>
            {rulesLines().map((l) => (
              <View key={l} style={{ flexDirection: "row", gap: 10, marginTop: 12 }}>
                <Text variant="bodyLarge" style={{ color: th.colors.onSurfaceVariant }}>{"·"}</Text>
                <Text variant="bodyLarge" style={{ flex: 1 }}>{l}</Text>
              </View>
            ))}
            <View style={{ flexDirection: "row", gap: 12, marginTop: 32 }}>
              <Button mode="outlined" onPress={() => answer(false)} style={{ flex: 1 }}>{t("Not now")}</Button>
              <Button mode="contained" onPress={() => answer(true)} style={{ flex: 1 }}>{t("I agree")}</Button>
            </View>
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

/** "Block {email}?" with what it does and doesn't do; onBlocked after the server took it. */
export function BlockDialog({ person, onDismiss, onBlocked }: { person: { userId: string; email: string } | null; onDismiss: () => void; onBlocked: () => void }) {
  const th = useAppTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { setBusy(false); setError(undefined); }, [person?.userId]);
  const go = async () => {
    if (!person) return;
    setBusy(true); setError(undefined);
    try { await block(person.userId); onBlocked(); }
    catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  return (
    <Dialog visible={!!person} onDismiss={busy ? undefined : onDismiss} dismissable={!busy}>
      <Dialog.Title>{t("Block this person?")}</Dialog.Title>
      <Dialog.Content>
        <Problem>{error}</Problem>
        <Text variant="bodyMedium">{t("Block {email}? They won't be told. Their invitations won't reach you, and you won't get notices from them. Albums you're both in stay as they are: you still see what they add.", { email: person?.email ?? "" })}</Text>
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={onDismiss} disabled={busy}>{t("Cancel")}</Button>
        <Button textColor={th.colors.error} onPress={go} disabled={busy} icon={busy ? busyIcon : undefined}>{t("Block")}</Button>
      </Dialog.Actions>
    </Dialog>
  );
}

/** "Report…": a reason (none chosen at first), an optional note, and "Also block". onSent says whether they were
 *  blocked too. shareId: the album the report is about. */
export function ReportDialog({ person, shareId, onDismiss, onSent }: {
  person: { userId: string; email: string } | null; shareId?: string; onDismiss: () => void; onSent: (blocked: boolean) => void;
}) {
  const th = useAppTheme();
  const [reason, setReason] = useState<ReportReason | "">("");
  const [note, setNote] = useState("");
  const [alsoBlock, setAlsoBlock] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { setReason(""); setNote(""); setAlsoBlock(false); setBusy(false); setError(undefined); }, [person?.userId]);
  const send = async () => {
    if (!person || !reason) return;
    setBusy(true); setError(undefined);
    try {
      await report({ userId: person.userId, shareId, reason, text: cleanReportText(note) });
      let blocked = false;
      if (alsoBlock) { try { await block(person.userId); blocked = true; } catch { /* the report went out; blocking can be done again */ } }
      onSent(blocked);
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const email = person?.email ?? "";
  return (
    <Dialog visible={!!person} onDismiss={busy ? undefined : onDismiss} dismissable={!busy} style={{ maxHeight: "85%" }}>
      <Dialog.Title>{t("Report {email}", { email })}</Dialog.Title>
      <Dialog.ScrollArea style={{ paddingHorizontal: 24 }}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 8 }}>
            {t("Your report goes to the administrators of this server: your e-mail, theirs, this album, the reason and your note. Photos stay encrypted; the administrators can't see them.")}
          </Text>
          <Problem>{error}</Problem>
          <Text variant="labelLarge" style={{ marginTop: 16 }}>{t("Reason")}</Text>
          <RadioButton.Group onValueChange={(v) => setReason(v as ReportReason)} value={reason}>
            {REPORT_REASONS.map((r) => <RadioButton.Item key={r} label={reasonLabel(r)} value={r} position="leading" labelStyle={{ textAlign: "left" }} style={{ paddingVertical: 2 }} disabled={busy} />)}
          </RadioButton.Group>
          <Field label={t("Anything to add (optional)")} value={note} onChangeText={setNote} multiline maxLength={REPORT_TEXT_MAX} style={{ marginTop: 8 }} />
          <SwitchItem title={t("Also block {email}", { email })} value={alsoBlock} onValueChange={setAlsoBlock} disabled={busy} style={{ paddingHorizontal: 0 }} />
        </ScrollView>
      </Dialog.ScrollArea>
      <Dialog.Actions>
        <Button onPress={onDismiss} disabled={busy}>{t("Cancel")}</Button>
        <Button onPress={send} disabled={busy || !reason} icon={busy ? busyIcon : undefined}>{t("Send")}</Button>
      </Dialog.Actions>
    </Dialog>
  );
}

/** The note after a report went out. */
export const reportSentNote = (blocked: boolean, email: string) =>
  blocked ? t("Sent to the administrators of this server. You blocked {email}.", { email }) : t("Sent to the administrators of this server.");
