// Share, the same in the photo viewer and the grid's selection: a copy to another app, or a link. Shared albums are
// reached through Add to album (AlbumAdd.tsx), so Share means one thing everywhere.
import { View } from "react-native";
import { Button, List } from "react-native-paper";
import { Dialog, useAppTheme } from "./ui";
import { Icon, type IconName } from "./icons";
import { t } from "./i18n";

export type ShareChoice = "copy" | "link";

/** What Share offers. The link only where sharing is allowed (sigkey.ts sharingAllowed). */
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
        {sharing ? row("link", "link", t("Make a link…"), t("Viewable without an account, end-to-end encrypted.")) : null}
        {row("copy", "share", t("Send a copy…"), t("To another app. The copy is not encrypted."))}
      </Dialog.Content>
      <Dialog.Actions><Button onPress={onDismiss}>{t("Cancel")}</Button></Dialog.Actions>
    </Dialog>
  );
}
