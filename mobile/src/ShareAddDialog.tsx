// The add dialog for a shared album (docs/SHARING.md section 3.6): "Include places" (off by default, remembered on this
// phone), what that means for the originals, and the question for videos with a place. Then the rows go up.
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { Button, ProgressBar, Text } from "react-native-paper";
import { Dialog, Problem, SwitchItem, useAppTheme } from "./ui";
import { busyIcon } from "./Loader";
import type { Item } from "./library";
import type { Share } from "./shares";
import { addRows, includePlacesPref, KeyRenewing, planAdd, setIncludePlacesPref } from "./shareAdd";
import { t, tn } from "./i18n";

/** The words of the plan: what is withheld, what is left out. */
export function planLines(p: { withheld: number; skipped: number }): string[] {
  const out: string[] = [];
  if (p.withheld) out.push(tn(p.withheld, "{n} photo is shared without its original file, since a place is or may be written in it. Members get a smaller copy.", "{n} photos are shared without their original file, since a place is or may be written in them. Members get a smaller copy."));
  if (p.skipped) out.push(tn(p.skipped, "{n} item can't be added (not yours, in the locked folder, or already in the album).", "{n} items can't be added (not yours, in the locked folder, or already in the album)."));
  return out;
}

export function ShareAddDialog({ share, items, inShare, visible, onDismiss, onDone, run }: {
  share: Share | null; items: Item[]; inShare?: Set<string>; visible: boolean; onDismiss: () => void;
  onDone: (message: string) => void;
  /** where the rows go (default: the share); the selection link's own flow passes its own */
  run?: (rows: { item: Item; orig: 0 | 1 }[], includePlaces: boolean, onProgress: (d: number, n: number) => void) => Promise<number>;
}) {
  const th = useAppTheme();
  const [places, setPlaces] = useState(includePlacesPref());
  const [step, setStep] = useState<"plan" | "ask">("plan");
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => { if (visible) { setPlaces(includePlacesPref()); setStep("plan"); setBusy(null); setError(undefined); } }, [visible]);
  const plan = useMemo(() => planAdd(items, places, () => true, inShare), [items, places, inShare]);

  const go = async (videos: boolean) => {
    if (!share && !run) return;
    setBusy(0); setError(undefined);
    try {
      const rows = [...plan.rows, ...(videos ? plan.ask.map((item) => ({ item, orig: 1 as const })) : [])];
      const progress = (d: number, n: number) => setBusy(n ? d / n : 0);
      const n = rows.length ? (run ? await run(rows, places, progress) : await addRows(share!, rows, places, progress)) : 0;
      onDone(tn(n, "Added {n} item to the shared album.", "Added {n} items to the shared album."));
    } catch (e) {
      if (e instanceof KeyRenewing) { onDone(e.message); return; } // a wait for the album's new key, not a failure
      setError(e instanceof Error ? e.message : t("That didn't work."));
      setBusy(null);
    }
  };
  const next = () => (plan.ask.length ? setStep("ask") : go(false));
  const count = plan.rows.length + plan.ask.length;

  return (
    <Dialog visible={visible} onDismiss={busy === null ? onDismiss : undefined} dismissable={busy === null}>
      <Dialog.Title>{step === "ask" ? tn(plan.ask.length, "A video that may hold a place", "{n} videos that may hold a place") : tn(count, "Add {n} item?", "Add {n} items?")}</Dialog.Title>
      <Dialog.Content>
        <Problem>{error}</Problem>
        {step === "plan" ? (
          <>
            <Text variant="bodyMedium" style={{ marginBottom: 8 }}>{t("Everyone in this album sees what you add. Your photos stay in your library.")}</Text>
            <SwitchItem title={t("Include places")} description={t("Members see where the photos were taken. Off: places stay private, and photos whose file holds or may hold a place are shared without their original file.")}
              value={places} onValueChange={(v) => { setPlaces(v); setIncludePlacesPref(v); }} disabled={busy !== null} style={{ paddingHorizontal: 0 }} />
            {planLines(plan).map((l) => <Text key={l} variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 6 }}>{l}</Text>)}
          </>
        ) : (
          <Text variant="bodyMedium">{tn(plan.ask.length, "This video's file may contain where it was filmed. Share it anyway, or leave it out?", "These {n} videos' files may contain where they were filmed. Share them anyway, or leave them out?")}</Text>
        )}
        {busy !== null ? <View style={{ marginTop: 16 }}><ProgressBar progress={busy} indeterminate={!busy} color={th.colors.primary} style={{ height: 5, borderRadius: 3 }} /></View> : null}
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={onDismiss} disabled={busy !== null}>{t("Cancel")}</Button>
        {step === "plan"
          ? <Button onPress={next} disabled={busy !== null || !count} icon={busy !== null ? busyIcon : undefined}>{t("Add")}</Button>
          : <>
            <Button onPress={() => go(false)} disabled={busy !== null}>{plan.ask.length === 1 ? t("Leave it out") : t("Leave them out")}</Button>
            <Button onPress={() => go(true)} disabled={busy !== null} icon={busy !== null ? busyIcon : undefined}>{t("Share anyway")}</Button>
          </>}
      </Dialog.Actions>
    </Dialog>
  );
}
