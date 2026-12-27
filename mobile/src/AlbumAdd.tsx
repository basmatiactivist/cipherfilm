// "Add to album", the same in the grid's selection and the photo viewer: the picker (own albums, those shared with
// this account, a new one) and the path each takes (shareTargets.ts albumAddPath). A shared album asks first, in the
// add dialog (places, originals), and nothing is added before that answer: Cancel leaves everything as it was.
import { useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, List, TextInput } from "react-native-paper";
import { Dialog, Problem, useAppTheme } from "./ui";
import { Icon } from "./icons";
import { Loading } from "./Loader";
import { addToAlbum, createAlbum, loadAlbums, type Album } from "./albums";
import { refreshAlbums } from "./albumsStore";
import { libraryItems } from "./libraryStore";
import { ensureShares, refreshShareItems, shareItemsNow } from "./sharesStore";
import { addRowsWithAlbum } from "./shareAdd";
import { albumAddPath } from "./shareTargets";
import { ShareAddDialog } from "./ShareAddDialog";
import type { Share } from "./shares";
import type { Item } from "./library";
import { radius } from "./tokens";
import { t, tn } from "./i18n";

export function AlbumPicker({ visible, onDismiss, onPick }: { visible: boolean; onDismiss: () => void; onPick: (a: Album, share?: Share) => void }) {
  const th = useAppTheme();
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [shares, setShares] = useState<Share[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible) return;
    setAlbums(null); setName(""); setError(undefined);
    loadAlbums().then((a) => setAlbums(a.filter((x) => !x.broken).sort((x, y) => x.name.localeCompare(y.name))), (e) => setError((e as Error).message));
    // the shared albums this account may add to (its own are among its albums above)
    ensureShares().then((l) => setShares(l), () => setShares([]));
  }, [visible]);
  const sharedOf = (id: string) => shares.find((x) => x.id === id && x.state === "owner" && !x.problem);
  const others = shares.filter((x) => x.kind === "album" && x.state === "joined" && x.canAdd && !x.problem);
  // what the album shows: never locked items (nor what is in the trash), though the album still holds them
  const live = useMemo(() => new Set(libraryItems().map((i) => i.id)), [albums]);
  const shownCount = (a: Album) => a.itemIds.filter((id) => live.has(id)).length;
  const create = async () => {
    try { onPick(await createAlbum(name)); } catch (e) { setError((e as Error).message); }
  };
  return (
    <Dialog visible={visible} onDismiss={onDismiss} style={{ maxHeight: "80%" }}>
      <Dialog.Title>{t("Add to album")}</Dialog.Title>
      <Dialog.ScrollArea style={{ paddingHorizontal: 0 }}>
        <ScrollView keyboardShouldPersistTaps="handled">
          {error ? <View style={{ paddingHorizontal: 24 }}><Problem>{error}</Problem></View> : null}
          {!albums && !error ? <Loading inline label={t("Loading albums…")} style={{ margin: 24 }} /> : null}
          {albums?.map((a) => {
            const sh = sharedOf(a.id);
            return (
              <List.Item key={a.id} title={a.name} description={tn(shownCount(a), "{n} item", "{n} items") + (sh ? ` · ${t("Shared")}` : "")} onPress={() => onPick(a, sh)}
                left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name={sh ? "users" : "folderPlus"} color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            );
          })}
          {albums && others.length ? <List.Subheader>{t("Shared with you")}</List.Subheader> : null}
          {albums ? others.map((x) => (
            <List.Item key={x.id} title={x.name} description={t("From {email}", { email: x.ownerEmail })} onPress={() => onPick({ id: x.id, name: x.name, itemIds: [] }, x)}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="users" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
          )) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingHorizontal: 24, paddingVertical: 12 }}>
            <TextInput mode="outlined" outlineStyle={{ borderRadius: radius.control }} dense label={t("New album")} value={name} onChangeText={setName} style={{ flexGrow: 1, flexBasis: 180 }} onSubmitEditing={() => name.trim() && create()} />
            <Button mode="contained" onPress={create} disabled={!name.trim()}>{t("Create")}</Button>
          </View>
        </ScrollView>
      </Dialog.ScrollArea>
      <Dialog.Actions><Button onPress={onDismiss}>{t("Cancel")}</Button></Dialog.Actions>
    </Dialog>
  );
}

/** Add to album for `items`: open() shows the picker; the result is said through onNote, and onDone runs once
 *  something was added (the grid ends its selection then). */
export function useAddToAlbum({ onNote, onDone }: { onNote: (m: string) => void; onDone?: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [asking, setAsking] = useState<{ share: Share; inShare: Set<string>; album: boolean } | null>(null);
  const done = (m: string) => { onNote(m); refreshAlbums(); onDone?.(); };

  const pick = async (a: Album, sh?: Share) => {
    setPicking(false);
    const list = items ?? [];
    const ids = list.map((i) => i.id);
    const path = albumAddPath(sh);
    try {
      if (path === "album") {
        await addToAlbum(a.id, ids);
        done(tn(ids.length, "Added {n} item to {album}.", "Added {n} items to {album}.", { album: a.name }));
        return;
      }
      const inside = shareItemsNow(sh!.id) ?? await refreshShareItems(sh!.id).catch(() => null);
      const inShare = new Set((inside ?? []).map((i) => i.id));
      // everything is in the shared album already: nothing to ask (the owner's album takes them if it hadn't)
      if (list.every((i) => inShare.has(i.id))) {
        if (path === "both") await addToAlbum(a.id, ids);
        done(tn(ids.length, "It's in “{name}” already.", "They're in “{name}” already.", { name: a.name }));
        return;
      }
      setAsking({ share: sh!, inShare, album: path === "both" });
    } catch (e) {
      onNote(e instanceof Error ? e.message : t("That didn't work."));
    }
  };

  const element = (
    <>
      <AlbumPicker visible={picking} onDismiss={() => setPicking(false)} onPick={pick} />
      <ShareAddDialog visible={!!asking} share={asking?.share ?? null} items={items ?? []} inShare={asking?.inShare} onDismiss={() => setAsking(null)}
        // the owner's album: what was picked but already shared joins the album too (the dialog adds the rest)
        run={asking?.album ? (rows, places, progress) => addRowsWithAlbum(asking.share, rows, places, progress, (items ?? []).filter((i) => asking.inShare.has(i.id)).map((i) => i.id)) : undefined}
        onDone={(m) => { setAsking(null); done(m); }} />
    </>
  );
  return { open: (l: Item[]) => { setItems(l); setPicking(true); }, element };
}
