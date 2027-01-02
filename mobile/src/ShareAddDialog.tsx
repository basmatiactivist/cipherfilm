// The add dialog for a shared album (docs/SHARING.md sections 3.4 and 3.6): the photos, each shown and all selected
// (a tap leaves one out: the list may come from the server's album list, which isn't authenticated), "Include places"
// (off by default, remembered on this phone), what that means for the originals, and for videos with a place a switch
// in the same dialog (as in the link dialog). Then the rows of the selected photos go up.
import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, useWindowDimensions, View } from "react-native";
import { Button, ProgressBar, Text } from "react-native-paper";
import { Dialog, Problem, SwitchItem, useAppTheme } from "./ui";
import { busyIcon } from "./Loader";
import type { Item } from "./library";
import type { Share } from "./shares";
import { addable, addRowsWithAlbum, keepPicked, includePlacesPref, KeyRenewing, planAdd, setIncludePlacesPref } from "./shareAdd";
import { Tile } from "./Tile";
import { locale, t, tn } from "./i18n";
import { errText } from "./errText";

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

const COLS = 4;
const GAP = 4;

/** The photos about to go in, as thumbnails: all selected at first, a tap leaves one out or takes it back. */
export function PickGrid({ items, picked, onPicked, disabled }: { items: Item[]; picked: Set<string>; onPicked: (s: Set<string>) => void; disabled?: boolean }) {
  const th = useAppTheme();
  const { width, height } = useWindowDimensions();
  // the dialog is the window less its margins (Paper: 24 each side) and its content's padding (24 each side)
  const size = Math.floor((Math.min(width - 48, 560) - 48 - GAP * (COLS - 1)) / COLS);
  const all = picked.size === items.length;
  const toggle = (it: Item) => { if (disabled) return; const n = new Set(picked); n.has(it.id) ? n.delete(it.id) : n.add(it.id); onPicked(n); };
  return (
    <View style={{ marginBottom: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
        <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, flexShrink: 1 }}>
          {all ? tn(items.length, "{n} photo selected. Tap one to leave it out.", "All {n} photos selected. Tap one to leave it out.") : t("{picked} of {n} selected", { picked: picked.size.toLocaleString(locale()), n: items.length.toLocaleString(locale()) })}
        </Text>
        <Button compact disabled={disabled} onPress={() => onPicked(all ? new Set() : new Set(items.map((i) => i.id)))}>{all ? t("Select none") : t("Select all")}</Button>
      </View>
      <FlatList data={items} keyExtractor={(i) => i.id} numColumns={COLS} style={{ maxHeight: Math.max(size + GAP, Math.round(height * 0.32)) }}
        columnWrapperStyle={{ gap: GAP }} contentContainerStyle={{ gap: GAP }} nestedScrollEnabled
        accessibilityLabel={t("Photos to add")}
        renderItem={({ item }) => <Tile item={item} size={size} selecting selected={picked.has(item.id)} onPress={toggle} onLongPress={toggle} />} />
    </View>
  );
}

/** PickGrid's state: the addable photos of `items`, all selected when the dialog opens (ShareAddDialog's `visible`);
 *  a later change of the list keeps what the person left out, and photos new to it start unselected (keepPicked). */
export function usePicked(items: Item[], inShare?: Set<string>) {
  const choosable = useMemo(() => items.filter((i) => addable(i, inShare)), [items, inShare]);
  const ids = choosable.map((i) => i.id).join(",");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(choosable.map((i) => i.id)));
  const first = useRef(ids);
  useEffect(() => { if (first.current !== ids) { first.current = ids; setPicked((prev) => keepPicked(prev, choosable.map((i) => i.id))); } }, [ids]);
  const chosen = useMemo(() => choosable.filter((i) => picked.has(i.id)), [choosable, picked]);
  return { choosable, picked, setPicked, chosen };
}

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
  const { choosable, picked, setPicked, chosen } = usePicked(items, inShare);
  useEffect(() => { if (visible) { setPlaces(includePlacesPref()); setVideos(false); setBusy(null); setError(undefined); setPicked(new Set(choosable.map((i) => i.id))); } }, [visible]);
  // only the photos still selected are planned and added; what can't go in at all is counted from the whole list
  const plan = useMemo(() => ({ ...planAdd(chosen, places, () => true, inShare), skipped: items.length - choosable.length }), [chosen, choosable, items, places, inShare]);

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
      setError(errText(e));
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
        {choosable.length ? <PickGrid items={choosable} picked={picked} onPicked={setPicked} disabled={busy !== null} /> : null}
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
