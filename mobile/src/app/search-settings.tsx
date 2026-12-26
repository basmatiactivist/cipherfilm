import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Dialog, Divider, List, Portal, ProgressBar, Switch, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import N from "../../modules/cf-native/src/CfNativeModule";
import { api, server } from "../api";
import { refreshMe, session, useSession } from "../session";
import { libraryItems } from "../libraryStore";
import { scheduleBackground } from "../backup";
import { forgetSearch, indexesHere, indexHere, startSearch, stopSearch, useSearchProgress, useTextProgress } from "../search/engine";
import { loadPeople, setExplicit } from "../search/people";
import { explicitSearchOffered } from "../store";
import { expectAway } from "../autolock";
import { backgroundUse, ownBatteryRules, useOnReturn } from "../deviceState";
import { agreeModels, agreeOcr, checkModelsHere, CLIP, deleteModels, deleteOcr, downloadSize, modelsOnPhone, ocrSize, ocrUnagreed, onConsentChange, unagreed } from "../search/models";
import { ModelConsentDialog, type ConsentAsk } from "../modelConsent";
import { loadSettings, onSettingsChange, pinAccount, saveSettings, type SearchSettings } from "../search/settings";
import { Problem, SwitchItem, useAppTheme } from "../ui";
import { radius, text } from "../tokens";
import { Loader } from "../Loader";
import { locale, t, tn } from "../i18n";

const mb = (n: number) => `${Math.round(n / 1e6).toLocaleString(locale())} MB`;
const num = (n: number) => n.toLocaleString(locale());

/** Search and people: on or off, faces or not, when the phone works on it, and what it keeps. */
export default function SearchSettingsScreen() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const [s, setS] = useState<SearchSettings | null>(null);
  // explicit search (no filter): offered only where an admin allowed it; the choice is the account's (docs/SEARCH.md). The
  // account is fetched again here, so a permission the admin gave since sign-in shows once it arrives. The screen
  // doesn't wait for it: it shows the account as the phone knows it, and the rows follow when the answer comes.
  const me = useSession().me;
  const allowed = !!me?.user.nsfw && explicitSearchOffered(); // never in the Play build (src/store.ts)
  const [explicit, setExplicitState] = useState<boolean | null>(null);
  // the device that computes the index, when it isn't this phone (docs/SEARCH.md "One device indexes")
  const [indexer, setIndexer] = useState<{ device: string; last_seen: number } | null>(null);
  const here = indexesHere(me);
  useEffect(() => { refreshMe().catch(() => null); }, []);
  useEffect(() => { if (allowed) loadPeople().then((d) => setExplicitState(!!d.explicit), () => setExplicitState(false)); }, [allowed]);
  useEffect(() => {
    if (here) { setIndexer(null); return; }
    api<{ sessions: { device: string; last_seen: number; indexer: boolean }[] }>("GET", "/api/me/sessions")
      .then((r) => setIndexer(r.sessions.find((x) => x.indexer) ?? { device: "", last_seen: 0 }), () => setIndexer({ device: "", last_seen: 0 }));
  }, [here, me?.indexer]);
  const [error, setError] = useState<string>();
  const [off, setOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [device, setDevice] = useState(() => N.backupState());
  const p = useSearchProgress();
  const tp = useTextProgress();
  useOnReturn(() => setDevice(N.backupState())); // back from Android's settings
  const [, setConsentTick] = useState(0);
  useEffect(() => {
    loadSettings().then(setS);
    const a = onSettingsChange(() => loadSettings().then(setS));
    const b = onConsentChange(() => setConsentTick((n) => n + 1));
    checkModelsHere().catch(() => {}); // the files here count once their hash is checked (models.ts)
    return () => { a(); b(); };
  }, []);

  // before anything is downloaded from Hugging Face, the question (modelConsent.tsx); then what was asked for goes on
  const [ask, setAsk] = useState<(ConsentAsk & { then: () => void }) | null>(null);
  const withConsent = (a: ConsentAsk, then: () => void) => { if ((a.ocrOnly ? ocrUnagreed() : unagreed(a.faces, a.clip, a.indexes, !!a.ocr)).length) setAsk({ ...a, then }); else then(); };

  const restart = () => { startSearch(libraryItems()).catch(() => {}); };
  const change = async (patch: Partial<SearchSettings>, again = true) => {
    setError(undefined);
    try {
      await saveSettings(patch);
      await scheduleBackground();
      if (again) restart();
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); }
  };

  const turnOn = async (agreed = false) => {
    if (!agreed && s && unagreed(s.faces, CLIP, here, s.ocr).length) { setAsk({ faces: s.faces, clip: CLIP, indexes: here, ocr: s.ocr, then: () => turnOn(true) }); return; }
    setBusy(true); setError(undefined);
    try {
      const { me, masterKey } = session();
      if (!me || !masterKey) throw new Error(t("Unlock your library first."));
      await saveSettings({ enabled: true, asked: true, ...(await pinAccount(me, server(), masterKey)) });
      await scheduleBackground();
      restart();
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const turnOff = async (clear: boolean) => {
    setOff(false); setBusy(true);
    try {
      stopSearch();
      await saveSettings({ enabled: false, asked: true });
      await scheduleBackground();
      await forgetSearch(clear);
      deleteModels();
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };

  const header = (
    <Appbar.Header style={{ backgroundColor: th.colors.background }}>
      <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
      <Appbar.Content title={t("Search and people")} titleStyle={text.page} />
    </Appbar.Header>
  );
  // (the settings are read once per start, then kept in memory: this shows only for a moment, if at all)
  if (!s) return <View style={{ flex: 1, backgroundColor: th.colors.background }}>{header}<View style={st.waiting}><Loader /></View></View>;
  const current = CLIP;
  const size = downloadSize(s.faces, current, here, !!s.ocr); // with the text model when that is on, as the question before says
  const onPhone = modelsOnPhone();
  const moveHere = () => withConsent({ faces: s.faces, clip: current, indexes: true, ocr: s.ocr }, moveHereNow);
  // text in photos: its own files, asked for like the others; off deletes them (search and people go on either way)
  const switchText = (on: boolean) => {
    if (!on) { deleteOcr(); change({ ocr: false }); return; }
    if (s.enabled && here) withConsent({ faces: s.faces, clip: current, indexes: true, ocrOnly: true }, () => change({ ocr: true }));
    else change({ ocr: true });
  };
  const textState = !s.ocr ? t("Off. Turning it on downloads {size} after your OK.", { size: mb(ocrSize()) })
    : !s.enabled ? t("Finds words in signs, documents and screenshots.")
    : !here ? t("Read by the device that indexes your photos.")
    : tp.phase === "consent" ? t("Waiting for your OK to download its model ({size})", { size: mb(tp.total) })
    : tp.phase === "waitWifi" ? t("Waiting for Wi-Fi to download its model ({size})", { size: mb(tp.total) })
    : tp.phase === "download" ? t("Downloading · {done} of {total}", { done: mb(tp.done), total: mb(tp.total) })
    : tp.phase === "reading" ? t("Reading the text in older photos · {done} of {total}", { done: num(tp.done), total: num(tp.total) })
    : tp.phase === "error" ? t("Stopped: {message}", { message: tp.message ?? "" })
    : t("Finds words in signs, documents and screenshots.");
  const moveHereNow = async () => {
    setBusy(true); setError(undefined);
    try { await indexHere(libraryItems()); } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const switchExplicit = async (on: boolean) => {
    setBusy(true); setError(undefined);
    try { await setExplicit(on); setExplicitState(on); restart(); }
    catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      {header}
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 32 }}>
        <View style={[st.card, { backgroundColor: s.enabled ? th.colors.primaryContainer : th.colors.surfaceVariant }]}>
          <View style={st.row}>
            <View style={{ flex: 1 }}>
              <Text variant="titleMedium">{t("Search what's in your photos")}</Text>
              <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 2 }}>
                {!s.enabled ? t("Off") : p.phase === "consent" ? t("Waiting for your OK to download the models ({size})", { size: mb(p.total) })
                  : p.phase === "download" ? t("Downloading models · {done} of {total}", { done: mb(p.done), total: mb(p.total) })
                  : p.phase === "waitWifi" ? t("Waiting for Wi-Fi to download the models")
                  : p.phase === "indexing" ? t("Indexing for search · {done} of {total}", { done: num(p.done), total: num(p.total) })
                  : p.phase === "ready" ? tn(p.total, "Ready · {n} photo or video", "Ready · {n} photos and videos") + (p.message ? ` · ${p.message}` : "")
                  : p.phase === "error" ? t("Stopped: {message}", { message: p.message ?? "" })
                  : p.phase === "loading" && p.total ? t("Getting search ready · {done} of {total}", { done: num(p.done), total: num(p.total) })
                  : p.phase === "loading" && p.message ? `${p.message}…` : t("Getting ready…")}
              </Text>
            </View>
            {busy ? <Loader /> : <Switch value={s.enabled} onValueChange={(v) => (v ? turnOn() : setOff(true))} accessibilityLabel={t("Search what's in your photos")} />}
          </View>
          {s.enabled && (p.phase === "download" || p.phase === "indexing" || p.phase === "loading") ? (
            // getting ready (opening the models, the server's entries) has no count yet: it moves without one
            <ProgressBar progress={p.total ? p.done / p.total : 0} indeterminate={p.phase === "loading" && !p.total} color={th.colors.primary} style={{ height: 5, borderRadius: 3, marginTop: 12, backgroundColor: th.colors.outlineVariant }} />
          ) : null}
          {s.enabled && p.phase === "consent" ? (
            <Button mode="contained" style={{ marginTop: 12, alignSelf: "flex-start" }} onPress={() => setAsk({ faces: s.faces, clip: current, indexes: here, then: restart })}>
              {t("Download…")}
            </Button>
          ) : null}
          {s.enabled && (p.phase === "waitWifi" || p.phase === "error") ? (
            <Button mode="contained" style={{ marginTop: 12, alignSelf: "flex-start" }} onPress={() => (p.phase === "waitWifi" ? change({ wifiOnly: false }) : restart())}>
              {p.phase === "waitWifi" ? t("Download now ({size})", { size: mb(size) }) : t("Try again")}
            </Button>
          ) : null}
          {!s.enabled ? (
            <Text variant="bodySmall" style={{ marginTop: 8, color: th.colors.onSurfaceVariant }}>
              {size ? t("Runs on this phone. Downloads {size} once.", { size: mb(size) }) : t("The models are already on this phone.")}
            </Text>
          ) : null}
          {/* where the models come from, said before anything is downloaded (docs/MODELS.md) */}
          {(!s.enabled && size) || p.phase === "waitWifi" ? (
            <Text variant="bodySmall" style={{ marginTop: 8, color: th.colors.onSurfaceVariant }}>
              {p.phase === "waitWifi" ? t("Downloaded once from the site where the models are published. That site sees this phone's IP address, nothing of your photos.") : t("The site the models come from sees this phone's IP address, nothing of your photos. You're asked before anything is downloaded.")}
            </Text>
          ) : null}
          {/* the models already here: where from, when, how big (docs/MODELS.md) */}
          {onPhone ? (
            <Text variant="bodySmall" style={{ marginTop: 8, color: th.colors.onSurfaceVariant }}>
              {onPhone.at
                ? t("Models downloaded on {date}, {size}.", { date: new Date(onPhone.at).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" }), size: mb(onPhone.bytes) })
                : t("Models downloaded, {size}.", { size: mb(onPhone.bytes) })}
            </Text>
          ) : null}
        </View>
        <View style={{ paddingHorizontal: 16 }}><Problem>{error}</Problem></View>
        {s.enabled ? (
          <List.Item title={here ? t("This phone indexes your photos") : indexer?.device ? t("Indexed by {device}", { device: indexer.device }) : t("Indexed by another device")}
            description={here
              ? t("Your other devices use its index and only need the small search model.")
              : t("This phone uses that index. Indexing here takes longer and more battery.")}
            descriptionNumberOfLines={4}
            right={() => (here ? null : <Button mode="outlined" compact disabled={busy} onPress={moveHere} style={{ alignSelf: "center" }}>{t("Index here")}</Button>)} />
        ) : null}

        <SwitchItem title={t("Find people")} description={t("Group photos by face. You can name people.")} value={s.faces}
          onValueChange={(v) => (v && s.enabled ? withConsent({ faces: true, clip: current, indexes: here }, () => change({ faces: true })) : change({ faces: v }))} />
        <SwitchItem title={t("Text in photos")} description={textState} value={s.ocr} disabled={busy} onValueChange={switchText} />
        {s.enabled && here && s.ocr && tp.phase === "consent" ? (
          <Button mode="outlined" compact style={{ marginLeft: 16, alignSelf: "flex-start" }}
            onPress={() => setAsk({ faces: s.faces, clip: current, indexes: true, ocrOnly: true, then: restart })}>{t("Download…")}</Button>
        ) : null}
        <SwitchItem title={t("Download models only on Wi-Fi")} value={s.wifiOnly} onValueChange={(v) => change({ wifiOnly: v })} />
        {allowed && s.enabled && explicit !== null ? (
          <SwitchItem title={t("Explicit search")} disabled={busy}
            description={explicit
              ? t("Search also finds explicit photos. Applies to all your devices.")
              : t("Your admin allowed it. Search leaves out photos and words it takes for explicit content; turn on to find everything. Applies to all your devices.")}
            value={explicit} onValueChange={switchExplicit} />
        ) : null}

        <Divider style={{ marginTop: 8 }} />
        <List.Subheader>{t("In the background")}</List.Subheader>
        <SwitchItem title={t("Also when the app is closed")} description={t("About every 15 minutes when Android allows, and after a backup")}
          value={s.background} onValueChange={(v) => change({ background: v }, false)} />
        <SwitchItem title={t("Only while charging")} description={t("Recommended. Indexing uses battery.")} disabled={!s.background}
          value={s.chargingOnly} onValueChange={(v) => change({ chargingOnly: v }, false)} />
        {/* only where Android stops it ("Restricted"), or on Xiaomi, whose own battery saver the app can't see; Android's
            default ("Optimized") lets it run, as the Backup screen says too (deviceState.ts backgroundUse) */}
        {s.background && (backgroundUse(device) === "restricted" || (ownBatteryRules() && !device.batteryExempt)) ? (
          <List.Item title={t("Run in the background")} descriptionNumberOfLines={4}
            description={backgroundUse(device) === "restricted" ? t("Android stops indexing when the app is closed. In the app settings, open Battery and allow background usage.") : t("On this phone: app settings › Battery saver › No restrictions.")}
            right={() => <Button mode="outlined" compact style={{ alignSelf: "center" }}
              onPress={() => { expectAway(); N.openAppSettings(); }}>{t("Open")}</Button>} />
        ) : null}

        <Divider style={{ marginTop: 8 }} />
        <Text variant="bodySmall" style={[st.hint, { color: th.colors.onSurfaceVariant, marginTop: 12 }]}>
          {t("Runs on this phone with open models. Results are encrypted before they are stored and shared with your other devices. The server never learns what your photos show or who is in them. Photos only on the server are indexed while the app is open and unlocked.")}
        </Text>
      </ScrollView>
      <ModelConsentDialog ask={ask} wifiOnly={s.wifiOnly}
        onYes={() => { if (!ask) return; if (ask.ocrOnly) agreeOcr(); else agreeModels(ask.faces, ask.clip, ask.indexes, !!ask.ocr); const go = ask.then; setAsk(null); go(); }}
        onLater={() => setAsk(null)} />
      <Portal>
        <Dialog visible={off} onDismiss={() => setOff(false)}>
          <Dialog.Title>{t("Turn off search?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("The models are deleted from this phone; turning search on again asks before downloading them. You can also delete the search data on all your devices, including the names of people.")}</Text>
          </Dialog.Content>
          <Dialog.Actions style={st.stacked}>
            <Button onPress={() => turnOff(false)}>{t("Turn off")}</Button>
            <Button textColor={th.colors.error} onPress={() => turnOff(true)}>{t("Turn off and delete data")}</Button>
            <Button onPress={() => setOff(false)}>{t("Cancel")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}

const st = StyleSheet.create({
  card: { margin: 16, padding: 16, borderRadius: radius.card },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  hint: { paddingHorizontal: 16, paddingVertical: 4 },
  stacked: { flexDirection: "column", alignItems: "flex-end", gap: 4 },
  waiting: { flex: 1, alignItems: "center", justifyContent: "center" },
});
