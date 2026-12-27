// Share from the photo viewer: the choices behind its Share action (a copy to another app, a link, a shared album)
// and the picker of shared albums. The flows are the existing ones (LinkDialog, ShareAddDialog, app/shared/people).
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, List, Text } from "react-native-paper";
import { Dialog, Problem, useAppTheme } from "./ui";
import { Icon, type IconName } from "./icons";
import { Loading } from "./Loader";
import { loadAlbums, type Album } from "./albums";
import { ensureShares } from "./sharesStore";
import type { Share } from "./shares";
import { addTargets, unsharedAlbums } from "./shareTargets";
import { t } from "./i18n";

export type ShareChoice = "copy" | "link" | "album";

/** What the viewer's Share offers. Link and shared album only where sharing is allowed (sigkey.ts sharingAllowed). */
export function ShareChoices({ visible, sharing, onDismiss, onPick }: { visible: boolean; sharing: boolean; onDismiss: () => void; onPick: (c: ShareChoice) => void }) {
  const th = useAppTheme();
  const row = (c: ShareChoice, icon: IconName, title: string, description: string) => (
    <List.Item key={c} title={title} description={description} descriptionNumberOfLines={3} onPress={() => onPick(c)} accessibilityRole="button"
      left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name={icon} color={th.colors.primary} /></View>} style={{ minHeight: 64 }} />
  );
  return (
    <Dialog visible={visible} onDismiss={onDismiss}>
      <Dialog.Title>{t("Share")}</Dialog.Title>
      <Dialog.Content style={{ paddingHorizontal: 0 }}>
        {sharing ? row("link", "link", t("Share by link…"), t("Anyone with the link can view this photo, without an account. End-to-end encrypted.")) : null}
        {sharing ? row("album", "users", t("Add to shared album…"), t("Everyone in the album sees it.")) : null}
        {row("copy", "share", t("Send a copy…"), t("To another app. The copy is not encrypted."))}
      </Dialog.Content>
      <Dialog.Actions><Button onPress={onDismiss}>{t("Cancel")}</Button></Dialog.Actions>
    </Dialog>
  );
}

/** "Add to shared album…": a shared album that takes the photo, or one of one's own albums to share (then the whole
 *  album is shared and people are invited next). */
export function SharedAlbumPicker({ visible, onDismiss, onShare, onAlbum }: {
  visible: boolean; onDismiss: () => void; onShare: (s: Share) => void; onAlbum: (a: Album) => void;
}) {
  const th = useAppTheme();
  const [shares, setShares] = useState<Share[] | null>(null);
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible) return;
    setShares(null); setAlbums(null); setError(undefined);
    ensureShares().then(setShares, (e) => { setShares([]); setError((e as Error).message); });
    loadAlbums().then(setAlbums, () => setAlbums([]));
  }, [visible]);
  const targets = addTargets(shares);
  const own = unsharedAlbums(albums, shares);
  const icon = (name: IconName) => () => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name={name} color={th.colors.primary} /></View>;
  return (
    <Dialog visible={visible} onDismiss={onDismiss} style={{ maxHeight: "80%" }}>
      <Dialog.Title>{t("Add to shared album")}</Dialog.Title>
      <Dialog.ScrollArea style={{ paddingHorizontal: 0 }}>
        <ScrollView>
          {error ? <View style={{ paddingHorizontal: 24 }}><Problem>{error}</Problem></View> : null}
          {!shares || !albums ? <Loading inline label={t("Loading albums…")} style={{ margin: 24 }} /> : (
            <>
              <List.Subheader>{t("Shared albums")}</List.Subheader>
              {targets.length ? targets.map((s) => (
                <List.Item key={s.id} title={s.name} description={s.state === "owner" ? t("Yours") : t("From {email}", { email: s.ownerEmail })}
                  onPress={() => onShare(s)} left={icon("users")} style={{ minHeight: 56 }} />
              )) : <Text variant="bodyMedium" style={{ paddingHorizontal: 24, color: th.colors.onSurfaceVariant }}>{t("No shared albums you can add to yet.")}</Text>}
              {own.length ? (
                <>
                  <List.Subheader>{t("Share one of your albums")}</List.Subheader>
                  <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("The album and everything in it is shared. You invite people next.")}</Text>
                  {own.map((a) => <List.Item key={a.id} title={a.name} onPress={() => onAlbum(a)} left={icon("albums")} style={{ minHeight: 56 }} />)}
                </>
              ) : null}
            </>
          )}
        </ScrollView>
      </Dialog.ScrollArea>
      <Dialog.Actions><Button onPress={onDismiss}>{t("Cancel")}</Button></Dialog.Actions>
    </Dialog>
  );
}
