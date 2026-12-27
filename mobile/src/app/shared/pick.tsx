import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Appbar, Portal, Text } from "react-native-paper";
import { mainGrid } from "@edit/folders";
import { Gallery } from "../../Gallery";
import { refreshLibrary, useLibrary } from "../../libraryStore";
import { refreshShareItems, shareItemsNow, useShares } from "../../sharesStore";
import { ShareAddDialog } from "../../ShareAddDialog";
import { useAppTheme } from "../../ui";
import { text } from "../../tokens";
import { t } from "../../i18n";
import type { Item } from "../../library";

/** "Add photos › From your library": tap to pick own photos, then the add dialog (places, originals). */
export default function PickForShare() {
  const th = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { shares } = useShares();
  const sh = shares?.find((s) => s.id === id);
  const { items, error, loading } = useLibrary();
  const [adding, setAdding] = useState<Item[] | null>(null);
  useEffect(() => { if (!items) refreshLibrary(); if (sh && !shareItemsNow(sh.id)) refreshShareItems(sh.id).catch(() => {}); }, []);
  const inShare = useMemo(() => new Set((sh ? shareItemsNow(sh.id) ?? [] : []).map((i) => i.id)), [sh, adding]);
  // what isn't in the album yet, of the photos grid (not the archive, never the locked folder)
  const shown = useMemo(() => (items ? mainGrid(items).filter((i) => !i.broken && !inShare.has(i.id)) : null), [items, inShare]);
  return (
    <View style={{ flex: 1 }}>
      <Gallery
        items={sh?.canAdd ? shown : []} error={error} loading={loading} onRefresh={() => refreshLibrary()}
        header={
          <Appbar.Header style={{ backgroundColor: th.colors.background }}>
            <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
            <Appbar.Content title={t("Pick photos")} titleStyle={text.page} />
          </Appbar.Header>
        }
        top={<Text variant="bodySmall" style={{ paddingHorizontal: 12, paddingTop: 8, color: th.colors.onSurfaceVariant }}>{t("Tap the photos to add to {album}.", { album: sh?.name ?? "" })}</Text>}
        empty={<Text variant="bodyMedium" style={{ textAlign: "center", padding: 32, color: th.colors.onSurfaceVariant }}>{sh?.canAdd ? t("Everything in your library is in this album already.") : t("You can only view this album.")}</Text>}
        actions={[{
          icon: "plus", label: t("Add"),
          run: async (ids) => { const set = new Set(ids); setAdding((shown ?? []).filter((i) => set.has(i.id))); },
        }]}
      />
      <Portal>
        <ShareAddDialog visible={!!adding} share={sh ?? null} items={adding ?? []} inShare={inShare} onDismiss={() => setAdding(null)}
          onDone={() => { setAdding(null); if (sh) refreshShareItems(sh.id).catch(() => {}); router.back(); }} />
      </Portal>
    </View>
  );
}
