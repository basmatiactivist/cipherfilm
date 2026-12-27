// The add dialog for a shared album (docs/SHARING.md section 3.6): "Include places" (off by default, remembered on this
// phone), what that means for the originals, and for videos with a place a switch in the same dialog (as in the link
// dialog). Then the rows go up.
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { Button, ProgressBar, Text } from "react-native-paper";
import { Dialog, Problem, SwitchItem, useAppTheme } from "./ui";
import { busyIcon } from "./Loader";
import type { Item } from "./library";
import type { Share } from "./shares";
import { addRowsWithAlbum, includePlacesPref, KeyRenewing, planAdd, setIncludePlacesPref } from "./shareAdd";
import { t, tn } from "./i18n";

/** The words of the plan: what is withheld, what is left out. */
export function planLines(p: { withheld: number; skipped: number }): string[] {
  const out: string[] = [];
  if (p.withheld) out.push(tn(p.withheld, "{n} photo may hold a place in its file, so members get a smaller copy.", "{n} photos may hold a place in their files, so members get smaller copies."));
  if (p.skipped) out.push(tn(p.skipped, "{n} item can't be added (not yours, in the locked folder, or already in the album).", "{n} items can't be added (not yours, in the locked folder, or already in the album)."));
  return out;
}

/** The switch for videos whose file may say where they were filmed (off: left out), in both add and link dialogs. */
export function VideoPlaceSwitch({ count, value, onValueChange, disabled }: { count: number; value: boolean; onValueChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <SwitchItem title={tn(count, "Share the video that may hold a place anyway", "Share the {n} videos that may hold a place anyway")}
      description={tn(count, "Its file may say where it was filmed. Off: left out.", "Their files may say where they were filmed. Off: left out.")}
      value={value} onValueChange={onValueChange} disabled={disabled} style={{ paddingHorizontal: 0 }} />
  );
}

/** "Include places": off by default, remembered on this phone. */
export const placesDescription = () => t("Off: places stay private; photos that may hold one are shared as a smaller copy.");

export function ShareAddDialog({ share, items, inShare, visible, onDismiss, onDone, run }: {
  share: Share | null; items: Item[]; inShare?: Set<string>; visible: boolean; onDismiss: () => void;
  onDone: (message: string) => void;
  /** where the rows go (default: the share, and for the owner's own album the album too); a share being made passes its own */
  run?: (rows: { item: Item; orig: 0 | 1 }[], includePlaces: boolean, onProgress: (d: number, n: number) => void) => Promise<number>;
}) {
  const th = useAppTheme();
  const [places, setPlaces] = useState(includePlacesPref());
  const [videos, setVideos] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => { if (visible) { setPlaces(includePlacesPref()); setVideos(false); setBusy(null); setError(undefined); } }, [visible]);
  const plan = useMemo(() => planAdd(items, places, () => true, inShare), [items, places, inShare]);

  const go = async () => {
    if (!share && !run) return;
    setBusy(0); setError(undefined);
    try {
      const rows = [...plan.rows, ...(videos ? plan.ask.map((item) => ({ item, orig: 1 as const })) : [])];
      const progress = (d: number, n: number) => setBusy(n ? d / n : 0);
      const n = rows.length ? (run ? await run(rows, places, progress) : await addRowsWithAlbum(share!, rows, places, progress)) : 0;
      onDone(tn(n, "Added {n} item to the shared album.", "Added {n} items to the shared album."));
    } catch (e) {
      if (e instanceof KeyRenewing) { onDone(e.message); return; } // a wait for the album's new key, not a failure
      setError(e instanceof Error ? e.message : t("That didn't work."));
      setBusy(null);
    }
  };
  const count = plan.rows.length + (videos ? plan.ask.length : 0);

  return (
    <Dialog visible={visible} onDismiss={busy === null ? onDismiss : undefined} dismissable={busy === null}>
      <Dialog.Title>{tn(count, "Add {n} item?", "Add {n} items?")}</Dialog.Title>
      <Dialog.Content>
        <Problem>{error}</Problem>
        <Text variant="bodyMedium" style={{ marginBottom: 8 }}>{t("Everyone in the album sees what you add.")}</Text>
        <SwitchItem title={t("Include places")} description={placesDescription()}
          value={places} onValueChange={(v) => { setPlaces(v); setIncludePlacesPref(v); }} disabled={busy !== null} style={{ paddingHorizontal: 0 }} />
        {planLines(plan).map((l) => <Text key={l} variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 6 }}>{l}</Text>)}
        {plan.ask.length ? <VideoPlaceSwitch count={plan.ask.length} value={videos} onValueChange={setVideos} disabled={busy !== null} /> : null}
        {busy !== null ? <View style={{ marginTop: 16 }}><ProgressBar progress={busy} indeterminate={!busy} color={th.colors.primary} style={{ height: 5, borderRadius: 3 }} /></View> : null}
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={onDismiss} disabled={busy !== null}>{t("Cancel")}</Button>
        <Button onPress={go} disabled={busy !== null || !count} icon={busy !== null ? busyIcon : undefined}>{t("Add")}</Button>
      </Dialog.Actions>
    </Dialog>
  );
}
