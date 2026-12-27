// Making a share link (docs/SHARING.md section 4): of a shared album, or of picked photos (a selection); the expiry
// (1, 7, 30 days, never), an optional password; then Android's share sheet. And one row of the link list: when it
// was made, until when, opened how often, Share again, Revoke.
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, List, RadioButton, Text } from "react-native-paper";
import { Dialog, Field, Problem, SwitchItem, useAppTheme } from "./ui";
import { Icon } from "./icons";
import { busyIcon } from "./Loader";
import { locale, t, tn } from "./i18n";
import { linkUrlOf, makeLink, makeSelectionLink, revokeLink, shareLink, type Expiry } from "./shareLinks";
import { includePlacesPref, planAdd, setIncludePlacesPref } from "./shareAdd";
import { placesDescription, planLines, VideoPlaceSwitch } from "./ShareAddDialog";
import { refreshShares } from "./sharesStore";
import type { LinkView, Share } from "./shares";
import type { Item } from "./library";

const EXPIRIES: { v: Expiry; label: () => string }[] = [
  { v: "1d", label: () => t("1 day") }, { v: "7d", label: () => t("7 days") }, { v: "30d", label: () => t("30 days") }, { v: "never", label: () => t("Never") },
];

export function LinkDialog({ visible, onDismiss, albumShare, selection, onNote }: {
  visible: boolean; onDismiss: () => void; onNote: (m: string) => void;
  /** a link to this shared album */
  albumShare?: Share;
  /** or a selection link of these own photos */
  selection?: Item[];
}) {
  const th = useAppTheme();
  const [expiry, setExpiry] = useState<Expiry>("7d");
  const [withPw, setWithPw] = useState(false);
  const [pw, setPw] = useState("");
  const [name, setName] = useState("");
  const [places, setPlaces] = useState(includePlacesPref());
  const [videos, setVideos] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { if (visible) { setExpiry("7d"); setWithPw(false); setPw(""); setName(""); setPlaces(includePlacesPref()); setVideos(false); setBusy(false); setError(undefined); setUrl(null); } }, [visible]);
  const count = selection?.length ?? 0;
  const plan = selection ? planAdd(selection, places, () => true) : null;
  const make = async () => {
    setBusy(true); setError(undefined);
    try {
      const pass = withPw ? pw : undefined;
      const u = albumShare ? await makeLink(albumShare.id, expiry, pass)
        : await makeSelectionLink(selection ?? [], name, expiry, places, pass, videos ? plan?.ask ?? [] : []);
      setUrl(u);
      refreshShares().catch(() => {});
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const close = () => { setUrl(null); onDismiss(); };
  return (
    <Dialog visible={visible} onDismiss={busy ? undefined : close} dismissable={!busy} style={{ maxHeight: "85%" }}>
      <Dialog.Title>{url ? t("Link ready") : albumShare ? t("Link to this album") : tn(count, "Link to {n} item", "Link to {n} items")}</Dialog.Title>
      <Dialog.ScrollArea style={{ paddingHorizontal: 24 }}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <Problem>{error}</Problem>
          {url ? (
            <Text variant="bodyMedium" style={{ marginVertical: 8 }}>
              {albumShare
                ? withPw ? t("Anyone with this link and its password can view the album; the server never sees its key.") : t("Anyone with this link can view the album; the server never sees its key.")
                : withPw ? tn(count, "Anyone with this link and its password can view this item; the server never sees its key.", "Anyone with this link and its password can view these {n} items; the server never sees its key.")
                : tn(count, "Anyone with this link can view this item; the server never sees its key.", "Anyone with this link can view these {n} items; the server never sees its key.")}
            </Text>
          ) : (
            <>
              <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 8 }}>{albumShare ? t("Photos added later show too.") : tn(count, "The link shows only this item.", "The link shows only these {n} items.")}</Text>
              {selection ? <Field label={t("Name (optional)")} value={name} onChangeText={setName} maxLength={100} style={{ marginTop: 8 }} /> : null}
              <Text variant="labelLarge" style={{ marginTop: 16 }}>{t("Expires after")}</Text>
              <RadioButton.Group onValueChange={(v) => setExpiry(v as Expiry)} value={expiry}>
                {EXPIRIES.map((e) => <RadioButton.Item key={e.v} label={e.label()} value={e.v} position="leading" labelStyle={{ textAlign: "left" }} style={{ paddingVertical: 2 }} />)}
              </RadioButton.Group>
              <SwitchItem title={t("Password")} description={t("Send it some other way than the link.")} value={withPw} onValueChange={setWithPw} style={{ paddingHorizontal: 0 }} />
              {withPw ? <Field label={t("Password for the link")} value={pw} onChangeText={setPw} password autoComplete="off" /> : null}
              {selection ? (
                <>
                  <SwitchItem title={t("Include places")} description={placesDescription()}
                    value={places} onValueChange={(v) => { setPlaces(v); setIncludePlacesPref(v); }} style={{ paddingHorizontal: 0 }} />
                  {plan ? planLines(plan).map((l) => <Text key={l} variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{l}</Text>) : null}
                  {plan?.ask.length ? <VideoPlaceSwitch count={plan.ask.length} value={videos} onValueChange={setVideos} /> : null}
                </>
              ) : null}
            </>
          )}
        </ScrollView>
      </Dialog.ScrollArea>
      <Dialog.Actions>
        <Button onPress={close} disabled={busy}>{url ? t("Done") : t("Cancel")}</Button>
        {url
          ? <Button mode="contained" onPress={() => { shareLink(url).catch(() => {}); }}>{t("Share link")}</Button>
          : <Button onPress={make} disabled={busy || (withPw && pw.length < 4) || (!!selection && !(plan?.rows.length || (videos && plan?.ask.length)))} icon={busy ? busyIcon : undefined}>{t("Make link")}</Button>}
      </Dialog.Actions>
    </Dialog>
  );
}

const fmtDate = (sec: number) => new Date(sec * 1000).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });

export function linkLine(l: LinkView): string {
  const parts = [t("Made {date}", { date: fmtDate(l.createdAt) })];
  parts.push(l.expiresAt ? t("until {date}", { date: fmtDate(l.expiresAt) }) : t("doesn't expire"));
  if (l.hasPassword) parts.push(t("with password"));
  parts.push(tn(l.opens, "opened {n} time", "opened {n} times"));
  if (l.wrongRecent) parts.push(tn(l.wrongRecent, "{n} wrong password lately", "{n} wrong passwords lately"));
  return parts.join(" · ");
}

export function LinkRow({ share, link, title, onNote }: { share: Share; link: LinkView; title?: string; onNote: (m: string) => void }) {
  const th = useAppTheme();
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const again = async () => { try { await shareLink(await linkUrlOf(link)); } catch (e) { onNote(e instanceof Error ? e.message : t("That didn't work.")); } };
  const revoke = async () => {
    setBusy(true);
    try { await revokeLink(share.id, link.id); await refreshShares(); setAsk(false); onNote(t("The link no longer works.")); }
    catch (e) { onNote(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  return (
    <>
      {/* the actions sit under the text, so a long date or a large font never squeezes it */}
      <List.Item title={title ?? t("Link")} description={linkLine(link)} descriptionNumberOfLines={4} style={{ paddingBottom: 0 }}
        left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="share" color={th.colors.primary} /></View>} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginLeft: 48, marginBottom: 8 }}>
        <Button compact onPress={again} contentStyle={{ minHeight: 48 }}>{t("Share")}</Button>
        <Button compact textColor={th.colors.error} onPress={() => setAsk(true)} contentStyle={{ minHeight: 48 }}>{t("Revoke")}</Button>
      </View>
      <Dialog visible={ask} onDismiss={() => setAsk(false)}>
        <Dialog.Title>{t("Revoke this link?")}</Dialog.Title>
        <Dialog.Content><Text variant="bodyMedium">{t("It stops working at once. Whoever opened it keeps what they already downloaded.")}</Text></Dialog.Content>
        <Dialog.Actions>
          <Button onPress={() => setAsk(false)}>{t("Cancel")}</Button>
          <Button textColor={th.colors.error} onPress={revoke} disabled={busy} icon={busy ? busyIcon : undefined}>{t("Revoke")}</Button>
        </Dialog.Actions>
      </Dialog>
    </>
  );
}
