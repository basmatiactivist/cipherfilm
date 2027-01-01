import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, AppState, Easing, FlatList, Pressable, StatusBar, StyleSheet, useWindowDimensions, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Button, Dialog, IconButton, Menu, Portal, ProgressBar, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { type Item } from "../../library";
import { libraryItems, refreshLibrary, setFavorite, useLibrary, withoutLocked } from "../../libraryStore";
import { canEdit } from "../../edit";
import { folderOf, mainGrid, type Folder } from "@edit/folders";
import { movable, moveTo } from "../../moveFolder";
import { deleteForever, lockedFolderItems, mustLeaveFolder, useLockedFolder } from "../../lockedFolder";
import { viewerList } from "../../viewerList";
import { startSlideshow } from "../../slideshowStart";
import { withMotion } from "../../motionParts";
import { refreshAlbums, useAlbums } from "../../albumsStore";
import { api } from "../../api";
import N from "../../../modules/cf-native/src/CfNativeModule";
import { useAddToAlbum } from "../../AlbumAdd";
import { LinkDialog } from "../../LinkDialog";
import { ShareChoices, type ShareChoice } from "../../ShareFromViewer";
import { sharingAllowed } from "../../sigkey";
import { Icon, type IconName } from "../../icons";
import { prepareShare, saveItems } from "../../outbox";
import { keepable, keepShared, keptNote } from "../../keepShared";
import { refreshShareItems, shareById, shareItemsNow, useShareItems } from "../../sharesStore";
import { takeOut } from "../../shares";
import { heartsOf, refreshComments, setHeart, useCommentsStore } from "../../comments";
import { CommentsSheet } from "../../CommentsSheet";
import { useAppTheme } from "../../ui";
import { dark, motion, stage } from "../../tokens";
import { Loading, useReducedMotion } from "../../Loader";
import { hideSystemBars, largestInsets, type Insets } from "../../immersive";
import { locale, t, tn } from "../../i18n";
import { useSession } from "../../session";
import { errText } from "../../errText";
import { useProgressRun } from "../../useAction";
import { Page } from "../../viewer/Page";
import { Info } from "../../viewer/Info";


/** Full-screen viewer on black, swipe between photos; the info sheet shows what the encrypted metadata says. At the
 *  bottom the same actions as for a selection: Share, Add to album, Save to phone, Trash. A tap on the photo hides the
 *  bars, Android's too, for only the photo (as in the gallery app); another brings them back. */
export default function Viewer() {
  const th = useAppTheme();
  // shared: a shared album's id; swiping stays inside its photos (sharesStore.ts), the actions are those members have
  const { id, album, within, shared } = useLocalSearchParams<{ id: string; album?: string; within?: string; shared?: string }>();
  const inShared = !!shared;
  const shareNow = shared ? shareById(shared) : undefined;
  const { albums } = useAlbums();
  const { width, height } = useWindowDimensions();
  // the room the system bars take even while they are hidden, so nothing moves when they come and go
  const safe = useSafeAreaInsets();
  const kept = useRef<Insets>(safe);
  // turned: the bars are on other sides now, so the largest-seen insets start again from the current ones
  const turned = useRef(width > height);
  if (turned.current !== width > height) { turned.current = width > height; kept.current = safe; }
  kept.current = largestInsets(kept.current, safe);
  const inset = kept.current;
  // the locked folder: only its items, only while it is open (lockedFolder.ts); never the library's
  const inLocked = within === "locked";
  const { me } = useSession();
  // opened from an album: swiping stays inside it
  const [list, setList] = useState(() => {
    const all = (inShared ? withoutLocked(shareItemsNow(shared!) ?? []) : inLocked ? lockedFolderItems() : libraryItems()).filter((i) => !i.broken);
    if (inShared) return all;
    if (within) { // search results, a person or a memory: in that order
      const byId = new Map(all.map((i) => [i.id, i]));
      const l = viewerList().map((x) => byId.get(x)).filter((i): i is Item => !!i);
      if (l.length) return l;
    }
    const a = album ? albums?.find((x) => x.id === album) : undefined;
    if (!a) return inLocked || within ? all : mainGrid(all); // from the photos grid: what it shows (not the archive)
    const ids = new Set(a.itemIds);
    return all.filter((i) => ids.has(i.id));
  });
  const [start] = useState(() => Math.max(0, list.findIndex((i) => i.id === id)));
  // the library changed (an edit here or on another device): the pages show the items as they are now, in place
  const { items: libOpen } = useLibrary();
  const { open: lockedOpen, items: lockedNow } = useLockedFolder();
  const { items: sharedLists } = useShareItems();
  // a shared album: never the account's own locked photos (as the album's screen)
  const sharedNow = inShared ? sharedLists.get(shared!) ?? null : null;
  const sharedShown = useMemo(() => withoutLocked(sharedNow), [sharedNow, libOpen]);
  const libNow = inShared ? sharedShown : inLocked ? lockedNow : libOpen;
  // opened from the locked folder, which closed meanwhile: nothing of it stays on screen, back to the folder's check
  const folderGone = mustLeaveFolder(within, lockedOpen);
  useEffect(() => {
    if (!folderGone) return;
    setList([]);
    if (router.canGoBack()) router.back(); else router.replace("/");
  }, [folderGone]);
  useEffect(() => {
    if (!libNow) return;
    const byId = new Map(libNow.map((i) => [i.id, i]));
    setList((l) => { let diff = false; const n = l.map((i) => { const x = byId.get(i.id); if (x && x !== i) { diff = true; return x; } return i; }); return diff ? n : l; });
  }, [libNow]);
  const [index, setIndex] = useState(start);
  // the page width changes when the phone turns (or a window is resized): the pager is put back on the same photo,
  // instead of staying at the old offset between two photos
  const indexRef = useRef(index); indexRef.current = index;
  const lastWidth = useRef(width);
  useEffect(() => {
    if (lastWidth.current === width) return;
    lastWidth.current = width;
    requestAnimationFrame(() => pager.current?.scrollToIndex({ index: indexRef.current, animated: false }));
  }, [width]);
  const [info, setInfo] = useState(false);
  const [note, setNote] = useState<{ text: string; undo?: () => void } | null>(null);
  const { busy, run } = useProgressRun(setNote);
  const pager = useRef<FlatList<Item>>(null);
  const [zoomed, setZoomed] = useState(false);
  const current = list[Math.min(index, list.length - 1)];
  // the pages still loading (decrypting a photo, preparing a video): the badge in the corner is for the one on screen
  const [loads, setLoads] = useState<Record<string, boolean>>({});
  const onLoading = useCallback((item: string, on: boolean) => setLoads((m) => (!!m[item] === on ? m : { ...m, [item]: on })), []);
  const [barHeight, setBarHeight] = useState(0);

  // the bars: shown, or hidden for only the photo; swiping to the next photo keeps it so
  const [chrome, setChrome] = useState(true);
  const toggleChrome = useCallback(() => setChrome((c) => !c), []);
  const reduced = useReducedMotion();
  const shown = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (reduced) { shown.setValue(chrome ? 1 : 0); return; }
    const a = Animated.timing(shown, { toValue: chrome ? 1 : 0, duration: motion.fast, easing: Easing.out(Easing.cubic), useNativeDriver: true });
    a.start();
    return () => a.stop();
  }, [chrome, reduced]);
  // Android's bars go with them, only while the viewer is on top: a screen opened from it (a person, similar photos),
  // leaving it and locking (which replaces it) all bring them back
  const focused = useRef(false);
  const chromeNow = useRef(chrome);
  chromeNow.current = chrome;
  useFocusEffect(useCallback(() => {
    focused.current = true;
    if (!chromeNow.current) hideSystemBars(true);
    return () => { focused.current = false; hideSystemBars(false); };
  }, []));
  useEffect(() => { if (focused.current) hideSystemBars(!chrome); }, [chrome]);
  // back from the share sheet or another app: Android may have shown them again
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => { if (s === "active" && focused.current && !chromeNow.current) hideSystemBars(true); });
    return () => sub.remove();
  }, []);

  // an edited photo leaves the app as edited; its original from the details (Info)
  const share = async (original?: boolean) => {
    let ready: { send: () => Promise<boolean> } | undefined;
    await run(t("Preparing to share"), async (p) => { ready = await prepareShare([current], p, { original }); }, true);
    if (ready) await ready.send();
  };
  // Share in the library: a copy to another app or a link (ShareFromViewer.tsx), as in the grid; in a shared album or
  // the locked folder only the copy (only the owner makes links, and those photos aren't this account's)
  const [shareMenu, setShareMenu] = useState(false);
  const [linkFor, setLinkFor] = useState<Item[] | null>(null);
  const sharing = !inShared && !inLocked && !!current && !current.broken && sharingAllowed(me);
  const pickShare = (c: ShareChoice) => {
    setShareMenu(false);
    if (c === "copy") void share(); else setLinkFor([current]);
  };
  const save = (original?: boolean) => run(t("Saving to this phone"), async (p) => {
    setMenu(false);
    await saveItems([current], p, { original });
    return current.kind === "video" ? t("Saved to Movies › Cipherfilm.") : t("Saved to Pictures › Cipherfilm.");
  }, true);
  // someone else's photo in a shared album or library: a copy of one's own (keepShared.ts)
  const keep = () => run(t("Saving to your library"), async () => { setMenu(false); return keptNote(await keepShared([current])); });
  // Add to album, as in the grid (AlbumAdd.tsx): a shared album asks first and takes the photo into its share
  const albumAdd = useAddToAlbum({ onNote: (m) => setNote({ text: m }) });
  const [fav, setFav] = useState<Record<string, boolean>>({});
  const isFav = current ? fav[current.id] ?? !!current.favorite : false;
  const toggleFav = async () => {
    const it = current, next = !isFav;
    setFav((f) => ({ ...f, [it.id]: next }));
    N.haptic();
    try { await setFavorite([it.id], next); } catch (e) {
      setFav((f) => ({ ...f, [it.id]: !next }));
      setNote({ text: errText(e) });
    }
  };
  // archive, unarchive, the locked folder (moveFolder.ts): the item leaves this list when the list is one it no longer
  // belongs to (the photos grid, the archive, the locked folder; an album or search keeps archived items)
  const [menu, setMenu] = useState(false);
  const leaves = (to: Folder) => to === "locked" || inLocked || (to === "archive" && !within && !album) || (to === "library" && within === "archive");
  const dropCurrent = (it: Item) => {
    const at = list.indexOf(it);
    const rest = list.filter((i) => i !== it);
    if (!rest.length) { router.back(); return; }
    setList(rest);
    setIndex(Math.min(at, rest.length - 1));
  };
  const move = (to: Folder) => run(to === "locked" ? t("Moving to the locked folder") : to === "archive" ? t("Archiving") : t("Moving back to Photos"), async () => {
    setMenu(false);
    const it = current;
    const r = await moveTo([it], to);
    if (r.failed) return t("That didn't work.");
    if (leaves(to)) dropCurrent(it);
    refreshLibrary();
    return to === "locked" ? t("Moved to the locked folder.") : to === "archive" ? t("Archived.") : t("Moved back to Photos.");
  });
  const [askDelete, setAskDelete] = useState(false);
  const removeForever = () => run(t("Deleting"), async () => {
    setAskDelete(false);
    const it = current;
    await deleteForever([it.id]);
    dropCurrent(it);
    refreshLibrary(); refreshAlbums();
    return t("Deleted permanently.");
  });

  const takeOutCurrent = () => run(t("Taking out of the album"), async () => {
    const it = current;
    await takeOut(shared!, it.id);
    dropCurrent(it);
    refreshShareItems(shared!).catch(() => {});
    return it.share?.own ? t("Taken out of the album. Still in your library.") : t("Taken out of the album. It stays in its owner's library.");
  });

  // a shared album's photo: hearts and comments (comments.ts); none on a server without them
  const { entries: commentEntries, blocked: blockedPeople } = useCommentsStore();
  const talkEntry = inShared ? commentEntries.get(shared!) ?? null : null;
  // only albums have them (a shared library, docs/SHARING.md §19, has none: the server refuses)
  const talks = inShared && shareNow?.kind === "album" && !!shareNow.key && !shareNow.problem;
  const social = talks && !!talkEntry && !talkEntry.unsupported;
  useEffect(() => { if (talks) refreshComments(shared!).catch(() => {}); }, [shared, talks]);
  const hearts = social && current ? heartsOf(talkEntry, current.id, me?.user.id ?? "", blockedPeople) : { count: 0, mine: false, who: [] as string[] };
  const talkCount = social && current ? (talkEntry!.views ?? []).filter((v) => v.itemId === current.id).length : 0;
  const [talk, setTalk] = useState(false);
  const toggleHeart = async () => {
    const it = current;
    N.haptic();
    try { await setHeart(shared!, it.id, !hearts.mine); } catch (e) { setNote({ text: errText(e) }); }
  };

  const trash = () => run(t("Moving to the trash"), async () => {
    const it = current, at = list.indexOf(it);
    const ids = withMotion([it.id], "library"); // a motion photo's video with it (motionParts.ts)
    await api("POST", "/api/items/trash", { item_ids: ids });
    const rest = list.filter((i) => i !== it);
    if (!rest.length) { refreshLibrary(); refreshAlbums(); router.back(); return; }
    setList(rest);
    setIndex(Math.min(at, rest.length - 1));
    refreshLibrary(); refreshAlbums();
    setNote({
      text: t("Moved to the trash."),
      undo: () => run(t("Restoring"), async () => {
        await api("POST", "/api/items/restore", { item_ids: ids });
        setList((l) => [...l.slice(0, at), it, ...l.slice(at)]);
        setIndex(at);
        requestAnimationFrame(() => pager.current?.scrollToIndex({ index: at, animated: false }));
        refreshLibrary(); refreshAlbums();
      }),
    });
  });

  return (
    <View style={st.black}>
      <StatusBar barStyle="light-content" />
      <FlatList
        ref={pager}
        data={list}
        horizontal
        pagingEnabled
        scrollEnabled={!zoomed}
        initialScrollIndex={start}
        getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
        keyExtractor={(i) => i.id}
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={(e) => setIndex(Math.round(e.nativeEvent.contentOffset.x / width))}
        extraData={`${current?.id} ${chrome} ${inset.top} ${inset.bottom}`}
        renderItem={({ item }) => (
          <Page item={item} width={width} height={height} inset={inset} active={item.id === current?.id} onZoom={setZoomed}
            chrome={chrome} onTap={toggleChrome} onChrome={setChrome} onLoading={onLoading} />
        )}
        windowSize={3}
        initialNumToRender={1}
      />
      {current && loads[current.id] ? (
        // in the corner above the bottom bar, not over the photo; it stays there while the bars are hidden
        <View pointerEvents="none" style={[st.loading, { left: inset.left + 16, bottom: (barHeight || inset.bottom + 88) + 12 }]}>
          <Loading corner stage label={current.kind === "video" ? t("Loading the video…") : t("Loading the photo…")} />
        </View>
      ) : null}
      <Animated.View pointerEvents={chrome ? "auto" : "none"} importantForAccessibility={chrome ? "auto" : "no-hide-descendants"}
        style={[st.bar, { opacity: shown, paddingTop: inset.top + 4, paddingLeft: inset.left + 4, paddingRight: inset.right + 4 }]}>
        <IconButton icon="back" iconColor={stage.onStage} size={24} accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Text variant="titleSmall" numberOfLines={1} style={st.name}>{current?.meta?.name}</Text>
        <Text variant="labelMedium" style={st.count}>{t("{n} of {total}", { n: (Math.min(index, list.length - 1) + 1).toLocaleString(locale()), total: list.length.toLocaleString(locale()) })}</Text>
        {list.length ? <IconButton icon="slideshow" iconColor={stage.onStage} size={24} accessibilityLabel={t("Slideshow")}
          onPress={() => startSlideshow(list, { start: current?.id, within: inLocked ? "locked" : undefined, shared: shared || undefined })} /> : null}
        <IconButton icon="info" iconColor={stage.onStage} size={24} accessibilityLabel={t("Details")} onPress={() => setInfo(true)} />
        {current && !inLocked ? (
          // the rarer actions: saving to the phone, a shared photo into the own library, the folders
          <Menu visible={menu} onDismiss={() => setMenu(false)}
            anchor={<IconButton icon="more" iconColor={stage.onStage} size={24} accessibilityLabel={t("More")} onPress={() => setMenu(true)} />}>
            <Menu.Item leadingIcon="download" title={t("Save to phone")} onPress={() => save()} />
            {inShared && keepable(current) ? <Menu.Item leadingIcon="cloud" title={t("Save to my library")} onPress={keep} /> : null}
            {movable(current) && !inShared ? (folderOf(current.meta) === "archive"
              ? <Menu.Item leadingIcon="unarchive" title={t("Unarchive")} onPress={() => move("library")} />
              : <Menu.Item leadingIcon="archive" title={t("Archive")} onPress={() => move("archive")} />) : null}
            {movable(current) && !inShared ? <Menu.Item leadingIcon="lock" title={t("Move to locked folder")} onPress={() => move("locked")} /> : null}
          </Menu>
        ) : null}
      </Animated.View>
      {current ? (
        <Animated.View pointerEvents={chrome ? "auto" : "none"} importantForAccessibility={chrome ? "auto" : "no-hide-descendants"}
          onLayout={(e) => setBarHeight(e.nativeEvent.layout.height)}
          style={[st.actions, { opacity: shown, paddingBottom: inset.bottom + 8, paddingLeft: inset.left, paddingRight: inset.right }]}>
          <Action icon="share" label={t("Share")} onPress={() => (sharing ? setShareMenu(true) : share())} />
          {inShared ? (
            <>
              {social ? (
                <>
                  <Action icon={hearts.mine ? "heartOn" : "heart"} label={hearts.count ? hearts.count.toLocaleString(locale()) : t("Heart")} on={hearts.mine} onPress={toggleHeart}
                    a11y={hearts.count ? tn(hearts.count, "Heart, {n} heart", "Heart, {n} hearts") : t("Heart")} />
                  <Action icon="comment" label={talkCount ? talkCount.toLocaleString(locale()) : t("Comments")} onPress={() => setTalk(true)}
                    a11y={talkCount ? tn(talkCount, "Comments, {n} comment", "Comments, {n} comments") : t("Comments")} />
                </>
              ) : null}
              {(shareNow?.state === "owner" && shareNow.kind !== "partner") || current.share?.own ? <Action icon="minus" label={t("Take out")} onPress={takeOutCurrent} /> : null}
            </>
          ) : inLocked ? (
            <>
              <Action icon="download" label={t("Save")} onPress={() => save()} />
              {movable(current) ? <Action icon="unlock" label={t("Move out")} onPress={() => move("library")} /> : null}
              <Action icon="trash" label={t("Delete forever")} danger onPress={() => setAskDelete(true)} />
            </>
          ) : <>
          <Action icon={isFav ? "heartOn" : "heart"} label={t("Favorite")} onPress={toggleFav} on={isFav} />
          {canEdit(current) ? <Action icon="edit" label={t("Edit")} onPress={() => router.push({ pathname: "/edit/[id]", params: { id: current.id } })} /> : null}
          <Action icon="folderPlus" label={t("Add to album")} onPress={() => albumAdd.open([current])} />
          <Action icon="trash" label={t("action|Trash")} onPress={trash} />
          </>}
        </Animated.View>
      ) : null}
      {social && current && shareNow ? <CommentsSheet share={shareNow} itemId={current.id} visible={talk} onClose={() => setTalk(false)} /> : null}
      {current ? <Info item={current} visible={info} onClose={() => setInfo(false)} onOriginal={(how) => { setInfo(false); if (how === "share") share(true); else save(true); }} /> : null}
      <Portal>
        <Dialog visible={!!busy} dismissable={false}>
          <Dialog.Content>
            <Text variant="bodyLarge" style={{ marginBottom: 12 }}>{busy?.label}…</Text>
            <ProgressBar progress={busy?.progress ?? 0} indeterminate={!busy?.progress} style={{ height: 5, borderRadius: 3 }} />
            {busy?.copies ? <Text variant="bodySmall" style={{ marginTop: 12, opacity: 0.75 }}>{t("Copies that leave the app are not encrypted.")}</Text> : null}
          </Dialog.Content>
        </Dialog>
        {albumAdd.element}
        <ShareChoices visible={shareMenu} sharing={sharing} onDismiss={() => setShareMenu(false)} onPick={pickShare} />
        <LinkDialog visible={!!linkFor} selection={linkFor ?? []} onDismiss={() => setLinkFor(null)} />
        <Dialog visible={askDelete} onDismiss={() => setAskDelete(false)}>
          <Dialog.Title>{t("Delete this item forever?")}</Dialog.Title>
          <Dialog.Content><Text variant="bodyMedium">{t("It skips the trash and is deleted from the server now, for good.")}</Text></Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setAskDelete(false)}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} onPress={removeForever}>{t("Delete forever")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      <Snackbar visible={!!note} onDismiss={() => setNote(null)} duration={5000} style={{ marginBottom: inset.bottom + 88 }}
        action={note?.undo ? { label: t("Undo"), onPress: () => { const u = note.undo!; setNote(null); u(); } } : undefined}>
        {note?.text}
      </Snackbar>
    </View>
  );
}

function Action({ icon, label, onPress, on, a11y, danger }: { icon: IconName; label: string; onPress: () => void; on?: boolean; a11y?: string; danger?: boolean }) {
  return (
    <Pressable onPress={onPress} accessibilityRole={on === undefined ? "button" : "switch"} accessibilityState={on === undefined ? undefined : { checked: on }} accessibilityLabel={a11y ?? label}
      android_ripple={{ color: stage.stageOn, borderless: true }} style={st.action}>
      <Icon name={icon} size={24} color={danger ? dark.danger : stage.onStage} />
      <Text variant="labelSmall" style={{ color: danger ? dark.danger : stage.onStage, marginTop: 6 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>{label}</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  black: { flex: 1, backgroundColor: stage.stage },
  bar: { position: "absolute", left: 0, right: 0, top: 0, flexDirection: "row", alignItems: "center", backgroundColor: stage.stageBar },
  name: { flex: 1, color: stage.onStage },
  count: { color: stage.stageMuted, marginRight: 4, fontVariant: ["tabular-nums"] },
  loading: { position: "absolute" },
  actions: { position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", justifyContent: "space-around", paddingTop: 8, backgroundColor: stage.stageBar },
  action: { flex: 1, maxWidth: 110, alignItems: "center", paddingVertical: 8, borderRadius: 12 },
});
