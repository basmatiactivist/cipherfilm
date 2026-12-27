import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { startSlideshow } from "./slideshowStart";
import { BackHandler, Pressable, RefreshControl, ScrollView, SectionList, StyleSheet, useWindowDimensions, View } from "react-native";
import { type ReactNode } from "react";
import { router, useFocusEffect } from "expo-router";
import { Button, List, Portal, ProgressBar, Snackbar, Text, TextInput } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import N from "../modules/cf-native/src/CfNativeModule";
import { Problem, useAppTheme, Dialog } from "./ui";
import { Tile } from "./Tile";
import { Icon, type IconName } from "./icons";
import { when, type Item } from "./library";
import { libraryItems, refreshLibrary, setFavorite } from "./libraryStore";
import { api } from "./api";
import { addToAlbum, createAlbum, loadAlbums, type Album } from "./albums";
import { refreshAlbums } from "./albumsStore";
import { prepareShare, saveItems } from "./outbox";
import { setViewerList } from "./viewerList";
import { moveTo, type Folder } from "./moveFolder";
import { deleteForever, lockedThumbUri } from "./lockedFolder";
import { withMotion } from "./motionParts";
import { sharedThumbUri } from "./shareItems";
import { ensureShares } from "./sharesStore";
import type { Share } from "./shares";
import { ShareAddDialog } from "./ShareAddDialog";
import { LinkDialog } from "./LinkDialog";
import { sharingAllowed } from "./sigkey";
import { session } from "./session";
import { radius, text } from "./tokens";
import { Loading } from "./Loader";
import { Veil } from "./veil";
import { GridLayout, keepGridPositions, metricsOf } from "./gridLayout";
import { CreateSheet } from "./CreateSheet";
import { LIMITS, refusal, type CreateKind } from "@edit/create";
import { locale, t, tn } from "./i18n";

const GAP = 4;

/** An extra action for the selection bar, e.g. "Remove from album". Returns the message to show. */
export interface ExtraAction {
  icon: IconName; label: string; run: (ids: string[]) => Promise<string | void>;
  /** asked first, for what can't be undone: [title, text, button] */
  confirm?: (n: number) => [string, string, string];
}

interface Props {
  items: Item[] | null;
  error?: string;
  loading: boolean;
  onRefresh: () => void;
  /** shown above the grid when nothing is selected */
  header: ReactNode;
  /** scrolls with the grid, above its first day (the memories row) */
  top?: ReactNode;
  empty: ReactNode;
  /** extra space below the grid, e.g. for a navigation bar */
  bottom?: number;
  /** a floating button, hidden while selecting */
  fab?: ReactNode;
  /** a navigation bar at the bottom; the selection actions take its place while selecting */
  nav?: ReactNode;
  extraAction?: ExtraAction;
  /** replaces the usual selection actions (the trash: Restore, Delete forever); a tap then selects instead of opening */
  actions?: ExtraAction[];
  /** passed to the viewer, so swiping stays inside this album */
  album?: string;
  /** one grid in the given order (search results, best first), without day headings */
  flat?: boolean;
  /** with flat: the items from index at on get their own part with this heading (search: the similar photos) */
  split?: { at: number; heading: ReactNode };
  /** scrolls with the grid, below it (search: "More similar photos") */
  footer?: ReactNode;
  /** passed to the viewer: swiping stays inside these items (search results, a person) */
  within?: string;
  /** the archive (its selection offers Unarchive) or the locked folder (Share, Save, Move out, Delete forever; its
   *  thumbnails decrypted into memory only, lockedFolder.ts) */
  folder?: "archive" | "locked";
  /** a shared album's photos (shareItems.ts): thumbnails decrypted into memory, the viewer inside the share, and the
   *  selection offers Share, Save to phone and the extra action (Take out) only */
  shared?: string;
  /** with shared: more selection actions after Save to phone (Save to my library) */
  sharedActions?: ExtraAction[];
}

/** What a move says: how many moved, and how many couldn't (partly failed). */
function movedNote(to: Folder, moved: number, failed: number): string {
  const done = to === "locked" ? tn(moved, "Moved {n} item to the locked folder.", "Moved {n} items to the locked folder.")
    : to === "archive" ? tn(moved, "Archived {n} item.", "Archived {n} items.")
    : tn(moved, "Moved {n} item back to Photos.", "Moved {n} items back to Photos.");
  return failed ? `${done} ${tn(failed, "{n} item couldn't be moved. Try again.", "{n} items couldn't be moved. Try again.")}` : done;
}

/** The timeline: day headings, square tiles, and selection as in Google Photos (long press, then tap; Back ends it)
 *  with the actions Share, Add to album, Save to phone, Trash and an optional extra one. */
/** One row of tiles; renders again only when its items, the tile size or their selection change. */
const Row = memo(function Row(p: { row: Item[]; size: number; selecting: boolean; sel: string; onPress: (it: Item) => void; onLongPress: (it: Item) => void; onShown: (id: string) => void; thumb?: (it: Item) => Promise<string | null> }) {
  return (
    <View style={st.row}>
      {p.row.map((it, i) => <Tile key={it.id} item={it} size={p.size} selecting={p.selecting} selected={p.sel[i] === "1"} onPress={p.onPress} onLongPress={p.onLongPress} onShown={p.onShown} thumb={p.thumb} />)}
    </View>
  );
});

/** What the first load of each place says. */
const opening = (within: string): string | undefined => ({ search: t("Searching…"), trash: t("Opening the trash…"), person: t("Loading people…") } as Record<string, string>)[within];

export function Gallery({ items, error, loading, onRefresh, header, top, empty, bottom = 0, fab, nav, extraAction, actions, album, flat, split, footer, within, folder, shared, sharedActions }: Props) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<{ label: string; progress: number } | null>(null);
  const [note, setNote] = useState<{ text: string; undo?: () => void } | null>(null);
  const [albumPicker, setAlbumPicker] = useState(false);
  const [asking, setAsking] = useState<ExtraAction | null>(null);
  const [more, setMore] = useState(false);
  // a collage or animation from the selection (CreateSheet.tsx): only photos that qualify (@edit/create), never from the trash
  const [creating, setCreating] = useState<{ kind: CreateKind; items: Item[] } | null>(null);
  const [makeMenu, setMakeMenu] = useState(false);
  const selecting = selected.size > 0;
  const locked = folder === "locked";

  // only what is shown stays selected (a new search, an item gone): every action and the count are about what is seen
  useEffect(() => {
    setSelected((s) => {
      if (!s.size) return s;
      const shown = new Set((items ?? []).map((i) => i.id));
      const kept = [...s].filter((id) => shown.has(id));
      return kept.length === s.size ? s : new Set(kept);
    });
  }, [items]);

  // the system Back gesture ends a selection first
  useFocusEffect(useCallback(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (selected.size) { setSelected(new Set()); return true; }
      return false;
    });
    return () => sub.remove();
  }, [selected]));

  const cols = width >= 900 ? 6 : width >= 600 ? 4 : 3;
  const size = Math.floor((width - inset.left - inset.right - GAP * (cols + 1)) / cols);
  const sections = useMemo((): { title: string; data: Item[][]; heading?: boolean }[] => {
    if (flat) {
      const rowsOf = (list: Item[]) => {
        const rows: Item[][] = [];
        for (let i = 0; i < list.length; i += cols) rows.push(list.slice(i, i + cols));
        return rows;
      };
      const list = items ?? [];
      const at = split ? Math.min(Math.max(split.at, 0), list.length) : list.length;
      const parts: { title: string; data: Item[][]; heading?: boolean }[] = [];
      if (at > 0) parts.push({ title: "", data: rowsOf(list.slice(0, at)) });
      if (at < list.length) parts.push({ title: "", data: rowsOf(list.slice(at)), heading: true });
      return parts;
    }
    const dayFmt = new Intl.DateTimeFormat(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const days = new Map<string, Item[]>();
    for (const it of items ?? []) {
      const key = new Date(when(it)).toDateString();
      (days.get(key) ?? days.set(key, []).get(key)!).push(it);
    }
    return [...days.entries()].map(([day, list]) => {
      const rows: Item[][] = [];
      for (let i = 0; i < list.length; i += cols) rows.push(list.slice(i, i + cols));
      return { title: dayFmt.format(new Date(day)), data: rows };
    });
  }, [items, cols, flat, split?.at]);

  // where every line is, for the list: added up from the heights, never from what it measured before (gridLayout.ts)
  const layout = useRef<GridLayout | null>(null);
  layout.current ??= new GridLayout();
  layout.current.set(sections, size + GAP);
  const list = useCallback((l: SectionList<Item[], { title: string; heading?: boolean }> | null) => {
    const metrics = l && metricsOf(l);
    if (metrics) keepGridPositions(metrics, layout.current!);
  }, []);

  // The first screen appears only once its pictures are decoded, at most VEIL_MAX later (veil.ts)
  const [veiled, setVeiled] = useState(true);
  const veiler = useRef<Veil | null>(null);
  veiler.current ??= new Veil(() => setVeiled(false), VEIL_MAX);
  const shown = useCallback((id: string) => veiler.current!.shown(id), []);
  useEffect(() => {
    if (!items) return;
    const rowsOnScreen = Math.ceil(height / Math.max(1, size)) + 1;
    veiler.current!.update(sections.flatMap((sec) => sec.data).slice(0, rowsOnScreen).flat());
  }, [items, sections]);
  useEffect(() => () => veiler.current?.dispose(), []);
  const veil = veiled && !!items && items.length > 0;

  // a long press starts (or extends) the selection, with the system's own long-press vibration
  const hold = useCallback((it: Item) => { N.haptic(); toggle(it); }, []);
  const toggle = useCallback((it: Item) => setSelected((s) => {
    const n = new Set(s);
    n.has(it.id) ? n.delete(it.id) : n.add(it.id);
    return n;
  }), []);
  // read through refs, so press keeps its identity and a tile renders again only when what it shows changes
  const live = useRef({ selected, items });
  live.current = { selected, items };
  const press = useCallback((it: Item) => {
    if (live.current.selected.size || actions) toggle(it);
    else if (!it.broken) {
      if (within || folder || shared) setViewerList((live.current.items ?? []).map((i) => i.id));
      router.push({ pathname: "/photo/[id]", params: shared ? { id: it.id, shared } : album ? { id: it.id, album } : within || folder ? { id: it.id, within: folder ?? within } : { id: it.id } });
    }
  }, [toggle, album, actions, within, folder, shared]);

  const picked = () => (items ?? []).filter((i) => selected.has(i.id) && !i.broken);
  // the selected items as a slideshow, in the grid's order (app/slideshow.tsx); the selection ends
  const slideshow = () => { const l = picked(); setSelected(new Set()); startSlideshow(l, { within: locked ? "locked" : undefined, shared }); };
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

  const share = async () => {
    let ready: { send: () => Promise<boolean> } | undefined;
    await run(t("Preparing to share"), async (p) => { ready = await prepareShare(picked(), p); });
    if (ready) { await ready.send(); setSelected(new Set()); }
  };
  const save = () => run(t("Saving to this phone"), async (p) => {
    const list = picked();
    await saveItems(list, p);
    setSelected(new Set());
    // photos go to Pictures, videos to Movies (outbox.ts): the note names where they are
    const videos = list.filter((i) => i.kind === "video").length;
    if (!videos) return tn(list.length, "Saved {n} item to Pictures › Cipherfilm.", "Saved {n} items to Pictures › Cipherfilm.");
    if (videos === list.length) return tn(list.length, "Saved {n} video to Movies › Cipherfilm.", "Saved {n} videos to Movies › Cipherfilm.");
    return tn(list.length, "Saved {n} item to Pictures and Movies › Cipherfilm.", "Saved {n} items to Pictures and Movies › Cipherfilm.");
  });
  const trash = () => run(t("Moving to the trash"), async () => {
    const picked = [...selected];
    // a motion photo's video goes and comes back with it (motionParts.ts); the note counts what was picked
    const ids = withMotion(picked, "library");
    for (let i = 0; i < ids.length; i += 500) await api("POST", "/api/items/trash", { item_ids: ids.slice(i, i + 500) });
    setSelected(new Set());
    await refreshLibrary();
    refreshAlbums();
    setNote({
      text: tn(picked.length, "Moved {n} item to the trash.", "Moved {n} items to the trash."),
      undo: () => run(t("Restoring"), async () => {
        for (let i = 0; i < ids.length; i += 500) await api("POST", "/api/items/restore", { item_ids: ids.slice(i, i + 500) });
        await refreshLibrary();
        refreshAlbums();
      }),
    });
  });
  const allFav = picked().length > 0 && picked().every((i) => i.favorite);
  const favorite = () => run(allFav ? t("Removing from favorites") : t("Adding to favorites"), async () => {
    const ids = picked().map((i) => i.id);
    await setFavorite(ids, !allFav);
    setSelected(new Set());
    return allFav ? tn(ids.length, "Removed {n} item from favorites.", "Removed {n} items from favorites.") : tn(ids.length, "Added {n} item to favorites.", "Added {n} items to favorites.");
  });
  // archive, unarchive, into the locked folder and out of it: inside each item's encrypted metadata (moveFolder.ts)
  const move = (to: Folder) => run(to === "locked" ? t("Moving to the locked folder") : to === "archive" ? t("Archiving") : t("Moving back to Photos"), async (p) => {
    setMore(false);
    const list = picked();
    const r = await moveTo(list, to, p);
    setSelected(new Set());
    await refreshLibrary();
    return movedNote(to, r.moved.length, r.failed);
  });
  const forever: ExtraAction = {
    icon: "trash", label: t("Delete forever"),
    confirm: (n) => [tn(n, "Delete {n} item forever?", "Delete {n} items forever?"), tn(n, "Items in the locked folder don't go to the trash. It is deleted from the server now and can't be restored, not even from a backup made after today.", "Items in the locked folder don't go to the trash. They are deleted from the server now and can't be restored, not even from a backup made after today."), t("Delete forever")],
    run: async (ids) => {
      await deleteForever(ids);
      await refreshLibrary();
      refreshAlbums();
      return tn(ids.length, "Deleted {n} item permanently.", "Deleted {n} items permanently.");
    },
  };

  // a shared album: through the add dialog (places, originals); the owner's own album gets them in its share too
  const [toShare, setToShare] = useState<{ share: Share; items: Item[] } | null>(null);
  const [linkFor, setLinkFor] = useState<Item[] | null>(null);
  const intoAlbum = (a: Album, sh?: Share) => run(t("Adding to the album"), async () => {
    setAlbumPicker(false);
    const list = picked();
    const ids = list.map((i) => i.id);
    if (!sh || sh.state === "owner") await addToAlbum(a.id, ids);
    setSelected(new Set());
    refreshAlbums();
    if (sh && sh.canAdd) { setToShare({ share: sh, items: list }); return; }
    return tn(ids.length, "Added {n} item to {album}.", "Added {n} items to {album}.", { album: a.name });
  });

  const startCreate = (kind: CreateKind) => {
    setMore(false); setMakeMenu(false);
    const list = (items ?? []).filter((i) => selected.has(i.id));
    const why = refusal(list, kind);
    const { min, max } = LIMITS[kind];
    if (why === "unusable") setNote({ text: kind === "collage" ? t("Only photos can go into a collage. Videos, and items that couldn't be verified, can't.") : t("Only photos can go into an animation. Videos, and items that couldn't be verified, can't.") });
    else if (why) setNote({ text: kind === "collage" ? t("Choose {min} to {max} photos for a collage.", { min, max }) : t("Choose {min} to {max} photos for an animation.", { min, max }) });
    else setCreating({ kind, items: list });
  };
  const created = async (lockedResult: boolean) => {
    const kind = creating?.kind;
    setSelected(new Set());
    await refreshLibrary().catch(() => {});
    setNote({ text: kind === "collage" ? (lockedResult ? t("Collage added to the locked folder.") : t("Collage added to your library.")) : (lockedResult ? t("Animation added to the locked folder.") : t("Animation added to your library.")) });
  };
  const makeItems = (
    <>
      <List.Item title={t("Make a collage")} description={t("2 to 9 photos in one picture.")} onPress={() => startCreate("collage")}
        left={() => <View style={st.moreIcon}><Icon name="collage" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
      <List.Item title={t("Make an animation")} description={t("2 to 30 photos as a short looping video.")} onPress={() => startCreate("animation")}
        left={() => <View style={st.moreIcon}><Icon name="video" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
    </>
  );

  const runAction = (a: ExtraAction) => run(a.label, async () => {
    const msg = await a.run([...selected]);
    setSelected(new Set());
    return msg;
  });

  const extra = extraAction && (() => run(extraAction.label, async () => {
    const msg = await extraAction.run([...selected]);
    setSelected(new Set());
    return msg;
  }));

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      {selecting ? (
        <View style={[st.selhead, { paddingTop: inset.top + 8, paddingLeft: inset.left + 16 }]}>
          <View style={[st.countpill, { backgroundColor: th.colors.surfaceVariant }]}>
            <Pressable onPress={() => setSelected(new Set())} accessibilityRole="button" accessibilityLabel={t("End selection")} hitSlop={8} style={st.pillx}>
              <Icon name="x" size={22} color={th.colors.onSurface} />
            </Pressable>
            <Text variant="titleMedium" style={{ fontVariant: ["tabular-nums"], marginRight: 16 }} accessibilityLiveRegion="polite">{selected.size}</Text>
          </View>
          {/* all of what is shown: a person's photos, an album, search results */}
          <Pressable onPress={() => { const all = (items ?? []).filter((i) => !i.broken); setSelected(selected.size >= all.length ? new Set() : new Set(all.map((i) => i.id))); }}
            accessibilityRole="button" hitSlop={8} style={[st.countpill, { backgroundColor: th.colors.surfaceVariant, marginLeft: 8, paddingHorizontal: 16 }]}>
            <Text variant="labelLarge">{selected.size >= (items ?? []).filter((i) => !i.broken).length ? t("Select none") : t("Select all")}</Text>
          </Pressable>
        </View>
      ) : header}
      <SectionList
        ref={list}
        sections={sections}
        keyExtractor={(row) => row[0].id}
        stickySectionHeadersEnabled={false}
        extraData={selected}
        contentContainerStyle={{ paddingHorizontal: GAP + inset.left, paddingBottom: inset.bottom + bottom + (selecting ? 160 : 96), flexGrow: 1 }}
        refreshControl={<RefreshControl refreshing={loading && !!items} onRefresh={onRefresh} enabled={!selecting} colors={[th.colors.primary]} progressBackgroundColor={th.colors.elevation.level1} />}
        renderSectionHeader={({ section }) => (section.heading ? <>{split?.heading}</> : section.title ?<Text style={[st.day, text.heading]}>{section.title}</Text> : <View style={{ height: 8 }} />)}
        renderItem={({ item: row }) => (
          <Row row={row} size={size} selecting={selecting} sel={row.map((it) => (selected.has(it.id) ? "1" : "0")).join("")} onPress={press} onLongPress={hold} onShown={shown} thumb={locked ? lockedThumbUri : shared ? sharedThumbUri : undefined} />
        )}
        ListHeaderComponent={error || top ? <>{error ? <View style={{ paddingTop: 8 }}><Problem>{error}</Problem></View> : null}{top}</> : undefined}
        ListFooterComponent={footer ? <>{footer}</> : undefined}
        ListEmptyComponent={items && !error ? <>{empty}</> : !items && !error ? <Loading label={opening(within ?? "") ?? (album ? t("Opening the album…") : t("Opening your library…"))} /> : undefined}
        initialNumToRender={12}
        maxToRenderPerBatch={6}
        updateCellsBatchingPeriod={30}
        windowSize={9}
        removeClippedSubviews
        style={veil ? { opacity: 0 } : undefined}
        importantForAccessibility={veil ? "no-hide-descendants" : "auto"}
      />
      {veil ? <View style={[StyleSheet.absoluteFill, st.veil]} pointerEvents="none"><Loading label={t("Decrypting your photos…")} /></View> : null}
      {selecting ? (
        <View style={[st.sheet, { backgroundColor: th.colors.surfaceVariant, paddingBottom: inset.bottom + 12 }]}>
          <View style={[st.grabber, { backgroundColor: th.colors.outline }]} />
          <View style={st.actions}>
            {actions ? actions.map((a) => (
              <Action key={a.label} icon={a.icon} label={a.label} onPress={() => (a.confirm ? setAsking(a) : runAction(a))} />
            )) : shared ? (
              <>
                <Action icon="share" label={t("Share")} onPress={share} />
                <Action icon="download" label={t("Save to phone")} onPress={save} />
                <Action icon="slideshow" label={t("Slideshow")} onPress={slideshow} />
                {sharedActions?.map((a) => <Action key={a.label} icon={a.icon} label={a.label} onPress={() => runAction(a)} />)}
                {extraAction && extra ? <Action icon={extraAction.icon} label={extraAction.label} onPress={extra} /> : null}
              </>
            ) : locked ? (
              <>
                <Action icon="share" label={t("Share")} onPress={share} />
                <Action icon="download" label={t("Save to phone")} onPress={save} />
                <Action icon="slideshow" label={t("Slideshow")} onPress={slideshow} />
                <Action icon="unlock" label={t("Move out")} onPress={() => move("library")} />
                <Action icon="collage" label={t("Make")} onPress={() => setMakeMenu(true)} />
                <Action icon="trash" label={t("Delete forever")} onPress={() => setAsking(forever)} />
              </>
            ) : (
              <>
                <Action icon="share" label={t("Share")} onPress={share} />
                <Action icon={allFav ? "heartOn" : "heart"} label={allFav ? t("Unfavorite") : t("Favorite")} onPress={favorite} />
                <Action icon="folderPlus" label={t("Add to album")} onPress={() => setAlbumPicker(true)} />
                <Action icon="download" label={t("Save to phone")} onPress={save} />
                <Action icon="trash" label={t("action|Trash")} onPress={trash} />
                <Action icon="more" label={t("More")} onPress={() => setMore(true)} />
              </>
            )}
          </View>
        </View>
      ) : <>{fab}{nav}</>}
      <Portal>
        <Dialog visible={!!busy} dismissable={false}>
          <Dialog.Content>
            <Text variant="bodyLarge" style={{ marginBottom: 12 }}>{busy?.label}…</Text>
            <ProgressBar progress={busy?.progress ?? 0} indeterminate={!busy?.progress} color={th.colors.primary} style={{ height: 5, borderRadius: 3, backgroundColor: th.colors.outlineVariant }} />
            <Text variant="bodySmall" style={{ marginTop: 12, color: th.colors.onSurfaceVariant }}>{t("Photos are decrypted on this phone. Shared and saved copies are not encrypted.")}</Text>
          </Dialog.Content>
        </Dialog>
        <AlbumPicker visible={albumPicker} onDismiss={() => setAlbumPicker(false)} onPick={intoAlbum} />
        <LinkDialog visible={!!linkFor} selection={linkFor ?? []} onDismiss={() => { setLinkFor(null); setSelected(new Set()); }} onNote={(m) => setNote({ text: m })} />
        <ShareAddDialog visible={!!toShare} share={toShare?.share ?? null} items={toShare?.items ?? []} onDismiss={() => setToShare(null)}
          onDone={(m) => { setToShare(null); setNote({ text: m }); }} />
        <Dialog visible={more} onDismiss={() => setMore(false)}>
          <Dialog.Title>{tn(selected.size, "{n} item", "{n} items")}</Dialog.Title>
          <Dialog.Content style={{ paddingHorizontal: 0 }}>
            {extraAction && extra ? (
              <List.Item title={extraAction.label} onPress={() => { setMore(false); extra(); }}
                left={() => <View style={st.moreIcon}><Icon name={extraAction.icon} color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            ) : null}
            {folder === "archive" ? (
              <List.Item title={t("Unarchive")} description={t("Back to the photos grid.")} onPress={() => move("library")}
                left={() => <View style={st.moreIcon}><Icon name="unarchive" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            ) : (
              <List.Item title={t("Archive")} description={t("Out of the photos grid and On this day; still in albums, search and the map.")} descriptionNumberOfLines={5} onPress={() => move("archive")}
                left={() => <View style={st.moreIcon}><Icon name="archive" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            )}
            <List.Item title={t("Slideshow")} onPress={() => { setMore(false); slideshow(); }}
              left={() => <View style={st.moreIcon}><Icon name="slideshow" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            <List.Item title={t("Move to locked folder")} description={t("Shown only in the locked folder, after your fingerprint or screen lock. Nothing of it is kept on this phone.")} descriptionNumberOfLines={5} onPress={() => move("locked")}
              left={() => <View style={st.moreIcon}><Icon name="lock" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            {makeItems}
            {sharingAllowed(session().me) ? (
              <List.Item title={t("Make a link")} description={tn(selected.size, "Anyone with the link can view this item, without an account. End-to-end encrypted.", "Anyone with the link can view these {n} items, without an account. End-to-end encrypted.")} descriptionNumberOfLines={4}
                onPress={() => { setMore(false); setLinkFor(picked()); }}
                left={() => <View style={st.moreIcon}><Icon name="share" color={th.colors.primary} /></View>} style={{ minHeight: 56 }} />
            ) : null}
          </Dialog.Content>
          <Dialog.Actions><Button onPress={() => setMore(false)}>{t("Cancel")}</Button></Dialog.Actions>
        </Dialog>
        <Dialog visible={makeMenu} onDismiss={() => setMakeMenu(false)}>
          <Dialog.Title>{tn(selected.size, "{n} item", "{n} items")}</Dialog.Title>
          <Dialog.Content style={{ paddingHorizontal: 0 }}>{makeItems}</Dialog.Content>
          <Dialog.Actions><Button onPress={() => setMakeMenu(false)}>{t("Cancel")}</Button></Dialog.Actions>
        </Dialog>
        {asking?.confirm ? (() => {
          const [title, text, button] = asking.confirm(selected.size);
          return (
            <Dialog visible onDismiss={() => setAsking(null)}>
              <Dialog.Title>{title}</Dialog.Title>
              <Dialog.Content><Text variant="bodyMedium">{text}</Text></Dialog.Content>
              <Dialog.Actions>
                <Button onPress={() => setAsking(null)}>{t("Cancel")}</Button>
                <Button textColor={th.colors.error} onPress={() => { const a = asking; setAsking(null); runAction(a); }}>{button}</Button>
              </Dialog.Actions>
            </Dialog>
          );
        })() : null}
      </Portal>
      {creating ? <CreateSheet kind={creating.kind} items={creating.items} onClose={() => setCreating(null)} onCreated={created} /> : null}
      <Snackbar visible={!!note} onDismiss={() => setNote(null)} duration={5000} style={{ marginBottom: inset.bottom + bottom + (selecting ? 140 : 80) }}
        action={note?.undo ? { label: t("Undo"), onPress: () => { const u = note.undo!; setNote(null); u(); } } : undefined}>
        {note?.text}
      </Snackbar>
    </View>
  );
}

function Action({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  const th = useAppTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} android_ripple={{ color: th.colors.primaryContainer, borderless: true }} style={st.action}>
      <Icon name={icon} size={26} color={th.colors.onSurface} />
      <Text variant="labelMedium" style={{ textAlign: "center", marginTop: 8 }} numberOfLines={2}>{label}</Text>
    </Pressable>
  );
}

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
        <ScrollView>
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 24, paddingVertical: 12 }}>
            <TextInput mode="outlined" outlineStyle={{ borderRadius: radius.control }} dense label={t("New album")} value={name} onChangeText={setName} style={{ flex: 1 }} onSubmitEditing={() => name.trim() && create()} />
            <Button mode="contained" onPress={create} disabled={!name.trim()}>{t("Create")}</Button>
          </View>
        </ScrollView>
      </Dialog.ScrollArea>
      <Dialog.Actions><Button onPress={onDismiss}>{t("Cancel")}</Button></Dialog.Actions>
    </Dialog>
  );
}

/** The longest the first screen waits for its pictures before it shows what is there. */
const VEIL_MAX = 12_000;

const st = StyleSheet.create({
  veil: { justifyContent: "center", alignItems: "center" },
  day: { paddingTop: 20, paddingBottom: 8, paddingHorizontal: 4 },
  row: { flexDirection: "row", gap: GAP, marginBottom: GAP },
  selhead: { paddingBottom: 12, flexDirection: "row", alignItems: "center" },
  countpill: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", height: 48, borderRadius: 24, gap: 12 },
  pillx: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  sheet: { position: "absolute", left: 0, right: 0, bottom: 0, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 10 },
  grabber: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, marginBottom: 8, opacity: 0.6 },
  actions: { flexDirection: "row", justifyContent: "space-around", paddingHorizontal: 4 },
  moreIcon: { justifyContent: "center", marginLeft: 16 },
  action: { flex: 1, maxWidth: 120, minHeight: 80, alignItems: "center", justifyContent: "flex-start", paddingVertical: 8, borderRadius: 12 },
});
