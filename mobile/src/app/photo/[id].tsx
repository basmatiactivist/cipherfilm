import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Animated, AppState, Easing, FlatList, PanResponder, Pressable, StatusBar, StyleSheet, useColorScheme, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Image } from "expo-image";
import { Button, Dialog, IconButton, Menu, Modal, Portal, ProgressBar, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { previewUri, when, type Item } from "../../library";
import { libraryItems, refreshLibrary, setFavorite, useLibrary, withoutLocked } from "../../libraryStore";
import { canEdit } from "../../edit";
import { normEdit, pictureKey } from "@edit/edit";
import { asLocked, folderOf, mainGrid, type Folder } from "@edit/folders";
import { movable, moveTo } from "../../moveFolder";
import { deleteForever, lockedFolderItems, lockedThumbUri, mustLeaveFolder, useLockedFolder } from "../../lockedFolder";
import { viewerList } from "../../viewerList";
import { playable, prepareVideo } from "../../videoPlay";
import { startSlideshow } from "../../slideshowStart";
import { motionPart, withMotion } from "../../motionParts";
import { motionAutoplay, playsOnOpen } from "../../motionSetting";
import { faceUri, facesIn, nameFace, type FaceInPhoto } from "../../search/people";
import { NameDialog } from "../albums";
import { photoText, searchReady } from "../../search/engine";
import { refreshAlbums, useAlbums } from "../../albumsStore";
import { addToAlbum, type Album } from "../../albums";
import { api } from "../../api";
import N, { ThumbView, VideoView } from "../../../modules/cf-native/src/CfNativeModule";
import { loops } from "@edit/create";
import { AlbumPicker } from "../../Gallery";
import { LinkDialog } from "../../LinkDialog";
import { ShareAddDialog } from "../../ShareAddDialog";
import { SharedAlbumPicker, ShareChoices, type ShareChoice } from "../../ShareFromViewer";
import { holdsAlready } from "../../shareTargets";
import { sharingAllowed } from "../../sigkey";
import type { Share } from "../../shares";
import { Icon, type IconName } from "../../icons";
import { leaving, prepareShare, saveItems } from "../../outbox";
import { keepable, keepShared, keptNote } from "../../keepShared";
import { refreshShareItems, shareById, shareItemsNow, useShareItems } from "../../sharesStore";
import { sharedThumbUri } from "../../shareItems";
import { takeOut } from "../../shares";
import { heartsOf, refreshComments, setHeart, useCommentsStore } from "../../comments";
import { CommentsSheet } from "../../CommentsSheet";
import { useAppTheme } from "../../ui";
import { motion, stage } from "../../tokens";
import { Loading, useReducedMotion } from "../../Loader";
import { hideSystemBars, largestInsets, type Insets } from "../../immersive";
import { taps } from "../../taps";
import { locale, t, tn } from "../../i18n";
import { Camera, Map as MapView, ViewAnnotation } from "@maplibre/maplibre-react-native";
import { coords, placeName } from "../../places";
import { useSession } from "../../session";
import { mapCacheReady, useMapOn } from "../../mapConsent";

const fmtWhen = (ms: number) => new Intl.DateTimeFormat(locale(), { dateStyle: "full", timeStyle: "short" }).format(new Date(ms));
const one = (n: number) => n.toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtSize = (n: number) => (n >= 1e9 ? `${one(n / 1e9)} GB` : n >= 1e6 ? `${one(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3)).toLocaleString(locale())} KB`);

/** Full-screen viewer on black, swipe between photos; the info sheet shows what the encrypted metadata says. At the
 *  bottom the same actions as for a selection: Share, Add to album, Save to phone, Trash. A tap on the photo hides the
 *  bars, Android's too, for only the photo (as in the gallery app); another brings them back. */
export default function Viewer() {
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
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState<{ label: string; progress: number } | null>(null);
  const [note, setNote] = useState<{ text: string; undo?: () => void } | null>(null);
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

  const run = async (label: string, f: (p: (done: number, total: number) => void) => Promise<string | void>) => {
    setBusy({ label, progress: 0 });
    try {
      const msg = await f((d, tot) => setBusy({ label, progress: tot ? d / tot : 0 }));
      if (msg) setNote({ text: msg });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : t("That didn't work.") });
    } finally {
      setBusy(null);
    }
  };
  // an edited photo leaves the app as edited; its original from the details (Info)
  const share = async (original?: boolean) => {
    let ready: { send: () => Promise<boolean> } | undefined;
    await run(t("Preparing to share"), async (p) => { ready = await prepareShare([current], p, { original }); });
    if (ready) await ready.send();
  };
  // Share in the library: a copy to another app, a link, or a shared album (ShareFromViewer.tsx); in a shared album or
  // the locked folder only the copy, as before (only the owner makes links, and those photos aren't this account's)
  const [shareMenu, setShareMenu] = useState(false);
  const [sharePicker, setSharePicker] = useState(false);
  const [linkFor, setLinkFor] = useState<Item[] | null>(null);
  const [toShare, setToShare] = useState<{ share: Share; items: Item[]; inShare?: Set<string> } | null>(null);
  const sharing = !inShared && !inLocked && !!current && !current.broken && sharingAllowed(me);
  const pickShare = (c: ShareChoice) => {
    setShareMenu(false);
    if (c === "copy") void share();
    else if (c === "link") setLinkFor([current]);
    else setSharePicker(true);
  };
  const intoShared = (sh: Share) => run(t("Adding to the album"), async () => {
    setSharePicker(false);
    // the owner's own album holds it too (as Add to album does for a shared album)
    if (sh.state === "owner") { await addToAlbum(sh.id, [current.id]); refreshAlbums(); }
    // already in the shared album: nothing to add (it was sent again and reported as added)
    const inside = shareItemsNow(sh.id) ?? await refreshShareItems(sh.id).catch(() => null);
    if (holdsAlready(inside, current.id)) return t("It's in “{name}” already.", { name: sh.name });
    setToShare({ share: sh, items: [current], inShare: new Set((inside ?? []).map((i) => i.id)) });
  });
  // one's own album, not shared yet: the photo goes in, then the album's People screen shares it (the existing flow)
  const shareOwnAlbum = (a: Album) => run(t("Adding to the album"), async () => {
    setSharePicker(false);
    if (!a.itemIds.includes(current.id)) await addToAlbum(a.id, [current.id]);
    refreshAlbums();
    router.push({ pathname: "/shared/people", params: { id: a.id } });
  });
  const save = (original?: boolean) => run(t("Saving to this phone"), async (p) => {
    await saveItems([current], p, { original });
    return current.kind === "video" ? t("Saved to Movies › Cipherfilm.") : t("Saved to Pictures › Cipherfilm.");
  });
  // someone else's photo in a shared album or library: a copy of one's own (keepShared.ts)
  const keep = () => run(t("Saving to your library"), async () => keptNote(await keepShared([current])));
  const intoAlbum = (a: Album) => run(t("Adding to the album"), async () => {
    setPicker(false);
    await addToAlbum(a.id, [current.id]);
    refreshAlbums();
    return t("Added to {album}.", { album: a.name });
  });
  const [fav, setFav] = useState<Record<string, boolean>>({});
  const isFav = current ? fav[current.id] ?? !!current.favorite : false;
  const toggleFav = async () => {
    const it = current, next = !isFav;
    setFav((f) => ({ ...f, [it.id]: next }));
    N.haptic();
    try { await setFavorite([it.id], next); } catch (e) {
      setFav((f) => ({ ...f, [it.id]: !next }));
      setNote({ text: e instanceof Error ? e.message : t("That didn't work.") });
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
    try { await setHeart(shared!, it.id, !hearts.mine); } catch (e) { setNote({ text: e instanceof Error ? e.message : t("That didn't work.") }); }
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
        {current && movable(current) && !inLocked && !inShared ? (
          <Menu visible={menu} onDismiss={() => setMenu(false)}
            anchor={<IconButton icon="more" iconColor={stage.onStage} size={24} accessibilityLabel={t("More")} onPress={() => setMenu(true)} />}>
            {folderOf(current.meta) === "archive"
              ? <Menu.Item leadingIcon="unarchive" title={t("Unarchive")} onPress={() => move("library")} />
              : <Menu.Item leadingIcon="archive" title={t("Archive")} onPress={() => move("archive")} />}
            <Menu.Item leadingIcon="lock" title={t("Move to locked folder")} onPress={() => move("locked")} />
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
              <Action icon="download" label={t("Save")} onPress={() => save()} />
              {keepable(current) ? <Action icon="cloud" label={t("To my library")} onPress={keep} /> : null}
              {(shareNow?.state === "owner" && shareNow.kind !== "partner") || current.share?.own ? <Action icon="minus" label={t("Take out")} onPress={takeOutCurrent} /> : null}
            </>
          ) : inLocked ? (
            <>
              <Action icon="download" label={t("Save")} onPress={() => save()} />
              {movable(current) ? <Action icon="unlock" label={t("Move out")} onPress={() => move("library")} /> : null}
              <Action icon="trash" label={t("Delete forever")} onPress={() => setAskDelete(true)} />
            </>
          ) : <>
          <Action icon={isFav ? "heartOn" : "heart"} label={t("Favorite")} onPress={toggleFav} on={isFav} />
          {canEdit(current) ? <Action icon="edit" label={t("Edit")} onPress={() => router.push({ pathname: "/edit/[id]", params: { id: current.id } })} /> : null}
          <Action icon="folderPlus" label={t("Add to album")} onPress={() => setPicker(true)} />
          <Action icon="download" label={t("Save")} onPress={() => save()} />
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
            <Text variant="bodySmall" style={{ marginTop: 12, opacity: 0.75 }}>{t("Photos are decrypted on this phone. Shared and saved copies are not encrypted.")}</Text>
          </Dialog.Content>
        </Dialog>
        <AlbumPicker visible={picker} onDismiss={() => setPicker(false)} onPick={intoAlbum} />
        <ShareChoices visible={shareMenu} sharing={sharing} onDismiss={() => setShareMenu(false)} onPick={pickShare} />
        <SharedAlbumPicker visible={sharePicker} onDismiss={() => setSharePicker(false)} onShare={intoShared} onAlbum={shareOwnAlbum} />
        <LinkDialog visible={!!linkFor} selection={linkFor ?? []} onDismiss={() => setLinkFor(null)} onNote={(m) => setNote({ text: m })} />
        <ShareAddDialog visible={!!toShare} share={toShare?.share ?? null} items={toShare?.items ?? []} inShare={toShare?.inShare} onDismiss={() => setToShare(null)}
          onDone={(m) => { setToShare(null); setNote({ text: m }); }} />
        <Dialog visible={askDelete} onDismiss={() => setAskDelete(false)}>
          <Dialog.Title>{t("Delete this item forever?")}</Dialog.Title>
          <Dialog.Content><Text variant="bodyMedium">{t("Items in the locked folder don't go to the trash. It is deleted from the server now and can't be restored, not even from a backup made after today.")}</Text></Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setAskDelete(false)}>{t("Cancel")}</Button>
            <Button onPress={removeForever}>{t("Delete forever")}</Button>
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

function Action({ icon, label, onPress, on, a11y }: { icon: IconName; label: string; onPress: () => void; on?: boolean; a11y?: string }) {
  return (
    <Pressable onPress={onPress} accessibilityRole={on === undefined ? "button" : "switch"} accessibilityState={on === undefined ? undefined : { checked: on }} accessibilityLabel={a11y ?? label}
      android_ripple={{ color: stage.stageOn, borderless: true }} style={st.action}>
      <Icon name={icon} size={24} color={stage.onStage} />
      <Text variant="labelSmall" style={{ color: stage.onStage, marginTop: 6 }} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

interface PageProps {
  item: Item; width: number; height: number; inset: Insets; active: boolean; onZoom: (zoomed: boolean) => void;
  /** the bars shown; a tap on the photo toggles them (onTap), the video's controls set them (onChrome) */
  chrome: boolean; onTap: () => void; onChrome: (shown: boolean) => void;
  onLoading: (item: string, loading: boolean) => void;
}

function Page({ item, width, height, inset, active, onZoom, chrome, onTap, onChrome, onLoading }: PageProps) {
  const [uri, setUri] = useState<string>();
  // a video plays when its page is the one on screen; the player gets the item's key only for that
  // a shared video without its original (it has a place the person adding kept private): only its still
  const play = active && playable(item);
  const [ready, setReady] = useState(false);
  // until the player says it has the first part of the video
  const [buffering, setBuffering] = useState(true);
  useEffect(() => {
    if (!play) { setReady(false); return; }
    prepareVideo(item);
    setBuffering(true);
    setReady(true);
  }, [play, item.id]);
  const [sharp, setSharp] = useState(false);
  const [failed, setFailed] = useState(false); // the thumbnail stays; the badge doesn't turn on for ever
  useEffect(() => {
    let live = true;
    if (item.has_preview) previewUri(item).then((u) => { if (live) { setUri(u); setSharp(true); } }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [pictureKey(item.id, item.meta)]); // a new one after an edit
  const loading = ready ? buffering : !sharp && !failed && !!item.has_preview;
  useEffect(() => { onLoading(item.id, loading); }, [loading]);
  useEffect(() => () => onLoading(item.id, false), [item.id]);

  // a motion photo (docs/MOTION.md): its linked video plays once, muted, over the photo when the page opens (not with
  // the setting off or the system's reduced motion), and again on touch and hold or the Live badge; never while zoomed
  const part = item.kind === "image" ? motionPart(item) : undefined;
  const canMove = !!part && playable(part); // the linked video is a video item like any other (videoPlay.ts)
  const [moving, setMoving] = useState(0); // > 0 while it plays; a new number starts it again from the beginning
  const zoomed = useRef(false);
  const playMotion = useCallback(() => {
    if (!canMove || !part || zoomed.current) return;
    prepareVideo(part);
    setMoving((n) => n + 1);
  }, [canMove, part]);
  useEffect(() => {
    if (!active) { setMoving(0); return; }
    if (!canMove) return;
    let live = true;
    // asked each time: the system setting can change while the app runs
    AccessibilityInfo.isReduceMotionEnabled().catch(() => false).then((reduced) => { if (live && playsOnOpen(motionAutoplay(), reduced)) playMotion(); });
    return () => { live = false; };
  }, [active, canMove]);
  const zoom = useCallback((z: boolean) => { zoomed.current = z; if (z) setMoving(0); onZoom(z); }, [onZoom]);
  return (
    <View style={{ width, height, alignItems: "center", justifyContent: "center" }}>
      {/* a tap before the sharp photo is there shows or hides the bars too; on the photo Zoomable takes it, as one tap
          may still become two. Neither holds the video: a tap on it is the player's (it would count twice) */}
      {!uri ? (
        <Pressable onPress={onTap} onLongPress={canMove ? playMotion : undefined} delayLongPress={400} accessible={false} style={{ width, height }}>
          {item.has_thumb ? (asLocked(item) || item.share
            ? <MemoryStill item={item} width={width} height={height} />
            : <ThumbView item={item.id} fit="contain" style={{ width, height }} accessibilityLabel={item.meta?.name} />) : null}
        </Pressable>
      ) : null}
      {uri ? (
        <Zoomable width={width} height={height} active={active && !ready} onZoom={zoom} onTap={onTap} onHold={canMove ? playMotion : undefined}>
          {asLocked(item) || item.share
            ? <Image source={{ uri }} style={{ width, height }} contentFit="contain" cachePolicy="none" accessibilityLabel={item.meta?.name} />
            : <Image source={{ uri }} style={{ width, height }} contentFit="contain" cachePolicy="memory" accessibilityLabel={item.meta?.name} />}
        </Zoomable>
      ) : null}
      {ready ? (
        // the whole page, like the still under it (same fit, so it lines up); the controls keep clear of the bars and
        // come and go with them: a tap on the video shows or hides both
        <VideoView item={item.id} loop={loops(item.meta)} controlsInset={[inset.top + 56, inset.bottom + 80]} controls={chrome}
          onControls={(e) => onChrome(e.nativeEvent.visible)} onBuffering={(e) => setBuffering(e.nativeEvent.buffering)}
          style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }} />
      ) : null}
      {moving > 0 && part ? (
        // over the photo with the same fit; every touch goes through to the photo (swipe, zoom, tap, hold)
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <VideoView key={moving} item={part.id} bare onEnded={() => setMoving(0)} onError={() => setMoving(0)} style={StyleSheet.absoluteFill} />
        </View>
      ) : null}
      {canMove && chrome ? (
        <Pressable onPress={playMotion} accessibilityRole="button" accessibilityLabel={t("Play motion")}
          hitSlop={8} style={[st.live, { top: inset.top + 64, left: inset.left + 12 }]}>
          <Icon name="live" size={16} color={stage.onBadge} />
          <Text variant="labelMedium" style={{ color: stage.onBadge }}>{t("Live")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A locked item's thumbnail while its preview loads: decrypted into memory only (lockedFolder.ts), no image cache. */
function MemoryStill({ item, width, height }: { item: Item; width: number; height: number }) {
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => { let live = true; (item.share ? sharedThumbUri : lockedThumbUri)(item).then((u) => { if (live) setUri(u); }, () => {}); return () => { live = false; }; }, [item.id]);
  return uri ? <Image source={{ uri }} style={{ width, height }} contentFit="contain" cachePolicy="none" accessibilityLabel={item.meta?.name} /> : null;
}

const MAX_ZOOM = 5;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A photo that zooms like in the gallery app: double-tap for 2.5× there (again for all of it), or pinch up to 5×.
 *  While zoomed one finger moves it and the pager holds still; another page resets it. One tap is onTap (the bars). */
function Zoomable({ width, height, active, onZoom, onTap, onHold, children }: { width: number; height: number; active: boolean; onZoom: (zoomed: boolean) => void; onTap: () => void; onHold?: () => void; children: React.ReactNode }) {
  const scale = useRef(new Animated.Value(1)).current;
  const tx = useRef(new Animated.Value(0)).current;
  const ty = useRef(new Animated.Value(0)).current;
  const z = useRef({ scale: 1, x: 0, y: 0, mode: "", from: 0, dist: 0, startX: 0, startY: 0 }).current;
  const apply = (next: number, x: number, y: number, animate = false) => {
    const k = clamp(next, 1, MAX_ZOOM);
    const mx = (width * (k - 1)) / 2, my = (height * (k - 1)) / 2;
    z.scale = k; z.x = clamp(x, -mx, mx); z.y = clamp(y, -my, my);
    if (animate) {
      Animated.parallel([scale, tx, ty].map((v, i) => Animated.timing(v, { toValue: [z.scale, z.x, z.y][i], duration: 200, useNativeDriver: true }))).start();
    } else { scale.setValue(z.scale); tx.setValue(z.x); ty.setValue(z.y); }
    onZoom(z.scale > 1.01);
  };
  // the taps outlive renders; what they do is the current render's (its size, its onTap)
  const now = useRef({ single: onTap, double: (_: { x: number; y: number }) => {} });
  now.current.single = onTap;
  now.current.double = ({ x, y }) => {
    if (z.scale > 1.01) return apply(1, 0, 0, true);
    const k = 2.5;
    apply(k, (width / 2 - x) * (k - 1), (height / 2 - y) * (k - 1), true);
  };
  const [tapper] = useState(() => taps<{ x: number; y: number }>(() => now.current.single(), (at) => now.current.double(at)));
  useEffect(() => () => tapper.cancel(), []);
  useEffect(() => { tapper.cancel(); if (!active && z.scale !== 1) apply(1, 0, 0); }, [active]);
  const spread = (e: GestureResponderEvent) => {
    const [a, b] = e.nativeEvent.touches;
    return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
  };
  const wants = (e: GestureResponderEvent, g: { dx: number; dy: number }) =>
    active && (e.nativeEvent.touches.length === 2 || (z.scale > 1.01 && Math.abs(g.dx) + Math.abs(g.dy) > 4));
  const pan = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: wants,
    onMoveShouldSetPanResponder: wants,
    onPanResponderGrant: () => { z.mode = ""; },
    onPanResponderMove: (e, g) => {
      if (e.nativeEvent.touches.length >= 2) {
        if (z.mode !== "pinch") { z.mode = "pinch"; z.from = z.scale; z.dist = spread(e) || 1; }
        apply(z.from * (spread(e) / z.dist), z.x, z.y);
      } else {
        if (z.mode !== "pan") { z.mode = "pan"; z.startX = z.x - g.dx; z.startY = z.y - g.dy; }
        apply(z.scale, z.startX + g.dx, z.startY + g.dy);
      }
    },
    onPanResponderRelease: () => { if (z.scale < 1.05) apply(1, 0, 0, true); },
    onPanResponderTerminationRequest: () => false,
  }), [width, height, active]);
  const tap = (e: GestureResponderEvent) => tapper.tap({ x: e.nativeEvent.locationX, y: e.nativeEvent.locationY });
  return (
    <Animated.View {...pan.panHandlers} style={{ width, height, transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}>
      <Pressable onPress={tap} onLongPress={onHold} delayLongPress={400} accessible={false} style={{ width, height }}>{children}</Pressable>
    </Animated.View>
  );
}

function Info({ item, visible, onClose, onOriginal }: { item: Item; visible: boolean; onClose: () => void; onOriginal: (how: "share" | "save") => void }) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const m = item.meta;
  const [place, setPlace] = useState("");
  useEffect(() => { setPlace(""); if (visible) placeName(item).then(setPlace, () => {}); }, [item.id, visible, m?.gps?.lat, m?.gps?.lon]);
  const at = coords(item);
  const rows: [string, string | undefined][] = [
    [t("Taken"), fmtWhen(when(item))],
    [t("File"), m?.name],
    [t("Size"), fmtSize(item.size) + (m?.width && m?.height ? ` · ${m.width} × ${m.height}` : "")],
    [t("Camera"), [m?.make, m?.model].filter(Boolean).join(" ") || undefined],
    [t("Place"), m?.gps ? `${place ? place + "\n" : ""}${m.gps.lat.toFixed(4)}, ${m.gps.lon.toFixed(4)}` : undefined],
    // the text search read in it (docs/SEARCH.md "Text in photos"), from the index in memory; long text cut short
    [t("Text"), (() => { const x = item.share ? "" : photoText(item.id); return x.length > 300 ? x.slice(0, 300) + "…" : x || undefined; })()],
  ];
  return (
    <Portal>
      <Modal visible={visible} onDismiss={onClose} contentContainerStyle={[st.sheet, { backgroundColor: th.colors.background, paddingBottom: inset.bottom + 24 }]} style={{ justifyContent: "flex-end" }}>
        <Text variant="headlineSmall" style={{ marginBottom: 16 }}>{t("Details")}</Text>
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <View key={k} style={st.row}>
            <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{k}</Text>
            <Text variant="bodyMedium" style={{ flex: 1 }} selectable>{v}</Text>
          </View>
        ))}
        {item.share ? (
          <View style={st.row}>
            <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{t("Shared")}</Text>
            <Text variant="bodyMedium" style={{ flex: 1 }}>
              {(item.share.own ? t("Added by you.") : t("Added by {email}.", { email: shareById(item.share.id)?.members.find((m) => m.userId === item.share!.addedBy)?.email || shareById(item.share.id)?.ownerEmail || t("someone") }))
                + (item.share.orig || item.share.own ? "" : " " + t("Shared without its original file: this is a smaller copy."))}
            </Text>
          </View>
        ) : leaving(item) !== "original" ? (
          <View style={st.row}>
            <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{t("Edited")}</Text>
            <View style={{ flex: 1 }}>
              <Text variant="bodyMedium">{normEdit(m?.edit) ? t("Turned or cropped. The original is kept.") : t("Date or place changed. The original is kept.")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", marginLeft: -12 }}>
                <Button mode="text" compact onPress={() => onOriginal("share")}>{t("Share original")}</Button>
                <Button mode="text" compact onPress={() => onOriginal("save")}>{t("Save original")}</Button>
              </View>
            </View>
          </View>
        ) : null}
        {visible && at ? <MiniMap lat={at.lat} lon={at.lon} /> : null}
        {visible && !asLocked(item) && !item.share ? <InPhoto item={item} onClose={onClose} /> : null}
        <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 12 }}>{item.share ? t("Everyone in this album can read these details. The server stores them encrypted.") : t("Only you can read these details. The server stores them encrypted.")}</Text>
      </Modal>
    </Portal>
  );
}

/** Who is in the photo: every face found in it, named or not (name one right here), and photos like it. */
function InPhoto({ item, onClose }: { item: Item; onClose: () => void }) {
  const th = useAppTheme();
  const [faces, setFaces] = useState<FaceInPhoto[]>([]);
  const [naming, setNaming] = useState<FaceInPhoto | null>(null);
  const [error, setError] = useState<string>();
  const load = () => facesIn(item.id).then(setFaces, () => {});
  useEffect(() => { load(); }, [item.id]);
  if (!searchReady()) return null;
  return (
    <View style={{ marginTop: 8 }}>
      {faces.length ? (
        <View style={st.row}>
          <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72, paddingTop: 10 }}>{t("People")}</Text>
          <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
            {faces.map((f) => <Face key={f.key} face={f} onPress={() => {
              const name = f.group?.person?.name;
              if (name && f.group) { onClose(); router.push({ pathname: "/person/[key]", params: { key: f.group.key } }); }
              else setNaming(f);
            }} />)}
          </View>
        </View>
      ) : null}
      {error ? <Text variant="bodySmall" style={{ color: th.colors.error }}>{error}</Text> : null}
      <Pressable onPress={() => { onClose(); router.push({ pathname: "/search", params: { similar: item.id } }); }} accessibilityRole="button" style={[st.row, { alignItems: "center" }]}>
        <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{t("Search")}</Text>
        <Icon name="similar" size={20} color={th.colors.primary} />
        <Text variant="bodyMedium" style={{ color: th.colors.primary }}>{t("Photos like this one")}</Text>
      </Pressable>
      <NameDialog visible={!!naming} title={t("Who is this?")} action={t("Save")} initial="" onDismiss={() => setNaming(null)}
        onSubmit={async (n) => {
          const f = naming!;
          setNaming(null);
          try { await nameFace(f, n); setError(undefined); await load(); }
          catch (e) { setError(e instanceof Error ? t("Couldn't save the name: {why}", { why: e.message }) : t("Couldn't save the name.")); }
        }} />
    </View>
  );
}

function Face({ face, onPress }: { face: FaceInPhoto; onPress: () => void }) {
  const th = useAppTheme();
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => { let live = true; faceUri(face.cover).then((u) => live && setUri(u), () => {}); return () => { live = false; }; }, [face.key]);
  const name = face.group?.person?.name ?? "";
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={name || t("Someone not named yet: add a name")} style={{ alignItems: "center", width: 64 }}>
      <View style={{ width: 48, height: 48, borderRadius: 24, overflow: "hidden", backgroundColor: th.colors.surfaceVariant }}>
        {uri ? <Image source={{ uri }} style={{ width: 48, height: 48 }} cachePolicy="memory" /> : null}
      </View>
      <Text variant="labelSmall" numberOfLines={1} style={{ marginTop: 4, color: name ? th.colors.onSurface : th.colors.primary }}>{name || t("Add name")}</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  black: { flex: 1, backgroundColor: stage.stage },
  bar: { position: "absolute", left: 0, right: 0, top: 0, flexDirection: "row", alignItems: "center", backgroundColor: stage.stageBar },
  name: { flex: 1, color: stage.onStage },
  count: { color: stage.stageMuted, marginRight: 4, fontVariant: ["tabular-nums"] },
  loading: { position: "absolute" },
  live: { position: "absolute", flexDirection: "row", alignItems: "center", gap: 4, height: 26, paddingLeft: 6, paddingRight: 9, borderRadius: 13, backgroundColor: stage.badge },
  actions: { position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", justifyContent: "space-around", paddingTop: 8, backgroundColor: stage.stageBar },
  action: { flex: 1, maxWidth: 110, alignItems: "center", paddingVertical: 8, borderRadius: 12 },
  sheet: { marginTop: "auto", borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 24 },
  row: { flexDirection: "row", gap: 12, paddingVertical: 8 },
  minimap: { height: 160, marginTop: 8, borderRadius: 12, borderWidth: 1, overflow: "hidden" },
  pin: { width: 18, height: 18, borderRadius: 9, borderWidth: 3 },
});

/** The photo's spot at district level (not street level), only while its details are open: the base map's server
 *  learns the area of exactly the photos whose details someone looks at (docs/MAP.md). */
function MiniMap({ lat, lon }: { lat: number; lon: number }) {
  const th = useAppTheme();
  const scheme = useColorScheme();
  const on = useMapOn();
  const all = useSession().me?.map;
  const conf = on ? all : undefined; // nothing is loaded before the person turned the map on
  const [at, setAt] = useState(0);
  const [cacheOk, setCacheOk] = useState(false); // an earlier run's map cache is gone before the map shows
  useEffect(() => { if (conf) mapCacheReady().then(() => setCacheOk(true)); }, [!!conf]);
  // the map is off on this phone: the way to it (the question about it comes first)
  if (!conf && all) return <Button mode="text" compact onPress={() => router.replace("/map")} style={{ alignSelf: "flex-start", marginTop: 4 }}>{t("Show on the map")}</Button>;
  if (!conf || !cacheOk) return null;
  const styles = scheme === "dark" || th.dark ? conf.dark : conf.light;
  return (
    <View style={[st.minimap, { borderColor: th.colors.outlineVariant }]} accessible accessibilityLabel={t("Where this photo was taken")}>
      <MapView style={StyleSheet.absoluteFill} mapStyle={styles[at]} logo={false} compass={false} touchRotate={false} touchPitch={false}
        dragPan={false} touchZoom={false} doubleTapZoom={false} attribution attributionPosition={{ bottom: 4, right: 4 }}
        onDidFailLoadingMap={() => { if (at + 1 < styles.length) setAt(at + 1); }}>
        <Camera initialViewState={{ center: [lon, lat], zoom: 11 }} />
        <ViewAnnotation id="here" lngLat={[lon, lat]} anchor="center">
          <View style={[st.pin, { backgroundColor: th.colors.primary, borderColor: th.colors.surface }]} />
        </ViewAnnotation>
      </MapView>
    </View>
  );
}
