// The dialogs to block a person and to report one (or the album) to the administrators of this server. The calls are in safety.ts.
import { useEffect, useRef, useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { Button, RadioButton, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Dialog, Field, Problem, SwitchItem, Title, useAppTheme } from "./ui";
import { busyIcon } from "./Loader";
import { t } from "./i18n";
import { block, cleanReportText, reasonLabel, report, REPORT_REASONS, REPORT_TEXT_MAX, type ReportReason } from "./safety";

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
 *  blocked too. shareId: the album the report is about; commentId: their comment in it. */
export function ReportDialog({ person, shareId, commentId, onDismiss, onSent }: {
  person: { userId: string; email: string } | null; shareId?: string; commentId?: string; onDismiss: () => void; onSent: (blocked: boolean) => void;
}) {
  const th = useAppTheme();
  const [reason, setReason] = useState<ReportReason | "">("");
  const [note, setNote] = useState("");
  const [alsoBlock, setAlsoBlock] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { setReason(""); setNote(""); setAlsoBlock(false); setBusy(false); setError(undefined); }, [person?.userId, commentId]);
  const send = async () => {
    if (!person || !reason) return;
    setBusy(true); setError(undefined);
    try {
      await report({ userId: person.userId, shareId, commentId, reason, text: cleanReportText(note) });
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
            {commentId
              ? t("Your report goes to the administrators of this server: your e-mail, theirs, this album, which comment it is, the reason and your note. The comment stays encrypted; the administrators can't read it.")
              : t("Your report goes to the administrators of this server: your e-mail, theirs, this album, the reason and your note. Photos stay encrypted; the administrators can't see them.")}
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
