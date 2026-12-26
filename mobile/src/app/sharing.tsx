import { useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Divider, List, Portal, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { getSodium, type Sodium } from "@crypto/sodium";
import { Dialog, Field, Problem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { text } from "../tokens";
import { busyIcon, Loading } from "../Loader";
import { t } from "../i18n";
import { loadContacts, ownFingerprint, pinnedPeople, useContacts, type Person } from "../contacts";
import { putKeyBack, sharingAllowed, useSigKeyState } from "../sigkey";
import { refreshShares, useShares } from "../sharesStore";
import { LinkRow } from "../LinkDialog";
import { linksOf } from "../shareLinks";
import { SafetyCode } from "../SafetyCode";
import { useSession } from "../session";
import { SecondStepFields, stepReady, takeStep, useSecondStep, useStepWays } from "../SecondStep";
import { stepButtons } from "../twoStep";

/** Account › Sharing: this account's fingerprint, the people it shares with (pinned keys, compared or not), its links,
 *  and the warning when the server's copy of its sharing key isn't the one its devices make. */
export default function Sharing() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me } = useSession();
  const sig = useSigKeyState();
  const { doc } = useContacts();
  const { shares } = useShares();
  const [fp, setFp] = useState("");
  const [s, setS] = useState<Sodium | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const [note, setNote] = useState<string>();
  const [fixing, setFixing] = useState(false);
  useEffect(() => {
    ownFingerprint().then(setFp, () => {});
    getSodium().then(setS);
    loadContacts().catch(() => {});
    refreshShares().catch(() => {});
  }, []);
  const people = useMemo(() => (s && doc ? pinnedPeople(s, doc) : null), [s, doc]);
  const links = shares ? linksOf(shares) : [];

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={t("Sharing")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 32 }}>
        {!sharingAllowed(me) ? <View style={{ paddingHorizontal: 16 }}><Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant }}>{t("Sharing is turned off on this server. Albums shared with you stay readable.")}</Text></View> : null}
        {sig === "mismatch" ? (
          <View style={{ paddingHorizontal: 16, gap: 8 }}>
            <Problem>{t("Your sharing key on the server isn't the one your devices make. Someone may have changed it. People you share with see a warning until it is fixed.")}</Problem>
            <Button mode="contained" onPress={() => setFixing(true)} style={{ alignSelf: "flex-start" }}>{t("Put the right key back")}</Button>
          </View>
        ) : null}
        <List.Subheader>{t("Your fingerprint")}</List.Subheader>
        <View style={{ paddingHorizontal: 16 }}>
          <Text variant="bodyLarge" selectable style={{ fontFamily: "monospace" }}>{fp || "…"}</Text>
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 6 }}>
            {t("Made on your devices from your keys. With each person you share with you get a safety code to compare; open them below.")}
          </Text>
        </View>
        <Divider style={{ marginTop: 16 }} />
        <List.Subheader>{t("People you share with")}</List.Subheader>
        {!people ? <Loading inline label={t("Loading…")} /> : !people.length
          ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("No one yet. People are added here the first time you share with them.")}</Text>
          : people.map((p) => (
            <List.Item key={p.identity!.userId} title={p.identity!.email} description={p.compared ? t("Safety code compared") : t("Not compared")}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name={p.compared ? "shield" : "user"} color={th.colors.primary} /></View>}
              onPress={() => setPerson(p)} />
          ))}
        <Divider style={{ marginTop: 16 }} />
        <List.Subheader>{t("Your links")}</List.Subheader>
        {!links.length ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Make a link from an album's People and links, or select photos and choose More › Make a link.")}</Text> : null}
        {links.map(({ share, link }) => <LinkRow key={link.id} share={share} link={link} title={share.kind === "selection" ? share.name || t("Shared photos") : share.name} onNote={setNote} />)}
      </ScrollView>
      <Portal>
        {person ? (
          <Dialog visible onDismiss={() => setPerson(null)}>
            <Dialog.Title>{person.identity!.email}</Dialog.Title>
            <Dialog.Content><SafetyCode person={person} email={person.identity!.email} onChanged={() => setPerson(null)} /></Dialog.Content>
            <Dialog.Actions><Button onPress={() => setPerson(null)}>{t("Close")}</Button></Dialog.Actions>
          </Dialog>
        ) : null}
        {fixing ? <FixKey onClose={(ok) => { setFixing(false); if (ok) setNote(t("Your sharing key is set again.")); }} /> : null}
      </Portal>
      <Snackbar visible={!!note} onDismiss={() => setNote(undefined)} duration={5000}>{note}</Snackbar>
    </View>
  );
}

/** The password (and the second step where it is on) to put this account's own sharing key back on the server. */
function FixKey({ onClose }: { onClose: (ok: boolean) => void }) {
  const { me } = useSession();
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const step = useSecondStep();
  const second = !!me?.two_factor;
  const ways = useStepWays(second);
  const buttons = ways ? stepButtons(ways, step.recovery) : { passkey: false, code: false };
  const go = async (withPasskey: boolean) => {
    setBusy(true); setError(undefined);
    try { await putKeyBack(pw, second && ways ? () => takeStep(step, withPasskey) : undefined); onClose(true); }
    catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  return (
    <Dialog visible onDismiss={() => onClose(false)}>
      <Dialog.Title>{t("Put the right key back")}</Dialog.Title>
      <Dialog.Content>
        <Problem>{error}</Problem>
        <Field label={t("Password")} value={pw} onChangeText={setPw} password textContentType="password" autoComplete="current-password" autoFocus />
        {second && ways ? <SecondStepFields step={step} ways={ways} /> : null}
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={() => onClose(false)}>{t("Cancel")}</Button>
        {second && buttons.passkey ? <Button onPress={() => go(true)} disabled={busy || !pw}>{t("Use a passkey")}</Button> : null}
        {!second || !ways || buttons.code ? (
          <Button onPress={() => go(false)} disabled={busy || !pw || (second && (!ways || !stepReady(step, ways)))} icon={busy ? busyIcon : undefined}>{t("Put it back")}</Button>
        ) : null}
      </Dialog.Actions>
    </Dialog>
  );
}
