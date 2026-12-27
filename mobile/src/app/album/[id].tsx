import { useEffect, useMemo, useState } from "react";
import { startSlideshow } from "../../slideshowStart";
import { StyleSheet, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Appbar, Button, Dialog, Menu, Portal, Text } from "react-native-paper";
import { Gallery } from "../../Gallery";
import { Icon } from "../../icons";
import { refreshLibrary, useLibrary } from "../../libraryStore";
import { refreshAlbums, useAlbums } from "../../albumsStore";
import { deleteAlbum, isAlbumId, removeFromAlbum, renameAlbum } from "../../albums";
import { NameDialog } from "../albums";
import { Problem, useAppTheme } from "../../ui";
import { text } from "../../tokens";
import { busyIcon } from "../../Loader";
import { t, tn } from "../../i18n";
import { refreshShareItems, refreshShares, useShareItems, useShares } from "../../sharesStore";
import { renameShare, stopSharing } from "../../shares";
import { ShareAddDialog } from "../../ShareAddDialog";
import { sharingAllowed } from "../../sigkey";
import { useSession } from "../../session";
import type { Item } from "../../library";

/** One album: the same timeline, only its photos; Remove from album, rename and delete (the photos stay). */
export default function AlbumScreen() {
  const th = useAppTheme();
  const { id: param } = useLocalSearchParams<{ id: string }>();
  // from a link, the id can be anything: only a well-formed one is looked up (else: not found)
  const id = isAlbumId(param) ? param : "";
  const { albums, error: albumsError, loading: albumsLoading } = useAlbums();
  const { items, error, loading } = useLibrary();
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  // shared (docs/SHARING.md section 3.5): the album's share, its photos, and what of the album isn't in it yet
  const { me } = useSession();
  const { shares } = useShares();
  const { items: shareLists } = useShareItems();
  const share = shares?.find((x) => x.id === id && x.state === "owner");
  useEffect(() => { if (share?.key && !share.problem) refreshShareItems(share.id).catch(() => {}); }, [share?.id, share?.epoch]);
  const [adding, setAdding] = useState<Item[] | null>(null);
  const remove = async () => {
    setDeleteBusy(true); setDeleteError(undefined);
    try {
      // a shared album: first the share (members lose it; their photos stay theirs), then the album
      if (share) await stopSharing(id);
      await deleteAlbum(id);
      refreshShares().catch(() => {});
      await refreshAlbums();
      setDeleting(false);
      router.back();
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : t("Couldn't delete the album."));
    } finally {
      setDeleteBusy(false);
    }
  };
  useEffect(() => { if (!albums) refreshAlbums(); if (!items) refreshLibrary(); if (me && "sig_pubkey" in me) refreshShares().catch(() => {}); }, []);
  const album = id ? albums?.find((a) => a.id === id) : undefined;
  // deleted meanwhile (on another device), or not an album id at all: said so, instead of the loading badge for ever
  const gone = !id || (!!albums && !album);
  const shown = useMemo(() => {
    if (gone && items) return [];
    if (!album || !items) return null;
    const ids = new Set(album.itemIds);
    return items.filter((i) => ids.has(i.id));
  }, [album, items, gone]);
  const sharedIds = useMemo(() => new Set((share ? shareLists.get(share.id) ?? [] : []).map((i) => i.id)), [share, shareLists]);
  const notShared = share && shareLists.get(share.id) ? (shown ?? []).filter((i) => !sharedIds.has(i.id)) : [];
  const others = share ? (shareLists.get(share.id) ?? []).filter((i) => !i.share?.own).length : 0;

  return (
    <View style={{ flex: 1 }}>
      <Gallery
        items={shown} error={error ?? albumsError} loading={loading || albumsLoading} album={id || undefined}
        onRefresh={() => { refreshAlbums(); refreshLibrary(); }}
        header={
          <Appbar.Header style={{ backgroundColor: th.colors.background }}>
            <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
            <Appbar.Content title={album?.name ?? ""} titleStyle={text.page} />
            {shown?.length ? <Appbar.Action icon="slideshow" accessibilityLabel={t("Slideshow")} onPress={() => startSlideshow(shown)} /> : null}
            {share ? <Appbar.Action icon="users" accessibilityLabel={t("People and links")} onPress={() => router.push({ pathname: "/shared/people", params: { id } })} /> : null}
            {album && (
              <Menu visible={menu} onDismiss={() => setMenu(false)} anchor={<Appbar.Action icon="more" accessibilityLabel={t("Album options")} onPress={() => setMenu(true)} />}>
                {share || sharingAllowed(me) ? <Menu.Item leadingIcon="users" title={share ? t("People and links") : t("Share album")} onPress={() => { setMenu(false); router.push({ pathname: "/shared/people", params: { id } }); }} /> : null}
                <Menu.Item leadingIcon="edit" title={t("Rename")} onPress={() => { setMenu(false); setRenaming(true); }} />
                <Menu.Item leadingIcon="trash" title={t("Delete album")} onPress={() => { setMenu(false); setDeleteError(undefined); setDeleting(true); }} />
              </Menu>
            )}
          </Appbar.Header>
        }
        top={share ? (
          <View style={{ paddingHorizontal: 12, paddingTop: 8, gap: 4 }}>
            <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>
              {tn(share.members.filter((m) => m.state !== "left").length, "Shared with {n} person.", "Shared with {n} people.")}
              {others ? " " + tn(others, "{n} photo from members.", "{n} photos from members.") : ""}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginLeft: -12 }}>
              <Button compact onPress={() => router.push({ pathname: "/shared/[id]", params: { id } })}>{t("See the shared album")}</Button>
              {notShared.length && share.canAdd ? <Button compact onPress={() => setAdding(notShared)}>{tn(notShared.length, "Share {n} new photo", "Share {n} new photos")}</Button> : null}
            </View>
          </View>
        ) : undefined}
        empty={
          <View style={st.empty}>
            <Icon name="albums" size={32} color={th.colors.onSurfaceVariant} />
            <Text variant="bodyMedium" style={{ textAlign: "center", color: th.colors.onSurfaceVariant, marginTop: 12, maxWidth: 300 }}>
              {gone ? t("This album isn't there anymore. It may have been deleted on another device.") : t("This album is empty. In Photos, long-press photos and tap Add to album.")}
            </Text>
          </View>
        }
        extraAction={{
          icon: "minus", label: t("Remove"),
          run: async (ids) => { await removeFromAlbum(id, ids); await refreshAlbums(); return album?.name ? tn(ids.length, "Removed {n} item from {album}. Still in Photos.", "Removed {n} items from {album}. Still in Photos.", { album: album.name }) : tn(ids.length, "Removed {n} item from the album. Still in Photos.", "Removed {n} items from the album. Still in Photos."); },
        }}
      />
      <Portal>
        <NameDialog visible={renaming} title={t("Rename album")} action={t("Rename")} initial={album?.name ?? ""} onDismiss={() => setRenaming(false)}
          onSubmit={async (name) => { const n = await renameAlbum(id, name); if (share) await renameShare(id, n); await refreshAlbums(); if (share) refreshShares().catch(() => {}); setRenaming(false); }} />
        <ShareAddDialog visible={!!adding} share={share ?? null} items={adding ?? []} inShare={sharedIds} onDismiss={() => setAdding(null)}
          onDone={() => { setAdding(null); if (share) refreshShareItems(share.id).catch(() => {}); }} />
        <Dialog visible={deleting} onDismiss={() => setDeleting(false)}>
          <Dialog.Title>{t("Delete this album?")}</Dialog.Title>
          <Dialog.Content>
            <Problem>{deleteError}</Problem>
            <Text variant="bodyMedium">{tn(shown?.length ?? 0, "Its {n} item stays in Photos.", "Its {n} items stay in Photos.")}</Text>
            {share ? <Text variant="bodyMedium" style={{ marginTop: 8 }}>{t("Members will lose this album. Their photos stay in their libraries. Links stop working.")}</Text> : null}
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setDeleting(false)}>{t("Cancel")}</Button>
            <Button onPress={remove} icon={deleteBusy ? busyIcon : undefined} disabled={deleteBusy}>{t("Delete album")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}

const st = StyleSheet.create({
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, minHeight: 400 },
});
