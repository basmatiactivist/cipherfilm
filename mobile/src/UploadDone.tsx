// When uploads started in the app are done and the upload screen isn't open (uploadJobs.ts): this dialog, once the app
// is in front and unlocked. It comes at once when the app is on screen, else at the next return (the notification's tap
// opens the app). The originals stay on the phone unless the person taps Remove from phone here, and then Android asks
// again (its own confirmation); failed files always stay.
import { useState } from "react";
import { Button, Portal, Text } from "react-native-paper";
import { Dialog, useAppTheme } from "./ui";
import { useSession } from "./session";
import { galleryWhy } from "./freeSpaceOffer";
import { dismissUploads, removable, removeFromPhone, retryFailed, useUploadJobs } from "./uploadJobs";
import { t } from "./i18n";

export function UploadDone() {
  const th = useAppTheme();
  const { phase } = useSession();
  const job = useUploadJobs();
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const open = phase === "unlocked" && !!job?.finished && !job.seen;
  if (!job) return null;
  const all = job.files;
  const done = all.filter((f) => f.state === "done").length;
  const failed = all.filter((f) => f.state === "error").length;
  const deletable = removable(job);
  const close = () => { setNote(undefined); dismissUploads(); };
  const remove = async () => {
    setBusy(true);
    try { setNote(await removeFromPhone()); } finally { setBusy(false); }
  };
  const retry = () => { setNote(undefined); retryFailed(); };
  return (
    <Portal>
      <Dialog visible={open} onDismiss={close}>
        <Dialog.Title>{failed ? t("Some didn't upload") : t("Uploaded")}</Dialog.Title>
        <Dialog.Content>
          <Text variant="bodyMedium">
            {failed ? t("{done} of {n} uploaded, {failed} failed.", { done, n: all.length, failed }) : t("{done} of {n} uploaded.", { done, n: all.length })}
          </Text>
          {note ? <Text variant="bodyMedium" style={{ marginTop: 12 }}>{note}</Text>
            : deletable.length ? <Text variant="bodySmall" style={{ marginTop: 12, color: th.colors.onSurfaceVariant }}>{galleryWhy()}</Text> : null}
        </Dialog.Content>
        <Dialog.Actions>
          {failed ? <Button onPress={retry}>{t("Try again")}</Button> : null}
          {deletable.length ? <Button onPress={remove} disabled={busy}>{t("Remove from phone")}</Button> : null}
          <Button onPress={close}>{t("Done")}</Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  );
}
