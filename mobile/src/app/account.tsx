import { useEffect, useState } from "react";
import { AppState, Linking, ScrollView, Share, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Divider, List, Portal, ProgressBar, RadioButton, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import N from "../../modules/cf-native/src/CfNativeModule";
import { api } from "../api";
import { biometricPossible, deleteAccount, disableBiometric, enableBiometric, forgetServer, lock, signOut, unlinkSso, useSession } from "../session";
import { nameOf, ssoMe, type SsoMe } from "../sso";
import { forgetLibrary } from "../libraryStore";
import { clearImages } from "../library";
import { Icon } from "../icons";
import { Field, Problem, SwitchItem, useAppTheme, Dialog } from "../ui";
import { setShake, useShake } from "../shake";
import { setAskBeforeClosing, useAskBeforeClosing } from "../exitConfirm";
import { setScreenshots, useScreenshots } from "../screenshots";
import { setMemoriesOn, useMemoriesOn } from "../memories";
import { setMotionAutoplay, useMotionAutoplay } from "../motionSetting";
import { CHOICES, away, expectAway, setAutoLock, useAutoLock } from "../autolock";
import { privacyUrl } from "../store";
import { mapProvider, mapProviderLong, setMapOn, useMapOn } from "../mapConsent";
import { IDEA_FORM, reportUrl, summary, thisPhone } from "../report";
import { PLAY_APP_LISTING, PLAY_LISTING, rateOffered, shareMessage } from "../shareApp";
import { isAdmin } from "../admin";
import { type AccountStorage, loadMyStorage, staleDevices, staleSummary } from "../storage";
import { StorageView } from "../StorageView";
import { NoticeAlertsSwitch } from "../NoticeAlertsSetting";
import { serverShares, useSigKeyState } from "../sigkey";
import { text } from "../tokens";
import { busyIcon } from "../Loader";
import { locale, t } from "../i18n";
import { stepButtons, stepError, stepNeeded } from "../twoStep";
import { SecondStepFields, stepReady, takeStep, useSecondStep, useStepWays } from "../SecondStep";

/** GitHub's issue form in the browser: the GitHub app would open its start page and drop the prefilled details. */
const inBrowser = (url: string) => { let ok = false; try { ok = N.openInBrowser(url); } catch { /* older native build */ } if (!ok) Linking.openURL(url); };

const fixed = (n: number, d: number) => n.toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d });
const gb = (n: number) => (n < 1e9 ? `${fixed(Math.max(n > 0 ? 0.1 : 0, n / 1e6), 1)} MB` : `${fixed(n / 1e9, n < 1e10 ? 2 : 1)} GB`);

export default function Account() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me, server, biometric } = useSession();
  const sigState = useSigKeyState();
  const mapOn = useMapOn();
  const [usage, setUsage] = useState<{ used_bytes: number; quota_bytes: number; unlimited: boolean }>();
  const [storage, setStorage] = useState<AccountStorage>();
  const [error, setError] = useState<string>();
  const stale = storage ? staleDevices(storage) : 0;
  const [confirmOut, setConfirmOut] = useState(false);
  // Delete account: a warning, then the password (checked here first, then sent as the sign-in proof) and, while
  // two-step sign-in is on, the second step (also when the server says so: it was turned on elsewhere meanwhile)
  const [del, setDel] = useState<"" | "warn" | "password">("");
  const [delPw, setDelPw] = useState("");
  const [delBusy, setDelBusy] = useState(false);
  const [delError, setDelError] = useState<string>();
  const [delNeedsStep, setDelNeedsStep] = useState(false);
  const delStep = useSecondStep();
  const delSecond = del === "password" && (!!me?.two_factor || delNeedsStep);
  const delWays = useStepWays(delSecond);
  const delButtons = delWays ? stepButtons(delWays, delStep.recovery) : { passkey: false, code: false };
  const delStacked = delSecond && delButtons.passkey;
  // single sign-on (sso.ts): whether the account is linked; removing the link takes the password (and second step).
  // Linking is the web's (the browser can't carry this app's session) or happens at a single sign-on here
  const [ssoState, setSsoState] = useState<SsoMe>();
  const [unlink, setUnlink] = useState(false);
  const [unPw, setUnPw] = useState("");
  const [unBusy, setUnBusy] = useState(false);
  const [unError, setUnError] = useState<string>();
  const [unNeedsStep, setUnNeedsStep] = useState(false);
  const unStep = useSecondStep();
  const unSecond = unlink && (!!me?.two_factor || unNeedsStep);
  const unWays = useStepWays(unSecond);
  const unButtons = unWays ? stepButtons(unWays, unStep.recovery) : { passkey: false, code: false };
  useEffect(() => { ssoMe().then(setSsoState, () => {}); }, []);
  const closeUnlink = () => { if (!unBusy) { setUnlink(false); setUnPw(""); setUnError(undefined); setUnNeedsStep(false); unStep.reset(); } };
  const doUnlink = async (withPasskey = false) => {
    setUnError(undefined); setUnBusy(true);
    try {
      await unlinkSso(unPw, unSecond && unWays ? () => takeStep(unStep, withPasskey) : undefined);
      setUnlink(false); setUnPw(""); unStep.reset();
      setSsoState((v) => (v ? { ...v, linked: false, can_unlink: false } : v));
    } catch (err) {
      if (stepNeeded(err)) setUnNeedsStep(true);
      const e = stepError(err);
      setUnError(e instanceof Error ? e.message : t("That didn't work."));
    } finally {
      setUnBusy(false);
    }
  };
  const [bioOk, setBioOk] = useState(() => biometricPossible());
  const shake = useShake();
  const askClose = useAskBeforeClosing();
  const shots = useScreenshots();
  const memoriesOn = useMemoriesOn();
  const motionOn = useMotionAutoplay();
  const auto = useAutoLock();
  const [pickLock, setPickLock] = useState(false);
  const [report, setReport] = useState(false);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => { if (s === "active") setBioOk(biometricPossible()); }); // back from Android settings
    return () => sub.remove();
  }, []);
  // the storage overview; an older server has only the usage
  useEffect(() => { loadMyStorage().then(setStorage, () => api("GET", "/api/me/usage").then(setUsage, () => {})); }, []);
  const [app] = useState(() => { try { const v = N.appVersion(); return v.name ? `${v.name} (${v.code})` : undefined; } catch { return undefined; } });
  // from the session only: since 2.14 the server tells its version only to signed-in devices
  const serverVersion = typeof me?.server_version === "string" ? me.server_version : undefined;
  // read once per dialog, so the link carries exactly the line the dialog shows
  const phone = report ? thisPhone(serverVersion) : undefined;

  const leave = async (how: "lock" | "out" | "server") => {
    clearImages();
    forgetLibrary();
    if (how === "lock") lock(true);
    else if (how === "out") await signOut();
    else { await signOut(); await forgetServer(); }
    router.replace("/");
  };
  const closeDel = () => { if (!delBusy) { setDel(""); setDelPw(""); setDelError(undefined); setDelNeedsStep(false); delStep.reset(); } };
  const doDelete = async (withPasskey = false) => {
    setDelError(undefined); setDelBusy(true);
    try {
      await deleteAccount(delPw, delSecond && delWays ? () => takeStep(delStep, withPasskey) : undefined);
      setDel(""); setDelPw("");
      clearImages();
      forgetLibrary();
      router.replace("/");
    } catch (err) {
      if (stepNeeded(err)) setDelNeedsStep(true);
      const e = stepError(err);
      setDelError(e instanceof Error ? e.message : t("That didn't work."));
    } finally {
      setDelBusy(false);
    }
  };
  const toggleBio = async () => {
    setError(undefined);
    try { biometric ? await disableBiometric() : await away(enableBiometric); } catch (e) { setError((e as Error).message); }
  };

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={t("Account")} titleStyle={text.page} />
      </Appbar.Header>
      {/* Grouped as the web's Account: who and how much at the top; then the library, security (account-wide), this
          phone's lock and privacy, help and about; leaving and deleting last. Devices (with each one's last upload)
          has its own screen, so the summary only points there when a phone seems to have stopped backing up. */}
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 24 }}>
        <View style={st.block}>
          <Text variant="titleMedium" numberOfLines={1}>{me?.user.email}</Text>
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }} numberOfLines={1}>{server.replace(/^https:\/\//, "")}</Text>
          {storage ? (
            <View style={{ marginTop: 16 }}><StorageView a={storage} compact /></View>
          ) : usage ? (
            <View style={{ marginTop: 16 }}>
              <Text variant="bodyMedium" style={{ marginBottom: 8 }}>
                {usage.unlimited ? t("{used} used", { used: gb(usage.used_bytes) }) : t("{used} of {quota} used", { used: gb(usage.used_bytes), quota: gb(usage.quota_bytes) })}
              </Text>
              {!usage.unlimited ? <ProgressBar progress={Math.min(1, usage.used_bytes / Math.max(1, usage.quota_bytes))} color={th.colors.primary} style={{ height: 5, borderRadius: 3, backgroundColor: th.colors.outlineVariant }} /> : null}
            </View>
          ) : null}
        </View>
        {stale ? <List.Item title={staleSummary(stale)} titleNumberOfLines={3} titleStyle={{ color: th.colors.error }} description={t("Devices")}
          left={() => <View style={st.icon}><Icon name="phone" color={th.colors.error} /></View>} onPress={() => router.push("/devices")} style={st.item} /> : null}
        <View style={{ paddingHorizontal: 16 }}><Problem>{error}</Problem></View>
        {isAdmin(me) ? <List.Item title={t("Administration")} description={t("People, invites, storage limits and the server")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="users" color={th.colors.primary} /></View>} onPress={() => router.push("/admin")} style={st.item} /> : null}

        <Divider />
        <List.Subheader>{t("Photos")}</List.Subheader>
        <List.Item title={t("Backup")} description={t("Back up new photos and videos automatically")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="cloud" color={th.colors.primary} /></View>} onPress={() => router.push("/backup")} style={st.item} />
        <List.Item title={t("Search and people")} description={t("Find photos by what and who is in them")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="search" color={th.colors.primary} /></View>} onPress={() => router.push("/search-settings")} style={st.item} />
        <SwitchItem title={t("Memories")} description={t("Show photos from this day in earlier years, a look back at each year, and trips suggested in Albums. Found on this phone; the server learns nothing unless you save a trip as an album.")}
          left={() => <View style={st.icon}><Icon name="photos" color={th.colors.primary} /></View>}
          value={memoriesOn} onValueChange={setMemoriesOn} style={st.item} />
        {memoriesOn ? <List.Item title={t("Custom reviews")} description={t("Your own searches as a story, daily, weekly or monthly")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="sparkle" color={th.colors.primary} /></View>} onPress={() => router.push("/reviews")} style={st.item} /> : null}
        <SwitchItem title={t("Play motion photos once when they open")} description={t("Photos taken with a moment of video move briefly, without sound. Touch and hold a photo to play it again.")}
          left={() => <View style={st.icon}><Icon name="live" color={th.colors.primary} /></View>}
          value={motionOn} onValueChange={setMotionAutoplay} style={st.item} />
        {me?.map ? <SwitchItem title={t("Map")} description={t("Your photos on a map. Map images from {who}.", { who: mapProviderLong() })}
          left={() => <View style={st.icon}><Icon name="map" color={th.colors.primary} /></View>}
          value={mapOn} onValueChange={(v) => setMapOn(v)} style={st.item} /> : null}
        <List.Item title={t("Duplicates and similar photos")} description={t("Find photos that are there twice or look nearly the same")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="similar" color={th.colors.primary} /></View>} onPress={() => router.push("/duplicates")} style={st.item} />
        <List.Item title={t("Free up space")} description={t("Remove photos from this phone that are already in Cipherfilm")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="phone" color={th.colors.primary} /></View>} onPress={() => router.push("/free-space")} style={st.item} />
        {serverShares(me) ? <List.Item title={t("Sharing")} description={sigState === "mismatch" ? t("Your sharing key needs attention") : t("Verify encryption, people you share with, your links")}
          descriptionNumberOfLines={3} descriptionStyle={sigState === "mismatch" ? { color: th.colors.error } : undefined}
          left={() => <View style={st.icon}><Icon name="users" color={th.colors.primary} /></View>} onPress={() => router.push("/sharing")} style={st.item} /> : null}

        <Divider />
        <List.Subheader>{t("Security")}</List.Subheader>
        <List.Item title={t("Two-step sign-in")} description={me?.two_factor ? t("On: a new sign-in also needs a code") : t("Off: ask for a code from an authenticator app too")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="key" color={th.colors.primary} /></View>} onPress={() => router.push("/two-step")} style={st.item} />
        <List.Item title={t("Sign in with passkey")} description={t("Sign in and unlock without your password")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="fingerprint" color={th.colors.primary} /></View>} onPress={() => router.push("/signin-passkeys")} style={st.item} />
        <List.Item title={t("Change password")} description={t("Also gives you a new recovery key, and signs out your other devices")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="lock" color={th.colors.primary} /></View>} onPress={() => router.push("/password")} style={st.item} />
        {ssoState && (ssoState.available || ssoState.linked) ? (
          <List.Item title={t("Single sign-on")}
            description={ssoState.linked
              ? (ssoState.can_unlink ? t("Linked: you sign in with {name}. Tap to remove the link.", { name: nameOf(ssoState.display_name) }) : t("Linked: you sign in with {name}.", { name: nameOf(ssoState.display_name) }))
              : t("Not linked. Link it in Cipherfilm in the browser.")}
            descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="key" color={th.colors.primary} /></View>}
            onPress={ssoState.linked && ssoState.can_unlink ? () => setUnlink(true) : undefined} style={st.item} />
        ) : null}
        <List.Item title={t("Devices")} description={t("Where you're signed in, and when each last uploaded")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="phone" color={th.colors.primary} /></View>} onPress={() => router.push("/devices")} style={st.item} />
        <NoticeAlertsSwitch style={st.item} iconStyle={st.icon} />
        <Text variant="bodySmall" style={[st.note, { color: th.colors.onSurfaceVariant }]}>
          {t("Photos are encrypted on this phone before upload. The server only stores encrypted data. To make a new recovery key without changing your password, use Cipherfilm in the browser.")}
        </Text>

        <Divider />
        <List.Subheader>{t("This phone")}</List.Subheader>
        <SwitchItem title={t("Unlock with fingerprint or face")}
          description={bioOk || biometric ? t("Your key stays in this phone's secure hardware") : t("Set up fingerprint or face unlock in Android settings first")}
          left={() => <View style={st.icon}><Icon name="fingerprint" color={bioOk || biometric ? th.colors.primary : th.colors.onSurfaceDisabled} /></View>}
          value={biometric} onValueChange={toggleBio} disabled={!bioOk && !biometric} style={st.item} />
        <List.Item title={t("Lock when you leave the app")} description={CHOICES.find((c) => c.after === auto.after)?.label}
          left={() => <View style={st.icon}><Icon name="lock" color={th.colors.primary} /></View>} onPress={() => setPickLock(true)} style={st.item} />
        <SwitchItem title={t("Lock when the screen turns off")}
          left={() => <View style={st.icon}><Icon name="phone" color={th.colors.primary} /></View>}
          value={auto.screenOff} onValueChange={(v) => setAutoLock({ screenOff: v })} style={st.item} />
        <SwitchItem title={t("Shake to lock and close")}
          description={t("Two strong shakes lock and close Cipherfilm")}
          left={() => <View style={st.icon}><Icon name="phone" color={th.colors.primary} /></View>}
          value={shake} onValueChange={setShake} style={st.item} />
        <SwitchItem title={t("Allow screenshots")}
          description={shots ? t("Other apps and the recent-apps preview can see what's on screen") : t("Blocked, and recent apps show only the icon")}
          left={() => <View style={st.icon}><Icon name="phone" color={th.colors.primary} /></View>}
          value={shots} onValueChange={setScreenshots} style={st.item} />
        <SwitchItem title={t("Ask before Back closes the app")}
          description={t("On Photos, Search, Albums and Map")}
          left={() => <View style={st.icon}><Icon name="back" color={th.colors.primary} /></View>}
          value={askClose} onValueChange={setAskBeforeClosing} style={st.item} />

        <Divider />
        <List.Subheader>{t("Help and about")}</List.Subheader>
        <List.Item title={t("Report a problem")} description={t("Opens the issue form in the browser")}
          onPress={() => setReport(true)} style={st.item} />
        <List.Item title={t("Suggest an idea")} description={t("Opens the idea form in the browser")}
          onPress={() => { expectAway(); inBrowser(IDEA_FORM); }} style={st.item} />
        <List.Item title={t("How Cipherfilm works")} description={t("The short introduction again")}
          onPress={() => router.push({ pathname: "/welcome", params: { again: "1" } })} style={st.item} />
        <List.Item title={t("Share Cipherfilm")} description={t("Send a link to the app, or copy it")}
          onPress={() => { expectAway(); Share.share({ message: shareMessage() }, { dialogTitle: t("Share Cipherfilm") }).catch(() => {}); }} style={st.item} />
        {rateOffered() ? <List.Item title={t("Rate Cipherfilm")} description={t("Opens the app's page in the Play Store")}
          onPress={() => { expectAway(); Linking.openURL(PLAY_APP_LISTING).catch(() => inBrowser(PLAY_LISTING)); }} style={st.item} /> : null}
        <List.Item title={t("Privacy policy")} description={privacyUrl().replace("https://", "")}
          onPress={() => { expectAway(); Linking.openURL(privacyUrl()); }} style={st.item} />
        <List.Item title={t("App version")} description={app ?? t("Unknown")} style={st.item} />
        <List.Item title={t("Server version")} description={serverVersion ?? t("Unknown")} style={st.item} />
        {/* the sources ask to be named: GeoNames for the place names (always used), the text-in-photos models' license, OpenStreetMap for the map */}
        <List.Item title={t("Credits")} description={[t("Place names: GeoNames, CC BY 4.0."), t("Text recognition: PaddleOCR models, Apache 2.0."), me?.map ? (mapProvider() === "OpenFreeMap" ? t("Map data © OpenStreetMap contributors, © OpenMapTiles.") : t("Map data: see the credits on the map.")) : ""].filter(Boolean).join(" ")}
          descriptionNumberOfLines={4} style={st.item} />

        {/* leaving and deleting last, the one that can't be undone at the very end */}
        <Divider />
        <List.Item title={t("Lock now")} description={t("Unlock again to see your photos")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="lock" color={th.colors.primary} /></View>} onPress={() => leave("lock")} style={st.item} />
        <List.Item title={t("Sign out")} description={t("Removes your account from this phone")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="logout" color={th.colors.primary} /></View>} onPress={() => setConfirmOut(true)} style={st.item} />
        <List.Item title={t("Delete account")} titleStyle={{ color: th.colors.error }} description={t("Deletes your account and all your photos")}
          descriptionNumberOfLines={3} left={() => <View style={st.icon}><Icon name="trash" color={th.colors.error} /></View>} onPress={() => setDel("warn")} style={st.item} />
      </ScrollView>
      <Portal>
        <Dialog visible={pickLock} onDismiss={() => setPickLock(false)}>
          <Dialog.Title>{t("Lock when you leave the app")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium" style={{ marginBottom: 8 }}>{t("Backup keeps running while locked.")}</Text>
            <Text variant="bodySmall" style={{ marginBottom: 8, color: th.colors.onSurfaceVariant }}>{t("\"Immediately\" or \"Lock when the screen turns off\" protects your photos best.")}</Text>
            <RadioButton.Group value={String(auto.after)} onValueChange={(v) => { setAutoLock({ after: Number(v) }); setPickLock(false); }}>
              {CHOICES.map((c) => <RadioButton.Item key={c.after} label={c.label} value={String(c.after)} />)}
            </RadioButton.Group>
          </Dialog.Content>
        </Dialog>
        {/* asks first and shows exactly what the link fills in; the browser opens it, the app sends nothing */}
        <Dialog visible={report} onDismiss={() => setReport(false)}>
          <Dialog.Title>{t("Report a problem")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("You'll continue in the browser, on the project's issue tracker (posting needs a free account there). We'll fill in this phone's details:")}</Text>
            <Text variant="bodyMedium" style={{ marginVertical: 12, fontWeight: "600" }}>{phone ? summary(phone) : ""}</Text>
            <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("Nothing else is sent: no server address, e-mail, photos or names.")}</Text>
          </Dialog.Content>
          <Dialog.Actions style={st.stacked}>
            <Button mode="contained" onPress={() => { setReport(false); expectAway(); inBrowser(reportUrl(phone)); }}>{t("Include details")}</Button>
            <Button onPress={() => { setReport(false); expectAway(); inBrowser(reportUrl()); }}>{t("Without details")}</Button>
            <Button onPress={() => setReport(false)}>{t("Cancel")}</Button>
          </Dialog.Actions>
        </Dialog>
        <Dialog visible={confirmOut} onDismiss={() => setConfirmOut(false)}>
          <Dialog.Title>{t("Sign out of this phone?")}</Dialog.Title>
          <Dialog.Content><Text variant="bodyMedium">{t("Your photos stay in Cipherfilm. This phone deletes its copy of your library, its settings and its saved key, and backup stops. You need your password to sign in again.")}</Text></Dialog.Content>
          {/* three actions don't fit side by side (least of all with large text): stacked, as Material does */}
          <Dialog.Actions style={st.stacked}>
            <Button onPress={() => { setConfirmOut(false); leave("out"); }}>{t("Sign out")}</Button>
            <Button onPress={() => { setConfirmOut(false); leave("server"); }}>{t("Sign out and change address")}</Button>
            <Button onPress={() => setConfirmOut(false)}>{t("Cancel")}</Button>
          </Dialog.Actions>
        </Dialog>
        <Dialog visible={del === "warn"} onDismiss={closeDel}>
          <Dialog.Title>{t("Delete your account?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("All your photos, videos, albums, people and search data are deleted from {server} right away. Nobody can bring them back, not even an admin. All your devices are signed out.", { server: server.replace(/^https:\/\//, "") })}</Text>
            <Text variant="bodyMedium" style={{ marginTop: 12 }}>{t("Photos on this phone stay on it. Save anything else you want to keep first.")}</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={closeDel}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} onPress={() => setDel("password")}>{t("Continue")}</Button>
          </Dialog.Actions>
        </Dialog>
        <Dialog visible={del === "password"} onDismiss={closeDel}>
          <Dialog.Title>{t("Enter your password")}</Dialog.Title>
          <Dialog.Content>
            <Field label={t("Password")} value={delPw} onChangeText={setDelPw} password textContentType="password" autoComplete="current-password" autoFocus
              hint={delBusy ? t("Checking your password…") : undefined} />
            {delSecond && delWays ? <SecondStepFields step={delStep} ways={delWays} /> : null}
            <Problem>{delError}</Problem>
          </Dialog.Content>
          {/* with the passkey, three actions: stacked, as for signing out */}
          <Dialog.Actions style={delStacked ? st.stacked : undefined}>
            {delStacked ? null : <Button onPress={closeDel} disabled={delBusy}>{t("Cancel")}</Button>}
            {delStacked ? (
              <Button textColor={th.colors.error} onPress={() => doDelete(true)} disabled={delBusy || !delPw}>{t("Delete with a passkey")}</Button>
            ) : null}
            {!delSecond || !delWays || delButtons.code ? (
              <Button textColor={th.colors.error} onPress={() => doDelete(false)} icon={delBusy ? busyIcon : undefined}
                disabled={delBusy || !delPw || (delSecond && (!delWays || !stepReady(delStep, delWays)))}>{t("Delete account")}</Button>
            ) : null}
            {delStacked ? <Button onPress={closeDel} disabled={delBusy}>{t("Cancel")}</Button> : null}
          </Dialog.Actions>
        </Dialog>
        <Dialog visible={unlink} onDismiss={closeUnlink}>
          <Dialog.Title>{t("Remove the link?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium" style={{ marginBottom: 12 }}>{t("You'll sign in with your e-mail and password again. Enter your password to confirm.")}</Text>
            <Field label={t("Password")} value={unPw} onChangeText={setUnPw} password textContentType="password" autoComplete="current-password" autoFocus
              hint={unBusy ? t("Checking your password…") : undefined} />
            {unSecond && unWays ? <SecondStepFields step={unStep} ways={unWays} /> : null}
            <Problem>{unError}</Problem>
          </Dialog.Content>
          <Dialog.Actions style={unSecond && unButtons.passkey ? st.stacked : undefined}>
            <Button onPress={closeUnlink} disabled={unBusy}>{t("Cancel")}</Button>
            {unSecond && unButtons.passkey ? (
              <Button onPress={() => doUnlink(true)} disabled={unBusy || !unPw}>{t("Remove with a passkey")}</Button>
            ) : null}
            {!unSecond || !unWays || unButtons.code ? (
              <Button onPress={() => doUnlink(false)} icon={unBusy ? busyIcon : undefined}
                disabled={unBusy || !unPw || (unSecond && (!unWays || !stepReady(unStep, unWays)))}>{t("Remove link")}</Button>
            ) : null}
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}

const st = StyleSheet.create({
  block: { paddingHorizontal: 16, paddingVertical: 16 },
  note: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16 },
  item: { minHeight: 64, paddingHorizontal: 8 },
  icon: { width: 40, alignItems: "center", justifyContent: "center", marginLeft: 8 },
  stacked: { flexDirection: "column", alignItems: "flex-end", gap: 4 },
});
