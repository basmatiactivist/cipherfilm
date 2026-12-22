// Account › Devices: everywhere this account is signed in (what each device calls itself, when it signed in, when it
// was last active, when it last uploaded, with a warning for a phone in use whose backup seems to have stopped), and
// signing out one that is lost or not yours. A device signed out this way deletes what it keeps
// of the library at its next request.
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Dialog, Divider, List, Portal, RadioButton, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api } from "../api";
import { Problem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { busyIcon } from "../Loader";
import { useAction } from "../useAction";
import { deviceLabel, lastActive } from "../notices";
import { NoticeAlertsHint } from "../NoticeAlertsSetting";
import { text } from "../tokens";
import { locale, t, tn } from "../i18n";
import { IDLE_CHOICES, IDLE_DEFAULT, idleDaysOf, unusedDevices } from "../deviceIdle";
import { type StorageDevice, loadMyBackup, staleText, uploadLine } from "../storage";

interface Device { id: string; device: string; created_at: number; last_seen: number; current: boolean; indexer: boolean }

const day = (sec: number) => new Date(sec * 1000).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });

export default function Devices() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const [list, setList] = useState<Device[] | null>(null);
  // the backup side from the storage overview, by device id; empty from an older server
  const [backup, setBackup] = useState<Map<string, StorageDevice>>(new Map());
  const [idle, setIdle] = useState(IDLE_DEFAULT);
  const [ask, setAsk] = useState<Device | "others" | "unused" | null>(null);
  const page = useAction();
  const act = useAction();
  const choice = useAction();
  const load = () => page.run(async () => {
    const [r, b] = await Promise.all([api<{ sessions: Device[]; idle_days?: number }>("GET", "/api/me/sessions"), loadMyBackup()]);
    setList(r.sessions);
    setBackup(b);
    setIdle(idleDaysOf(r.idle_days));
  });
  useEffect(() => { load(); }, []);
  const others = list?.filter((d) => !d.current).length ?? 0;
  const unused = list ? unusedDevices(list, idle, Date.now() / 1000).length : 0;
  const choose = (days: number) => choice.run(async () => {
    const r = await api<{ idle_days: number }>("PUT", "/api/me/device-idle", { days });
    setIdle(idleDaysOf(r.idle_days));
  });
  const close = () => { if (!act.busy) { setAsk(null); act.setError(undefined); } };
  const signOut = () => act.run(async () => {
    if (ask === "others") await api("POST", "/api/me/sessions/end-others");
    else if (ask === "unused") await api("POST", "/api/me/sessions/end-unused");
    else if (ask) await api("DELETE", `/api/me/sessions/${ask.id}`);
    setAsk(null);
    await load();
  });
  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={t("Devices")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 24 }}>
        <View style={st.block}>
          <Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant }}>{t("Where you're signed in. Sign out a device that is lost or isn't yours.")}</Text>
          <Problem>{page.error}</Problem>
        </View>
        <NoticeAlertsHint />
        <Divider />
        {(list ?? []).map((d) => {
          const up = backup.get(d.id);
          const stale = up ? staleText(up) : undefined;
          const line = [d.current ? t("This phone") : lastActive(d.last_seen), uploadLine(up), t("signed in {date}", { date: day(d.created_at) }), d.indexer ? t("indexes your photos for search") : ""].filter(Boolean).join(" · ");
          return (
            <List.Item key={d.id} title={d.device ? deviceLabel(d.device) : t("Unknown device")} titleNumberOfLines={2}
              description={({ color, fontSize }) => (
                <View>
                  <Text style={{ color, fontSize }} numberOfLines={3}>{line}</Text>
                  {stale ? <Text variant="bodySmall" style={{ color: th.colors.error, fontWeight: "600", marginTop: 2 }}>{stale}</Text> : null}
                </View>
              )}
              left={() => <View style={st.icon}><Icon name="phone" color={stale ? th.colors.error : d.current ? th.colors.primary : th.colors.onSurfaceVariant} /></View>}
              right={d.current ? undefined : () => <Button compact onPress={() => setAsk(d)}>{t("Sign out")}</Button>}
              style={st.item} />
          );
        })}
        {others > 1 ? (
          <View style={st.block}>
            <Button mode="outlined" textColor={th.colors.error} onPress={() => setAsk("others")}>{t("Sign out all other devices")}</Button>
          </View>
        ) : null}
        {!list ? null : (
          <>
            <Divider />
            <View style={st.block}>
              <Text variant="titleSmall">{t("Sign out devices not used for")}</Text>
              <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 4 }}>{t("Such a device must sign in again, and deletes what it keeps of your library the next time it reaches the server.")}</Text>
            </View>
            <RadioButton.Group value={String(idle)} onValueChange={(v) => { if (!choice.busy) choose(Number(v)); }}>
              {IDLE_CHOICES.map((d) => <RadioButton.Item key={d} label={t("{n} days", { n: d })} value={String(d)} disabled={choice.busy} />)}
            </RadioButton.Group>
            <View style={{ paddingHorizontal: 16 }}><Problem>{choice.error}</Problem></View>
            {unused > 0 ? (
              <View style={st.block}>
                <Button mode="outlined" textColor={th.colors.error} onPress={() => setAsk("unused")}>{tn(unused, "Sign out {n} unused device now", "Sign out {n} unused devices now")}</Button>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
      <Portal>
        <Dialog visible={ask !== null} onDismiss={close}>
          <Dialog.Title>{ask === "others" ? tn(others, "Sign out {n} other device?", "Sign out {n} other devices?")
            : ask === "unused" ? tn(unused, "Sign out {n} device not used for {days} days?", "Sign out {n} devices not used for {days} days?", { days: idle }) : t("Sign out {device}?", { device: ask && typeof ask === "object" && ask.device ? deviceLabel(ask.device) : t("this device") })}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("It must sign in again, and deletes what it keeps of your library the next time it reaches the server.")}</Text>
            <Problem>{act.error}</Problem>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={close} disabled={act.busy}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} onPress={signOut} icon={act.busy ? busyIcon : undefined} disabled={act.busy}>{t("Sign out")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}

const st = StyleSheet.create({
  block: { paddingHorizontal: 16, paddingVertical: 16 },
  item: { minHeight: 64, paddingHorizontal: 8 },
  icon: { width: 40, alignItems: "center", justifyContent: "center", marginLeft: 8 },
});
