import { useEffect, useMemo, useState } from "react";
import { archived } from "@edit/folders";
import { NoticesButton } from "../NoticesButton";
import { FlatList, Pressable, RefreshControl, StyleSheet, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, FAB, List, Portal, Text, TextInput } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NAV_HEIGHT, NavBar } from "../NavBar";
import { Icon } from "../icons";
import { type Item } from "../library";
import { ThumbView } from "../../modules/cf-native/src/CfNativeModule";
import { refreshLibrary, useLibrary } from "../libraryStore";
import { refreshAlbums, useAlbums } from "../albumsStore";
import { createAlbum, type Album } from "../albums";
import { Problem, useAppTheme, Dialog } from "../ui";
import { radius, text } from "../tokens";
import { busyIcon, Loading } from "../Loader";
import { t, tn } from "../i18n";
import { CardRow } from "../CardRow";
import { tripTitle, useTrips } from "../trips";
import { highlights } from "@memories/recap";
import { savedAs } from "@memories/trips";
import { refreshShares, useShares } from "../sharesStore";
import type { Share } from "../shares";
import { useSession } from "../session";
import { serverShares } from "../sigkey";
import { invitationsOf, withMeOf } from "../shareLists";

const GAP = 12;
// Favorites sits first in the grid, like an album
const FAVORITES: Album = { id: "favorites", name: "Favorites", itemIds: [] };
// then the archive and the locked folder (no cover and no count: nothing of it shows outside it)
const ARCHIVE: Album = { id: "archive", name: "Archive", itemIds: [] };
const LOCKED: Album = { id: "locked", name: "Locked folder", itemIds: [] };

/** All albums as a grid of covers (the newest photo in each); names are decrypted on the phone. */
export default function Albums() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { albums, error, loading } = useAlbums();
  const { items } = useLibrary();
  const [creating, setCreating] = useState(false);
  // shared albums (docs/SHARING.md section 3.3): invitations on top, the albums shared with this account after its own
  const { me } = useSession();
  const { shares } = useShares();
  const sharing = serverShares(me);
  useEffect(() => { refreshAlbums(); if (!items) refreshLibrary(); if (sharing) refreshShares().catch(() => {}); }, []);
  // albums and libraries shared with this account (a partner share: someone's whole library, view only)
  const invitations = invitationsOf(shares);
  const withMe = withMeOf(shares);
  const ownShares = useMemo(() => new Map((shares ?? []).filter((x) => x.state === "owner").map((x) => [x.id, x])), [shares]);
  const byId = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items]);
  // suggested albums: trips found on this phone (trips.ts), under the person's own albums
  const trips = useTrips(items);
  const tripCards = useMemo(() => (trips ?? []).map((tr) => ({
    key: tr.key, cover: highlights(tr.items, 1)[0] ?? tr.items[0], title: tripTitle(tr),
    sub: tn(tr.items.length, "{n} item", "{n} items") + (savedAs(tr, albums ?? []) ? ` · ${t("Saved")}` : ""),
    onPress: () => router.push({ pathname: "/trip/[key]", params: { key: tr.key } }),
  })), [trips, albums]);
  const cols = width >= 900 ? 4 : width >= 600 ? 3 : 2;
  const size = Math.floor((width - inset.left - inset.right - 16 * 2 - GAP * (cols - 1)) / cols);

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Content title={t("Albums")} titleStyle={text.page} />
        <Appbar.Action icon="trash" accessibilityLabel={t("Trash")} onPress={() => router.push("/trash")} />
        <NoticesButton />
              <Appbar.Action icon="user" accessibilityLabel={t("Account")} onPress={() => router.push("/account")} />
      </Appbar.Header>
      <FlatList
        data={albums ? [FAVORITES, ARCHIVE, LOCKED, ...albums, ...withMe.map(asAlbum)] : []}
        key={cols}
        numColumns={cols}
        keyExtractor={(a) => a.id}
        columnWrapperStyle={cols > 1 ? { gap: GAP } : undefined}
        contentContainerStyle={{ paddingHorizontal: 16 + inset.left, paddingBottom: inset.bottom + NAV_HEIGHT + 96, gap: 20, flexGrow: 1 }}
        refreshControl={<RefreshControl refreshing={loading && !!albums} onRefresh={() => { refreshAlbums(); refreshLibrary(); if (sharing) refreshShares().catch(() => {}); }} colors={[th.colors.primary]} progressBackgroundColor={th.colors.elevation.level1} />}
        ListHeaderComponent={error || invitations.length ? (
          <>
            {error ? <Problem>{error}</Problem> : null}
            {invitations.length ? <Invitations list={invitations} /> : null}
          </>
        ) : undefined}
        ListFooterComponent={albums ? (
          <>
            {!albums.length && !error ? <Empty onCreate={() => setCreating(true)} /> : null}
            <CardRow title={t("Trips")} note={t("Suggested from when and where your photos were taken, worked out on this phone. Save one to keep it as an album.")} cards={tripCards} size={140} />
          </>
        ) : undefined}
        // the first load (names are decrypted on the phone): the badge, not a blank page; the pull-to-refresh spinner
        // above is for the loads after it
        ListEmptyComponent={!albums && !error ? <Loading label={t("Opening your albums…")} /> : undefined}
        renderItem={({ item: a }) => {
          if (a === FAVORITES) return <Special title={t("Favorites")} icon="heart" size={size} items={(items ?? []).filter((i) => i.favorite && !i.broken)} onPress={() => router.push("/favorites")} />;
          if (a === ARCHIVE) return <Special title={t("Archive")} icon="archive" size={size} items={archived(items ?? [])} onPress={() => router.push("/archive")} />;
          if (a === LOCKED) return <Special title={t("Locked folder")} icon="lock" size={size} onPress={() => router.push("/locked")} />;
          const theirs = withMe.find((x) => x.id === a.id);
          if (theirs) return <SharedCover share={theirs} size={size} />;
          const shown = a.itemIds.map((id) => byId.get(id)).filter((i): i is Item => !!i && !i.broken);
          return <Cover album={a} cover={shown[shown.length - 1]} count={shown.length} size={size} share={ownShares.get(a.id)} />;
        }}
      />
      <FAB icon="plus" label={t("New album")} onPress={() => setCreating(true)} accessibilityLabel={t("Create an album")}
        style={[st.fab, { right: 16 + inset.right, bottom: 16 + inset.bottom + NAV_HEIGHT, backgroundColor: th.colors.primary }]} color={th.colors.onPrimary} />
      <Portal><NameDialog visible={creating} title={t("New album")} action={t("Create")} onDismiss={() => setCreating(false)}
        onSubmit={async (name) => { const a = await createAlbum(name); await refreshAlbums(); setCreating(false); router.push({ pathname: "/album/[id]", params: { id: a.id } }); }} /></Portal>
      <NavBar current="albums" />
    </View>
  );
}

const asAlbum = (x: Share): Album => ({ id: x.id, name: x.name, itemIds: [] });

/** The invitations waiting for this account: each opens the invitation (checked first) with Accept and Decline. */
function Invitations({ list }: { list: Share[] }) {
  const th = useAppTheme();
  return (
    <View style={{ marginTop: 8, borderRadius: radius.card, backgroundColor: th.colors.primaryContainer }}>
      <List.Subheader style={{ color: th.colors.onPrimaryContainer }}>{t("Invitations")}</List.Subheader>
      {list.map((x) => (
        <List.Item key={x.id} title={x.problem ? t("An invitation that couldn't be verified") : x.kind === "partner" ? t("{email} wants to share their library with you", { email: x.ownerEmail }) : x.name}
          titleNumberOfLines={2} description={x.kind === "partner" ? t("Their photos, view only") : t("From {email}", { email: x.ownerEmail })}
          onPress={() => router.push({ pathname: "/shared/[id]", params: { id: x.id } })}
          left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="users" color={th.colors.primary} /></View>} />
      ))}
    </View>
  );
}

/** A shared album someone else owns: the owner and a small shared mark (its photos load when it is opened). */
function SharedCover({ share, size }: { share: Share; size: number }) {
  const th = useAppTheme();
  return (
    <Pressable onPress={() => router.push({ pathname: "/shared/[id]", params: { id: share.id } })} accessibilityRole="button"
      accessibilityLabel={share.kind === "partner" ? t("{email}'s library", { email: share.ownerEmail }) : t("{name}, shared by {email}", { name: share.name || t("Shared album"), email: share.ownerEmail })} style={{ width: size }}>
      {({ pressed }) => (
        <>
          <View style={[st.cover, { width: size, height: size, backgroundColor: th.colors.surfaceVariant, opacity: pressed ? 0.85 : 1 }]}>
            <Icon name={share.kind === "partner" ? "photos" : "albums"} size={32} color={th.colors.onSurfaceVariant} />
            <View style={[st.badge, { backgroundColor: th.colors.background }]}><Icon name="users" size={18} color={th.colors.primary} /></View>
          </View>
          {share.kind === "partner" ? (
            <>
              <Text numberOfLines={1} style={[text.name, { marginTop: 8 }]}>{t("{email}'s library", { email: share.ownerEmail })}</Text>
              <Text variant="bodySmall" numberOfLines={1} style={{ color: share.problem ? th.colors.error : th.colors.onSurfaceVariant }}>
                {share.problem ? t("Couldn't be verified") : tn(share.itemCount, "{n} item", "{n} items")}
              </Text>
            </>
          ) : (
            <>
              <Text numberOfLines={1} style={[text.name, { marginTop: 8 }]}>{share.problem ? t("Shared album") : share.name}</Text>
              <Text variant="bodySmall" numberOfLines={1} style={{ color: share.problem ? th.colors.error : th.colors.onSurfaceVariant }}>
                {share.problem ? t("Couldn't be verified") : t("From {email}", { email: share.ownerEmail })}
              </Text>
            </>
          )}
        </>
      )}
    </Pressable>
  );
}

function Cover({ album, cover, count, size, share }: { album: Album; cover?: Item; count: number; size: number; share?: Share }) {
  const th = useAppTheme();
  const thumb = cover?.has_thumb && !cover.broken ? cover.id : undefined;
  return (
    <Pressable onPress={() => router.push({ pathname: share ? "/shared/[id]" : "/album/[id]", params: { id: album.id } })} accessibilityRole="button" accessibilityLabel={tn(count, "{name}, {n} item", "{name}, {n} items", { name: album.name })} style={{ width: size }}>
      {({ pressed }) => (
        <>
          <View style={[st.cover, { width: size, height: size, backgroundColor: th.colors.surfaceVariant, opacity: pressed ? 0.85 : 1 }]}>
            {thumb ? <ThumbView item={thumb} style={StyleSheet.absoluteFill} /> : <Icon name="albums" size={32} color={th.colors.onSurfaceVariant} />}
            {share ? <View style={[st.badge, { backgroundColor: th.colors.background }]}><Icon name="users" size={18} color={th.colors.primary} /></View> : null}
          </View>
          <Text numberOfLines={1} style={[text.name, { marginTop: 8 }]}>{album.name}</Text>
          <Text variant="bodySmall" numberOfLines={1} style={{ color: th.colors.onSurfaceVariant }}>
            {tn(count, "{n} item", "{n} items")}{share ? ` · ${t("Shared")}` : ""}
          </Text>
        </>
      )}
    </Pressable>
  );
}

/** A built-in collection above the albums (Favorites), with its newest photo as the cover. */
function Special({ title, icon, size, items, onPress }: { title: string; icon: "heart" | "archive" | "lock"; size: number; items?: Item[]; onPress: () => void }) {
  const th = useAppTheme();
  const cover = items?.[0];
  const thumb = cover?.has_thumb && !cover.broken ? cover.id : undefined;
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={items ? tn(items.length, "{name}, {n} item", "{name}, {n} items", { name: title }) : title} style={{ width: size }}>
      {({ pressed }) => (
        <>
          <View style={[st.cover, { width: size, height: size, backgroundColor: th.colors.primaryContainer, opacity: pressed ? 0.85 : 1 }]}>
            {thumb ? <ThumbView item={thumb} style={StyleSheet.absoluteFill} /> : null}
            <View style={[st.badge, { backgroundColor: th.colors.background }]}><Icon name={icon === "heart" ? "heartOn" : icon} size={18} color={th.colors.primary} /></View>
          </View>
          <Text numberOfLines={1} style={[text.name, { marginTop: 8 }]}>{title}</Text>
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{items ? tn(items.length, "{n} item", "{n} items") : t("Asks for your fingerprint or screen lock")}</Text>
        </>
      )}
    </Pressable>
  );
}

function Empty({ onCreate }: { onCreate: () => void }) {
  const th = useAppTheme();
  return (
    <View style={st.empty}>
      <View style={[st.disc, { backgroundColor: th.colors.primaryContainer }]}><Icon name="albums" size={30} color={th.colors.primary} /></View>
      <Text variant="headlineSmall" style={{ textAlign: "center", marginBottom: 8 }}>{t("No albums yet")}</Text>
      <Text variant="bodyMedium" style={{ textAlign: "center", color: th.colors.onSurfaceVariant, maxWidth: 320 }}>
        {t("Album names are encrypted too. A photo can be in any number of albums.")}
      </Text>
      <Button mode="text" onPress={onCreate} style={{ marginTop: 16 }}>{t("Create an album")}</Button>
    </View>
  );
}

/** A small dialog for an album name (new or renamed). */
export function NameDialog({ visible, title, action, initial = "", onDismiss, onSubmit }: { visible: boolean; title: string; action: string; initial?: string; onDismiss: () => void; onSubmit: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (visible) { setName(initial); setError(undefined); } }, [visible]);
  const go = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try { await onSubmit(name); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog visible={visible} onDismiss={onDismiss}>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Content>
        {error ? <Problem>{error}</Problem> : null}
        <TextInput mode="outlined" outlineStyle={{ borderRadius: radius.control }} label={t("Name")} value={name} onChangeText={setName} maxLength={100} onSubmitEditing={go} autoFocus />
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={onDismiss}>{t("Cancel")}</Button>
        <Button onPress={go} icon={busy ? busyIcon : undefined} disabled={!name.trim() || busy}>{action}</Button>
      </Dialog.Actions>
    </Dialog>
  );
}

const st = StyleSheet.create({
  cover: { borderRadius: radius.card, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  badge: { position: "absolute", left: 8, bottom: 8, width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  fab: { position: "absolute" },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, minHeight: 300 },
  disc: { width: 64, height: 64, borderRadius: 32, alignItems: "center", justifyContent: "center", marginBottom: 16 },
});
