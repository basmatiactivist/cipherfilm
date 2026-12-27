import { useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Appbar, Button, Menu, Portal, ProgressBar, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Gallery } from "../../Gallery";
import { Icon } from "../../icons";
import { Dialog, Problem, useAppTheme } from "../../ui";
import { text } from "../../tokens";
import { busyIcon, Loading } from "../../Loader";
import { t, tn } from "../../i18n";
import { refreshShareItems, refreshShares, shareById, takePendingAdd, hasPendingAdd, useShareItems, useShares } from "../../sharesStore";
import { accept, leave, renameShare, stopSharing, takeOut, type Share } from "../../shares";
import { deleteAlbum, removeFromAlbum, renameAlbum } from "../../albums";
import { refreshAlbums, useAlbums } from "../../albumsStore";
import { NameDialog } from "../albums";
import { startSlideshow } from "../../slideshowStart";
import { VerifyButton } from "../../VerifyButton";
import { ShareAddDialog } from "../../ShareAddDialog";
import { libraryItems, refreshLibrary, useLibrary, withoutLocked } from "../../libraryStore";
import { pickToShare } from "../../sharePick";
import { useSession } from "../../session";
import { BlockDialog, ReportDialog, reportSentNote } from "../../SafetyDialogs";
import type { Item } from "../../library";
import { CommentsButton, CommentsSheet } from "../../CommentsSheet";
import { openFor, refreshComments, unreadIn, useCommentsStore } from "../../comments";
import { keepable, keepShared, keptAlready, keptNote } from "../../keepShared";

const ID = /^[0-9a-f]{32}$/;

/** A shared album: everyone's photos, the add button where the role allows; for the owner also the album's own
 *  actions (Share, Rename, Stop sharing, Delete album: one screen for the album and its share); or the invitation
 *  (who, what, Verify encryption with the owner, Accept / Decline). */
export default function SharedAlbum() {
  const th = useAppTheme();
  const { id: param } = useLocalSearchParams<{ id: string }>();
  const id = ID.test(param ?? "") ? param! : "";
  const { shares, error, loading } = useShares();
  const { items, itemErrors } = useShareItems();
  const { me } = useSession();
  const sh = id ? shares?.find((s) => s.id === id) : undefined;
  useEffect(() => { if (!shares) refreshShares().catch(() => {}); }, []);
  useEffect(() => { if (sh && sh.key && sh.state !== "invited") refreshShareItems(sh.id).catch(() => {}); }, [sh?.id, sh?.state, sh?.epoch, !!sh?.key]);
  const [menu, setMenu] = useState(false);
  // the album's comments: loaded with the album, opened again when its share changes (a new key, members checked anew)
  const [talk, setTalk] = useState(false);
  const { entries: commentEntries } = useCommentsStore();
  const comments = sh ? commentEntries.get(sh.id) ?? null : null;
  useEffect(() => { if (sh && sh.kind === "album" && sh.key && !sh.problem && sh.state !== "invited") refreshComments(sh.id).catch(() => {}); }, [sh?.id, sh?.state, !!sh?.key]);
  useEffect(() => { if (sh) openFor(sh.id).catch(() => {}); }, [sh]);
  const [adding, setAdding] = useState<Item[] | null>(null);
  const [addMenu, setAddMenu] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  const [reporting, setReporting] = useState(false);
  // the owner's album behind the share: its photos not shared yet, renaming, stopping, deleting
  const { albums } = useAlbums();
  const album = sh?.state === "owner" && sh.kind === "album" ? albums?.find((a) => a.id === sh.id) : undefined;
  useEffect(() => { if (sh?.state === "owner" && !albums) refreshAlbums(); }, [sh?.state]);
  const [renaming, setRenaming] = useState(false);
  // after blocking the owner from here: blocking doesn't take anyone out, leaving does (asked once, in that dialog)
  const [afterBlock, setAfterBlock] = useState(false);
  const [ending, setEnding] = useState<"stop" | "delete" | null>(null);
  // "Save all to my library": how far (null: not running)
  const [keeping, setKeeping] = useState<{ done: number; total: number } | null>(null);
  const keepRun = useState({ cancelled: false })[0];
  // the account's own photos it moved into the locked folder show only there (they stay in the share for members)
  const { items: lib } = useLibrary();
  const raw = sh ? items.get(sh.id) ?? null : null;
  const list = useMemo(() => withoutLocked(raw), [raw, lib]);
  const inShare = useMemo(() => new Set((list ?? []).map((i) => i.id)), [list]);
  // photos in the owner's album that aren't in its share (added on a device that didn't share them)
  const notShared = useMemo(() => (album && list ? (lib ?? []).filter((i) => album.itemIds.includes(i.id) && !inShare.has(i.id) && !i.broken && !i.meta?.locked) : []), [album, list, lib, inShare]);

  // back from uploading for this album: what was uploaded is offered here
  useEffect(() => {
    if (!sh || !hasPendingAdd(sh.id)) return;
    (async () => {
      await refreshLibrary();
      const want = new Set(takePendingAdd(sh.id));
      const got = libraryItems().filter((i) => want.has(i.id));
      if (got.length) setAdding(got);
    })().catch(() => {});
  });

  const gone = !id || (!!shares && !sh);
  if (gone) {
    return (
      <View style={{ flex: 1, backgroundColor: th.colors.background }}>
        <Appbar.Header style={{ backgroundColor: th.colors.background }}>
          <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        </Appbar.Header>
        <View style={st.empty}><Text variant="bodyMedium" style={{ textAlign: "center", color: th.colors.onSurfaceVariant }}>{t("This shared album isn't there anymore.")}</Text></View>
      </View>
    );
  }
  if (!sh) return <View style={{ flex: 1, backgroundColor: th.colors.background }}>{error ? <Problem>{error}</Problem> : <Loading label={t("Opening the album…")} />}</View>;
  if (sh.state === "invited") return <Invitation sh={sh} />;

  const mineToRemove = (ids: string[]) => sh.state === "owner" ? ids : ids.filter((x) => list?.find((i) => i.id === x)?.share?.own);
  const doLeave = async () => {
    setBusy(true);
    try { await leave(sh, me!.user.id); await refreshShares(); setLeaving(false); setAfterBlock(false); router.back(); }
    catch (e) { setNote(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const ownCount = (list ?? []).filter((i) => i.share?.own).length;
  const owner = sh.state === "owner";
  const endAlbum = async () => {
    setBusy(true);
    try {
      // members lose it, their photos stay theirs; the album stays the owner's, private, unless deleted too
      await stopSharing(sh.id);
      if (ending === "delete") await deleteAlbum(sh.id);
      refreshShares().catch(() => {});
      await refreshAlbums();
      setEnding(null);
      if (ending === "delete") router.back(); else router.replace({ pathname: "/album/[id]", params: { id: sh.id } });
    } catch (e) { setNote(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  // someone's whole library shared with this account (docs/SHARING.md section 19): view only, never re-shared
  const partner = sh.kind === "partner";
  const title = partner ? t("{email}'s library", { email: sh.ownerEmail }) : sh.name || t("Shared album");
  const toKeep = (list ?? []).filter((i) => keepable(i) && !keptAlready(i));
  const keepAll = async () => {
    setMenu(false);
    keepRun.cancelled = false;
    setKeeping({ done: 0, total: Math.min(toKeep.length, 500) });
    try { setNote(keptNote(await keepShared(toKeep, (done, total) => setKeeping({ done, total }), keepRun))); }
    catch (e) { setNote(e instanceof Error ? e.message : t("That didn't work.")); }
    finally { setKeeping(null); }
  };

  return (
    <View style={{ flex: 1 }}>
      <Gallery
        items={sh.problem ? [] : list} error={sh.problem ? undefined : itemErrors.get(sh.id) ?? error ?? undefined} loading={loading} shared={sh.id}
        onRefresh={() => { refreshShares().catch(() => {}); refreshShareItems(sh.id).catch(() => {}); }}
        header={
          <Appbar.Header style={{ backgroundColor: th.colors.background }}>
            <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
            <Appbar.Content title={title} titleStyle={text.page} />
            {sh.canAdd && !sh.problem ? (
              <Menu visible={addMenu} onDismiss={() => setAddMenu(false)} anchor={<Appbar.Action icon="plus" accessibilityLabel={t("Add photos")} onPress={() => setAddMenu(true)} />}>
                <Menu.Item leadingIcon="photos" title={t("From your library")} onPress={() => { setAddMenu(false); router.push({ pathname: "/shared/pick", params: { id: sh.id } }); }} />
                <Menu.Item leadingIcon="upload" title={t("From this phone")} onPress={() => { setAddMenu(false); pickToShare(sh.id).catch(() => {}); }} />
              </Menu>
            ) : null}
            {!sh.problem && sh.key && sh.kind === "album" && comments && !comments.unsupported ? <CommentsButton count={unreadIn(sh.id, me?.user.id ?? "")} onPress={() => setTalk(true)} /> : null}
            <Appbar.Action icon="users" accessibilityLabel={owner ? t("Share") : t("People")} onPress={() => router.push({ pathname: "/shared/people", params: { id: sh.id } })} />
            {sh.state === "joined" || owner || toKeep.length || list?.length ? (
              <Menu visible={menu} onDismiss={() => setMenu(false)} anchor={<Appbar.Action icon="more" accessibilityLabel={partner ? t("Options") : t("Album options")} onPress={() => setMenu(true)} />}>
                {list?.length && !sh.problem ? <Menu.Item leadingIcon="slideshow" title={t("Slideshow")} onPress={() => { setMenu(false); startSlideshow(list, { shared: sh.id }); }} /> : null}
                {toKeep.length && !sh.problem ? <Menu.Item leadingIcon="cloud" title={t("Save all to my library")} onPress={keepAll} /> : null}
                {album ? <Menu.Item leadingIcon="edit" title={t("Rename")} onPress={() => { setMenu(false); setRenaming(true); }} /> : null}
                {owner && !partner ? <Menu.Item leadingIcon="slash" title={t("Stop sharing")} onPress={() => { setMenu(false); setEnding("stop"); }} /> : null}
                {album ? <Menu.Item leadingIcon="trash" title={t("Delete album")} onPress={() => { setMenu(false); setEnding("delete"); }} /> : null}
                {sh.state === "joined" ? <Menu.Item leadingIcon="logout" title={partner ? t("Stop seeing {email}'s library", { email: sh.ownerEmail }) : t("Leave album")} onPress={() => { setMenu(false); setLeaving(true); }} /> : null}
                {sh.state === "joined" ? <Menu.Item leadingIcon="flag" title={partner ? t("Report…") : t("Report album…")} onPress={() => { setMenu(false); setReporting(true); }} /> : null}
              </Menu>
            ) : null}
          </Appbar.Header>
        }
        top={<Banner sh={sh} others={owner ? (list ?? []).filter((i) => !i.share?.own).length : 0}
          action={notShared.length && sh.canAdd && !sh.problem ? <Button compact onPress={() => setAdding(notShared)} style={{ alignSelf: "flex-start", marginLeft: -12 }}>{tn(notShared.length, "Share {n} new photo", "Share {n} new photos")}</Button> : null} />}
        empty={
          <View style={st.empty}>
            <Icon name="users" size={32} color={th.colors.onSurfaceVariant} />
            <Text variant="bodyMedium" style={{ textAlign: "center", color: th.colors.onSurfaceVariant, marginTop: 12, maxWidth: 300 }}>
              {sh.problem ? t("This shared album couldn't be verified.") : sh.canAdd ? t("No photos yet. Tap + to add some of yours.") : t("No photos yet.")}
            </Text>
          </View>
        }
        sharedActions={sh.problem ? undefined : [{
          icon: "cloud", label: t("Save to my library"),
          run: async (ids) => keptNote(await keepShared((list ?? []).filter((i) => ids.includes(i.id)))),
        }]}
        extraAction={sh.problem || partner ? undefined : {
          icon: "minus", label: t("Take out"),
          run: async (ids) => {
            const ok = mineToRemove(ids);
            for (const x of ok) await takeOut(sh.id, x);
            // the owner's album and its share are one list: what leaves the share leaves the album too
            if (album) { const inAlbum = ok.filter((x) => album.itemIds.includes(x)); if (inAlbum.length) { await removeFromAlbum(album.id, inAlbum); refreshAlbums(); } }
            await refreshShareItems(sh.id);
            if (ok.length < ids.length) return tn(ids.length - ok.length, "{n} item isn't yours and stays in the album.", "{n} items aren't yours and stay in the album.");
            return tn(ok.length, "Took {n} item out of the album. It stays in its owner's library.", "Took {n} items out of the album. They stay in their owners' libraries.");
          },
        }}
      />
      {!sh.problem && sh.key && sh.kind === "album" ? <CommentsSheet share={sh} itemId={null} visible={talk} onClose={() => setTalk(false)} /> : null}
      <Portal>
        <NameDialog visible={renaming} title={t("Rename album")} action={t("Rename")} initial={album?.name ?? sh.name} onDismiss={() => setRenaming(false)}
          onSubmit={async (name) => { const n = await renameAlbum(sh.id, name); await renameShare(sh.id, n); await refreshAlbums(); refreshShares().catch(() => {}); setRenaming(false); }} />
        <Dialog visible={!!ending} onDismiss={busy ? undefined : () => setEnding(null)} dismissable={!busy}>
          <Dialog.Title>{ending === "delete" ? t("Delete this album?") : t("Stop sharing this album?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("Members lose the album, links stop working; their photos stay theirs.")}</Text>
            {ending === "delete" ? <Text variant="bodyMedium" style={{ marginTop: 8 }}>{t("Your photos stay in Photos.")}</Text> : null}
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setEnding(null)} disabled={busy}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} onPress={endAlbum} disabled={busy} icon={busy ? busyIcon : undefined}>{ending === "delete" ? t("Delete album") : t("Stop sharing")}</Button>
          </Dialog.Actions>
        </Dialog>
        <ShareAddDialog visible={!!adding} share={sh} items={adding ?? []} inShare={inShare} onDismiss={() => setAdding(null)}
          onDone={(m) => { setAdding(null); setNote(m); refreshShareItems(sh.id).catch(() => {}); }} />
        <ReportDialog person={reporting ? { userId: sh.ownerId, email: sh.ownerEmail } : null} shareId={sh.id} onDismiss={() => setReporting(false)}
          onSent={(blocked) => { setReporting(false); setNote(reportSentNote(blocked, sh.ownerEmail)); if (blocked) setAfterBlock(true); }} />
        <Dialog visible={afterBlock} onDismiss={() => setAfterBlock(false)}>
          <Dialog.Title>{t("Blocked {email}", { email: sh.ownerEmail })}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("Blocking doesn't take {email} out of this album. Leave it to stop seeing what they add.", { email: sh.ownerEmail })}</Text>
            {ownCount ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 8 }}>{tn(ownCount, "Your {n} photo leaves the album with you. It stays in your library.", "Your {n} photos leave the album with you. They stay in your library.")}</Text> : null}
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setAfterBlock(false)} disabled={busy}>{t("Close")}</Button>
            <Button textColor={th.colors.error} onPress={doLeave} disabled={busy} icon={busy ? busyIcon : undefined}>{t("Leave this album")}</Button>
          </Dialog.Actions>
        </Dialog>
        <Dialog visible={!!keeping} dismissable={false}>
          <Dialog.Content>
            <Text variant="bodyLarge" style={{ marginBottom: 12 }}>{t("Saving to your library")}…</Text>
            <ProgressBar progress={keeping?.total ? keeping.done / keeping.total : 0} indeterminate={!keeping?.done} style={{ height: 5, borderRadius: 3 }} />
            <Text variant="bodySmall" style={{ marginTop: 12, opacity: 0.75 }}>{t("Each photo becomes a copy of your own, encrypted and uploaded like your other photos.")}</Text>
          </Dialog.Content>
          <Dialog.Actions><Button onPress={() => { keepRun.cancelled = true; }}>{t("Stop")}</Button></Dialog.Actions>
        </Dialog>
        <Dialog visible={leaving} onDismiss={() => setLeaving(false)}>
          <Dialog.Title>{partner ? t("Stop seeing {email}'s library?", { email: sh.ownerEmail }) : t("Leave this album?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{partner ? t("You won't see these photos anymore. Copies you saved stay in your library. To see them again, {email} has to invite you again.", { email: sh.ownerEmail }) : ownCount
              ? tn(ownCount, "Your {n} photo leaves the album with you. It stays in your library.", "Your {n} photos leave the album with you. They stay in your library.")
              : t("You won't see this album anymore. To come back, the owner has to invite you again.")}</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setLeaving(false)}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} onPress={doLeave} disabled={busy} icon={busy ? busyIcon : undefined}>{partner ? t("Stop seeing") : t("Leave album")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      <Snackbar visible={!!note} onDismiss={() => setNote(undefined)} duration={5000}>{note}</Snackbar>
    </View>
  );
}

/** Above the photos: who shares it, and what isn't right (a changed key, a view-only role, sharing turned off). */
function Banner({ sh, others, action }: { sh: Share; others: number; action: React.ReactNode }) {
  const th = useAppTheme();
  const lines: string[] = [];
  if (sh.problem === "owner_changed") lines.push(t("The owner's sharing key has changed. Verify encryption with them under People before you go on."));
  else if (sh.problem) lines.push(t("This shared album couldn't be verified."));
  else {
    lines.push(sh.state === "owner"
      ? tn(sh.members.filter((m) => m.state !== "left").length, "Shared with {n} person.", "Shared with {n} people.") + (others ? " " + tn(others, "{n} photo from members.", "{n} photos from members.") : "")
      : sh.kind === "partner" ? t("Shared by {email}. You can view these photos and save copies to your library.", { email: sh.ownerEmail })
      : t("Shared by {email}.", { email: sh.ownerEmail }));
    if (sh.frozen && sh.kind !== "partner") lines.push(t("Sharing is turned off on this server. You can still see this album, but nothing can be added."));
    else if (sh.role === "view" && sh.kind !== "partner") lines.push(t("You can view this album. Only the owner can let you add photos."));
  }
  return (
    <View style={{ paddingHorizontal: 12, paddingTop: 8 }}>
      {lines.map((l, i) => <Text key={i} variant="bodySmall" style={{ color: i === 0 && sh.problem ? th.colors.error : th.colors.onSurfaceVariant, marginBottom: 4 }}>{l}</Text>)}
      {action}
    </View>
  );
}

/** An invitation (section 3.2): checked before anything is shown; only Decline where it didn't check out. */
function Invitation({ sh }: { sh: Share }) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me } = useSession();
  const [busy, setBusy] = useState<"" | "accept" | "decline">("");
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [blocking, setBlocking] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [safety, setSafety] = useState(false);
  const go = async (how: "accept" | "decline") => {
    setBusy(how); setError(undefined);
    try {
      if (how === "accept") await accept(sh); else await leave(sh, me!.user.id);
      await refreshShares();
      if (how === "decline") router.back();
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(""); }
  };
  // blocked: the server declined the invitation, it is gone from the list
  const blocked = () => { setBlocking(false); refreshShares().catch(() => {}); router.back(); };
  const owner = { userId: sh.ownerId, email: sh.ownerEmail };
  const ok = !sh.problem && !!sh.key;
  const others = sh.members.filter((m) => m.userId !== me?.user.id && m.state !== "left");
  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={t("Invitation")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: inset.bottom + 32, gap: 16 }}>
        {ok && sh.kind === "partner" ? (
          <>
            <Text variant="headlineSmall">{t("{email}'s library", { email: sh.ownerEmail })}</Text>
            <Text variant="bodyMedium">{t("{email} wants to share their library with you.", { email: sh.ownerEmail })}</Text>
            <Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant }}>
              {tn(sh.itemCount, "{n} item", "{n} items")}{"\n"}{t("You can view the photos and save copies to your library. You can't add or change anything.")}
            </Text>
            {others.length ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("Also invited: {people}", { people: others.map((m) => m.email).join(", ") })}</Text> : null}
            <VerifyButton person={sh.owner} email={sh.ownerEmail} onVerified={() => refreshShares().catch(() => {})} />
          </>
        ) : ok ? (
          <>
            <Text variant="headlineSmall">{sh.name}</Text>
            <Text variant="bodyMedium">{t("{email} wants to share this album with you.", { email: sh.ownerEmail })}</Text>
            <Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant }}>
              {tn(sh.itemCount, "{n} item", "{n} items")}{sh.raw.roster && sh.roster?.links.length ? ` · ${t("Also shared by link")}` : ""}
              {"\n"}{sh.role === "add" ? t("You can view and add photos.") : t("You can view the photos.")}
            </Text>
            {others.length ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("Also invited: {people}", { people: others.map((m) => m.email).join(", ") })}</Text> : null}
            <VerifyButton person={sh.owner} email={sh.ownerEmail} onVerified={() => refreshShares().catch(() => {})} />
          </>
        ) : sh.problem === "owner_changed" ? (
          <>
            <Text variant="bodyMedium">{sh.kind === "partner" ? t("{email} wants to share their library with you.", { email: sh.ownerEmail }) : t("{email} wants to share an album with you.", { email: sh.ownerEmail })}</Text>
            <VerifyButton person={sh.owner} email={sh.ownerEmail} onVerified={() => refreshShares().catch(() => {})} />
          </>
        ) : (
          <Problem>{t("This invitation couldn't be verified. Decline it, or ask {email} to invite you again.", { email: sh.ownerEmail })}</Problem>
        )}
        <Problem>{error}</Problem>
        {sh.frozen ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("Sharing is turned off on this server. You can't accept invitations now.")}</Text> : null}
        <View style={{ flexDirection: "row", gap: 12 }}>
          <Button mode="outlined" onPress={() => go("decline")} disabled={!!busy} icon={busy === "decline" ? busyIcon : undefined} style={{ flex: 1 }}>{t("Decline")}</Button>
          {ok && !sh.frozen ? <Button mode="contained" onPress={() => go("accept")} disabled={!!busy} icon={busy === "accept" ? busyIcon : undefined} style={{ flex: 1 }}>{t("Accept")}</Button> : null}
        </View>
        {/* the rarer answers under one button */}
        <Menu visible={safety} onDismiss={() => setSafety(false)}
          anchor={<Button mode="text" icon="more" onPress={() => setSafety(true)} disabled={!!busy} style={{ alignSelf: "flex-start" }}>{t("Block or report…")}</Button>}>
          <Menu.Item leadingIcon="slash" title={t("Block")} titleStyle={{ color: th.colors.error }} onPress={() => { setSafety(false); setBlocking(true); }} />
          <Menu.Item leadingIcon="flag" title={t("Report…")} onPress={() => { setSafety(false); setReporting(true); }} />
        </Menu>
        {info ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }} accessibilityLiveRegion="polite">{info}</Text> : null}
      </ScrollView>
      <Portal>
        <BlockDialog person={blocking ? owner : null} onDismiss={() => setBlocking(false)} onBlocked={blocked} />
        <ReportDialog person={reporting ? owner : null} shareId={sh.id} onDismiss={() => setReporting(false)}
          onSent={(b) => { setReporting(false); if (b) blocked(); else setInfo(reportSentNote(false, sh.ownerEmail)); }} />
      </Portal>
    </View>
  );
}

const st = StyleSheet.create({
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, minHeight: 400 },
});
