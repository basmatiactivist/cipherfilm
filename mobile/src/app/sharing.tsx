import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Appbar, Button, Divider, List, Portal, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { getSodium, type Sodium } from "@crypto/sodium";
import { Dialog, Field, Problem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { text } from "../tokens";
import { busyIcon, Loading } from "../Loader";
import { t, tn } from "../i18n";
import { ownPartnerShare } from "../shareLists";
import { contactsBlocked, loadContacts, ownFingerprint, pinnedPeople, startContactsAgain, useContacts, type Person } from "../contacts";
import type { ContactsDoc } from "@crypto/contacts";
import { putKeyBack, serverShares, sharingAllowed, useSigKeyState } from "../sigkey";
import { refreshShares, useShares } from "../sharesStore";
import { LinkRow } from "../LinkDialog";
import { linksOf } from "../shareLinks";
import { openVerify } from "../verifyTarget";
import { lookupPerson, type Share } from "../shares";
import { verifyStatusOf } from "../contacts";
import { useSession } from "../session";
import { SecondStepFields, stepReady, takeStep, useSecondStep, useStepWays } from "../SecondStep";
import { stepButtons } from "../twoStep";
import { loadSharing, unblock, type BlockedPerson } from "../safety";

/** Account › Sharing: this account's fingerprint, the people it shares with (pinned keys, each with Verify encryption), its links,
 *  and the warning when the server's copy of its sharing key isn't the one its devices make. */
export default function Sharing() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me } = useSession();
  const sig = useSigKeyState();
  const { doc, blocked } = useContacts();
  const [restart, setRestart] = useState(false);
  const [restartErr, setRestartErr] = useState<string>();
  const { shares, error: sharesErr } = useShares();
  const [contactsErr, setContactsErr] = useState<string>();
  const [fp, setFp] = useState("");
  const [s, setS] = useState<Sodium | null>(null);
  const [opening, setOpening] = useState("");
  const [note, setNote] = useState<string>();
  const [fixing, setFixing] = useState(false);
  // the people this account blocked (null: loading; the error where they couldn't be loaded)
  const [blockedPeople, setBlockedPeople] = useState<BlockedPerson[] | null>(null);
  const [blockedErr, setBlockedErr] = useState<string>();
  const [unblocking, setUnblocking] = useState("");
  const loadBlocked = () => loadSharing().then((st) => { setBlockedPeople(st.blocked); setBlockedErr(undefined); },
    (e) => setBlockedErr(e instanceof Error ? e.message : t("That didn't work.")));
  const doUnblock = async (p: BlockedPerson) => {
    setUnblocking(p.userId);
    try { await unblock(p.userId); setNote(t("Unblocked {email}.", { email: p.email })); await loadBlocked(); }
    catch (e) { setNote(e instanceof Error ? e.message : t("That didn't work.")); } finally { setUnblocking(""); }
  };
  useEffect(() => {
    ownFingerprint().then(setFp, () => {});
    getSodium().then(setS);
    loadBlocked();
  }, []);
  // the list of people and the links, again each time the screen shows (a link made in an album, a sign-in finished late)
  const reload = () => {
    loadContacts().then(() => setContactsErr(undefined), (e) => setContactsErr(contactsBlocked() ? undefined : e instanceof Error ? e.message : t("That didn't work.")));
    refreshShares().catch(() => {});
  };
  useFocusEffect(useCallback(() => { reload(); }, [me?.sig_pubkey]));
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
        {blocked === "account" ? (
          <View style={{ paddingHorizontal: 16, gap: 8 }}>
            <Problem>{t("Sharing is stopped. The server reports your account differently than this phone knows it. Someone with access to the server may be trying to swap keys. Ask your administrator.")}</Problem>
          </View>
        ) : blocked ? (
          <View style={{ paddingHorizontal: 16, gap: 8 }}>
            <Problem>{blocked === "missing"
              ? t("Sharing is stopped: your list of trusted keys is missing on the server. Someone with access to the server may have hidden it to swap the key of a person you share with. Try again later, or sign in on a device you used for sharing before.")
              : t("Sharing is stopped: your list of trusted keys can't be read. Someone with access to the server may have changed it to swap the key of a person you share with. Try again later, or sign in on a device you used for sharing before.")}</Problem>
            <Button mode="outlined" onPress={() => { setRestartErr(undefined); setRestart(true); }} style={{ alignSelf: "flex-start" }}>{t("Start a new list")}</Button>
          </View>
        ) : null}
        <List.Subheader>{t("Your fingerprint")}</List.Subheader>
        <View style={{ paddingHorizontal: 16 }}>
          <Text variant="bodyLarge" selectable style={{ fontFamily: "monospace" }}>{fp || "…"}</Text>
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 6 }}>
            {t("Made on your devices from your keys. To be sure who you share with, open a person below and verify encryption together.")}
          </Text>
        </View>
        <Divider style={{ marginTop: 16 }} />
        {/* the whole library, view only, with a few people of this server (app/partner.tsx) */}
        {(() => {
          const lib = ownPartnerShare(shares);
          const n = lib ? lib.members.filter((m) => m.state !== "left").length : 0;
          return (sharingAllowed(me) || lib) ? (
            <List.Item title={t("Share your library")} description={lib ? tn(n, "Shared with {n} person", "Shared with {n} people") : t("Let someone on this server see your photos")}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="photos" color={th.colors.primary} /></View>}
              right={() => <View style={{ justifyContent: "center" }}><Icon name="forward" color={th.colors.onSurfaceVariant} size={20} /></View>}
              onPress={() => router.push("/partner")} />
          ) : null;
        })()}
        <Divider />
        <List.Subheader>{t("People you share with")}</List.Subheader>
        {blocked ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Not shown while sharing is stopped.")}</Text>
          : contactsErr && !people ? <View style={{ paddingHorizontal: 16, gap: 8 }}><Problem>{contactsErr}</Problem><Button mode="outlined" onPress={reload} style={{ alignSelf: "flex-start" }}>{t("Try again")}</Button></View>
          : !people ? <Loading inline label={t("Loading…")} /> : !people.length
          ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("No one yet. People are added here the first time you share with them.")}</Text>
          : people.map((p) => (
            <List.Item key={p.identity!.userId} title={p.identity!.email} description={personLine(doc, p)}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}>{opening === p.identity!.userId ? <Loading inline /> : <Icon name={p.compared ? "shield" : "user"} color={th.colors.primary} />}</View>}
              right={() => <View style={{ justifyContent: "center" }}><Icon name="forward" color={th.colors.onSurfaceVariant} size={20} /></View>}
              accessibilityLabel={t("Verify encryption with {email}", { email: p.identity!.email })}
              onPress={() => { if (opening) return; setOpening(p.identity!.userId); currentPerson(p, shares).then((cur) => openVerify({ person: cur, email: cur.identity?.email ?? p.identity!.email })).finally(() => setOpening("")); }} />
          ))}
        <Divider style={{ marginTop: 16 }} />
        <List.Subheader>{t("Your links")}</List.Subheader>
        {!shares && sharesErr ? <View style={{ paddingHorizontal: 16, gap: 8 }}><Problem>{sharesErr}</Problem><Button mode="outlined" onPress={reload} style={{ alignSelf: "flex-start" }}>{t("Try again")}</Button></View>
          : !shares && serverShares(me) ? <Loading inline label={t("Loading…")} />
          : !links.length ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Make a link from an album's People and links, or select photos and choose More › Make a link.")}</Text> : null}
        {links.map(({ share, link }) => <LinkRow key={link.id} share={share} link={link} title={share.kind === "selection" ? share.name || t("Shared photos") : share.name} onNote={setNote} />)}
        <Divider style={{ marginTop: 16 }} />
        <List.Subheader>{t("Blocked people")}</List.Subheader>
        {blockedErr ? <View style={{ paddingHorizontal: 16 }}><Problem>{blockedErr}</Problem></View>
          : !blockedPeople ? <Loading inline label={t("Loading…")} />
          : !blockedPeople.length ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("No one. People you block can't send you invitations or notices.")}</Text>
          : blockedPeople.map((p) => (
            <List.Item key={p.userId} title={p.email}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="slash" color={th.colors.onSurfaceVariant} /></View>}
              right={() => <Button compact onPress={() => doUnblock(p)} disabled={!!unblocking} icon={unblocking === p.userId ? busyIcon : undefined}>{t("Unblock")}</Button>} />
          ))}
      </ScrollView>
      <Portal>
        <Dialog visible={restart} onDismiss={() => setRestart(false)}>
          <Dialog.Title>{t("Start a new list?")}</Dialog.Title>
          <Dialog.Content>
            <Problem>{restartErr}</Problem>
            <Text variant="bodyMedium">{t("Only start a new list if you know why the old one is gone. What this device can still read of it is kept. Afterwards, verify encryption again with everyone you share with.")}</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setRestart(false)}>{t("Cancel")}</Button>
            <Button onPress={() => { startContactsAgain().then(() => setRestart(false), (e) => setRestartErr(e instanceof Error ? e.message : t("Couldn't save. Try again."))); }}>{t("Start a new list")}</Button>
          </Dialog.Actions>
        </Dialog>
        {fixing ? <FixKey onClose={(ok) => { setFixing(false); if (ok) setNote(t("Your sharing key is set again.")); }} /> : null}
      </Portal>
      <Snackbar visible={!!note} onDismiss={() => setNote(undefined)} duration={5000}>{note}</Snackbar>
    </View>
  );
}

/** How a pinned person stands, in a few words. */
function personLine(doc: ContactsDoc | null, p: Person): string {
  if (p.identity && doc?.c[p.identity.userId]?.x !== undefined) return t("Key changed, verify again");
  return verifyStatusOf(doc, p).kind === "verified" ? t("Verified") : t("Not verified");
}

/** Their key as it stands now: from an album shared with them, else looked up by e-mail, else the pinned one. So a
 *  changed key shows as changed on the verify screen. */
async function currentPerson(pinned: Person, shares: Share[] | null): Promise<Person> {
  const uid = pinned.identity!.userId;
  for (const sh of shares ?? []) {
    if (sh.ownerId === uid && sh.owner.identity) return sh.owner;
    const m = sh.members.find((x) => x.userId === uid && x.person?.identity);
    if (m?.person) return m.person;
  }
  try { const f = await lookupPerson(pinned.identity!.email); if (f.person.identity) return f.person; } catch { /* gone, or sharing off */ }
  return pinned;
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
