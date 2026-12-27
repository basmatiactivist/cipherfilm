import { useCallback, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Appbar, Button, Divider, List, Portal, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { getSodium } from "@crypto/sodium";
import { MAX_PARTNER_PEOPLE } from "@crypto/partner";
import { Dialog, Field, Problem, SwitchItem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { text } from "../tokens";
import { busyIcon, Loading } from "../Loader";
import { locale, t, tn } from "../i18n";
import { refreshShares, useShares } from "../sharesStore";
import { ApiError } from "../api";
import { createShare, invite, lookupPerson, removeMember, ShareNeedsCheck, stopSharing, type Found, type MemberView, type Share } from "../shares";
import { rotate } from "../sharesUpkeep";
import { VerifyButton } from "../VerifyButton";
import { sharingAllowed } from "../sigkey";
import { useSession } from "../session";
import { dayText, loadPartnerSettings, parseDay, savePartnerSettings, settingsFor, type LoadedSettings } from "../partnerSettings";
import { runPartnerCatchUp, usePartnerCatchUp } from "../partnerCatchUp";
import { ownPartnerShare } from "../shareLists";

const MAX_PEOPLE = 5;

/** What the owner chose: from which day (-1 while the day typed isn't one), which people (ids of the people document),
 *  places. */
interface Choice { since: number; people: string[]; places: boolean }
const EVERYTHING: Choice = { since: 0, people: [], places: false };

/** Account › Sharing › Share your library (docs/SHARING.md section 19): one share of the whole library (or the part
 *  chosen), view only, with up to five people of this server. The owner's unlocked phone keeps it filled
 *  (partnerCatchUp.ts). */
export default function Partner() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me } = useSession();
  const { shares, error: sharesError } = useShares();
  const sh = ownPartnerShare(shares);
  const run = usePartnerCatchUp();
  const [loaded, setLoaded] = useState<LoadedSettings | null>(null);
  const [loadErr, setLoadErr] = useState<string>();
  const [names, setNames] = useState<{ id: string; name: string }[] | null>(null);
  const [choice, setChoice] = useState<Choice>(EVERYTHING);
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [parked, setParked] = useState<Found | null>(null);
  const [member, setMember] = useState<MemberView | null>(null);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState<string>();
  const [note, setNote] = useState<string>();
  const allowed = sharingAllowed(me) && !sh?.frozen;

  const reloadSettings = () => loadPartnerSettings().then((l) => { setLoaded(l); setLoadErr(undefined); }, (e) => setLoadErr(e instanceof Error ? e.message : t("That didn't work.")));
  useEffect(() => {
    refreshShares().catch(() => {});
    reloadSettings();
    import("../search/people").then((m) => m.namedPeople()).then(setNames, () => setNames([]));
  }, []);
  // back from Verify encryption: the invitation dialog again, with the key as it stands now
  useFocusEffect(useCallback(() => {
    if (!parked) return;
    const p = parked;
    setParked(null);
    lookupPerson(p.keys.email).then(setFound, () => setFound(p));
  }, [parked]));
  const current = sh ? settingsFor(loaded, sh.id) : null;

  const task = async (name: string, f: () => Promise<string | void>) => {
    setBusy(name); setProblem(undefined);
    try { const m = await f(); if (m) setNote(m); await refreshShares(); }
    catch (e) { setProblem(e instanceof ShareNeedsCheck ? e.message : e instanceof Error ? e.message : t("That didn't work.")); }
    finally { setBusy(""); }
  };
  const look = () => task("look", async () => { setFound(await lookupPerson(email)); });

  /** Shares the library with the person found: the share, the settings for it, the invitation (role: can view). */
  const start = () => task("share", async () => {
    const f = found!;
    let id = sh?.id;
    if (!id) {
      const s = await getSodium();
      id = s.to_hex(s.randombytes_buf(16));
      try { await createShare(id, "partner", "Library"); }
      catch (e) {
        if (e instanceof ApiError && e.status === 409) throw new Error(t("Your library is shared already. The list below shows with whom."));
        throw e;
      }
    }
    await savePartnerSettings({ s: id, ...choice });
    await invite(id, f, "view");
    setFound(null); setEmail("");
    await reloadSettings();
    void runPartnerCatchUp();
    return t("Invited {email}.", { email: f.person.identity?.email ?? "" });
  });
  /** One more person, with the settings as they are. */
  const inviteMore = () => task("share", async () => {
    const f = found!;
    await invite(sh!.id, f, "view");
    setFound(null); setEmail("");
    return t("Invited {email}.", { email: f.person.identity?.email ?? "" });
  });
  const saveChoice = (c: Choice) => task("settings", async () => {
    await savePartnerSettings({ s: sh!.id, ...c });
    setEditing(false);
    await reloadSettings();
    void runPartnerCatchUp();
    return t("Saved. Your shared library follows in a moment.");
  });

  const people = sh ? sh.members : [];
  const full = people.filter((m) => m.state !== "left").length >= MAX_PEOPLE;

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={t("Share your library")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 32 }} keyboardShouldPersistTaps="handled">
        <View style={{ paddingHorizontal: 16, gap: 8 }}>
          <Problem>{problem ?? loadErr ?? sharesError ?? undefined}</Problem>
          <Text variant="bodyMedium">{t("Share your photos with up to five people on this server. They can view them, end-to-end encrypted, and save copies. They can't add, change or delete anything. Your locked folder and archive are never shared.")}</Text>
        </View>
        {!shares || !loaded && !loadErr ? <Loading inline label={t("Loading…")} /> : !sh ? (
          <>
            <List.Subheader>{t("What to share")}</List.Subheader>
            <ChoiceForm value={choice} onChange={setChoice} names={names} />
            <Divider style={{ marginTop: 8 }} />
            <List.Subheader>{t("With whom")}</List.Subheader>
            {allowed ? (
              <View style={{ paddingHorizontal: 16, gap: 8 }}>
                <Field label={t("E-mail")} value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="off" onSubmitEditing={look} />
                <Button mode="contained" onPress={look} disabled={!email.trim() || !!busy || choice.since < 0} icon={busy === "look" ? busyIcon : undefined} style={{ alignSelf: "flex-start" }}>{t("Continue")}</Button>
              </View>
            ) : <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Sharing is turned off on this server.")}</Text>}
          </>
        ) : (
          <>
            <List.Subheader>{t("Shared with")}</List.Subheader>
            {people.map((m) => (
              <List.Item key={m.userId} title={m.email} description={memberLine(m)} descriptionNumberOfLines={2}
                left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name={m.status === "ok" ? "user" : "shield"} color={m.status === "ok" ? th.colors.primary : th.colors.error} /></View>}
                onPress={() => setMember(m)} />
            ))}
            {!people.length ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("No one yet. Invite someone below.")}</Text> : null}
            {allowed && !full ? (
              <View style={{ paddingHorizontal: 16, paddingTop: 8, gap: 8 }}>
                <Field label={t("Invite by e-mail")} value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="off" onSubmitEditing={look} />
                <Button mode="outlined" onPress={look} disabled={!email.trim() || !!busy} icon={busy === "look" ? busyIcon : undefined} style={{ alignSelf: "flex-start" }}>{t("Invite")}</Button>
              </View>
            ) : full ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Your library can be shared with up to five people.")}</Text> : null}
            <Divider style={{ marginTop: 16 }} />
            <List.Subheader>{t("Status")}</List.Subheader>
            <View style={{ paddingHorizontal: 16, gap: 4 }}>
              <Text variant="bodyMedium">{tn(sh.itemCount, "{n} item shared", "{n} items shared")}</Text>
              {run.running ? <Loading inline label={t("Catching up…")} /> : null}
              {run.error ? <Problem>{run.error}</Problem> : null}
              {sh.keyDue ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("The key is being renewed for those who still have access.")}</Text> : null}
              <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("New photos are added while Cipherfilm is open and unlocked on one of your devices.")}</Text>
            </View>
            <Divider style={{ marginTop: 16 }} />
            <List.Subheader>{t("What is shared")}</List.Subheader>
            {current ? (
              <Text variant="bodyMedium" style={{ paddingHorizontal: 16 }}>{choiceLine(current, names)}</Text>
            ) : (
              <View style={{ paddingHorizontal: 16 }}>
                <Problem>{loaded?.problem === "rollback"
                  ? t("Your sharing settings on the server are older than ones this phone saw. Nothing new is shared until you save them again.")
                  : loaded?.problem === "unreadable"
                    ? t("Your sharing settings can't be read. Nothing new is shared until you save them again.")
                    : t("Choose what to share. Nothing is added until you save it.")}</Problem>
              </View>
            )}
            {allowed ? <Button mode="text" onPress={() => { setChoice(current ? { since: current.since, people: current.people, places: current.places } : EVERYTHING); setEditing(true); }}
              style={{ alignSelf: "flex-start", marginLeft: 8, marginTop: 4 }}>{t("Change")}</Button> : null}
            <Divider style={{ marginTop: 16 }} />
            <List.Item title={t("Stop sharing")} titleStyle={{ color: th.colors.error }} description={t("Everyone loses access to your library. Your photos stay yours.")} descriptionNumberOfLines={3}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="slash" color={th.colors.error} /></View>} onPress={() => setStopping(true)} />
          </>
        )}
      </ScrollView>
      <Portal>
        <Dialog visible={!!found} onDismiss={() => setFound(null)}>
          <Dialog.Title>{t("Share your library with {email}?", { email: found?.person.identity?.email ?? "" })}</Dialog.Title>
          <Dialog.ScrollArea style={{ paddingHorizontal: 24 }}>
            <ScrollView>
              <Text variant="bodyMedium" style={{ marginVertical: 8 }}>{t("They can view the photos you share and save copies. They can't add anything.")}</Text>
              {found ? <VerifyButton person={found.person} email={found.person.identity?.email ?? ""} beforeOpen={() => { setParked(found); setFound(null); }} /> : null}
            </ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button onPress={() => setFound(null)}>{t("Cancel")}</Button>
            <Button onPress={sh ? inviteMore : start} disabled={!!busy || found?.person.pin === "changed" || (!sh && choice.since < 0)} icon={busy === "share" ? busyIcon : undefined}>{t("Share")}</Button>
          </Dialog.Actions>
        </Dialog>
        <Dialog visible={editing} onDismiss={() => setEditing(false)}>
          <Dialog.Title>{t("What to share")}</Dialog.Title>
          <Dialog.ScrollArea style={{ paddingHorizontal: 0 }}>
            <ScrollView keyboardShouldPersistTaps="handled"><ChoiceForm value={choice} onChange={setChoice} names={names} /></ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button onPress={() => setEditing(false)}>{t("Cancel")}</Button>
            <Button onPress={() => saveChoice(choice)} disabled={!!busy || choice.since < 0} icon={busy === "settings" ? busyIcon : undefined}>{t("Save")}</Button>
          </Dialog.Actions>
        </Dialog>
        {sh && member ? <MemberDialog sh={sh} m={member} busy={busy} onClose={() => setMember(null)}
          onRemove={() => task("remove", async () => {
            const m = member;
            await removeMember(sh.id, m.userId);
            setMember(null);
            // the new key at once: the removed person had the old one (docs/SHARING.md section 3.8); else at the next unlock
            await rotate(sh.id).catch(() => {});
            return t("Removed {email}.", { email: m.email });
          })} /> : null}
        <Dialog visible={stopping} onDismiss={() => setStopping(false)}>
          <Dialog.Title>{t("Stop sharing your library?")}</Dialog.Title>
          <Dialog.Content><Text variant="bodyMedium">{t("Everyone you share it with loses access. They keep any copies they already saved.")}</Text></Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setStopping(false)}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} disabled={!!busy} icon={busy === "stop" ? busyIcon : undefined}
              onPress={() => task("stop", async () => { await stopSharing(sh!.id); setStopping(false); return t("Your library isn't shared anymore."); })}>{t("Stop sharing")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      <Snackbar visible={!!note} onDismiss={() => setNote(undefined)} duration={5000}>{note}</Snackbar>
    </View>
  );
}

/** From which day, which people, places. */
function ChoiceForm({ value, onChange, names }: { value: Choice; onChange: (c: Choice) => void; names: { id: string; name: string }[] | null }) {
  const th = useAppTheme();
  const [day, setDay] = useState(dayText(value.since));
  useEffect(() => { if (value.since >= 0) setDay(dayText(value.since)); }, [value.since]);
  const parsed = parseDay(day);
  const toggle = (id: string) => {
    const has = value.people.includes(id);
    if (!has && value.people.length >= MAX_PARTNER_PEOPLE) return;
    onChange({ ...value, people: has ? value.people.filter((x) => x !== id) : [...value.people, id] });
  };
  // a chosen person no longer in the people document (forgotten on another device) still shows, so it can be taken out
  const shown = [...(names ?? []), ...value.people.filter((id) => !names?.some((n) => n.id === id)).map((id) => ({ id, name: t("Someone you named before") }))];
  return (
    <View>
      <View style={{ paddingHorizontal: 16, gap: 4 }}>
        <Field label={t("From (optional)")} value={day} placeholder="2024-05-01" keyboardType="numbers-and-punctuation"
          onChangeText={(x) => { setDay(x); onChange({ ...value, since: parseDay(x) ?? -1 }); }}
          hint={parsed === null ? t("Enter a date as year-month-day, or leave it empty.") : t("Empty: your whole library. Otherwise photos taken on or after this day.")} />
      </View>
      <List.Subheader>{t("Only photos of these people (optional)")}</List.Subheader>
      {names === null ? <Loading inline label={t("Loading…")} /> : !shown.length
        ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Name people under Search › People to choose them here.")}</Text>
        : shown.map((p) => {
          const on = value.people.includes(p.id);
          return (
            <List.Item key={p.id} title={p.name} onPress={() => toggle(p.id)} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
              right={() => <View style={{ justifyContent: "center" }}>{on ? <Icon name="check" color={th.colors.primary} /> : null}</View>} />
          );
        })}
      {value.people.length ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("People are found on this phone. Photos are added once face search has looked at your whole library.")}</Text> : null}
      <SwitchItem title={t("Include places")} description={t("They see where the photos were taken. Off: places stay private, and photos whose file holds or may hold a place are shared without their original file.")}
        value={value.places} onValueChange={(places) => onChange({ ...value, places })} />
    </View>
  );
}

/** The settings in one line. */
function choiceLine(c: Choice, names: { id: string; name: string }[] | null): string {
  const parts: string[] = [c.since ? t("Photos from {day} on", { day: new Date(c.since).toLocaleDateString(locale()) }) : t("Your whole library")];
  if (c.people.length) parts.push(t("only of {people}", { people: c.people.map((id) => names?.find((n) => n.id === id)?.name ?? "…").join(", ") }));
  parts.push(c.places ? t("with places") : t("without places"));
  return parts.join(" · ");
}

function memberLine(m: MemberView): string {
  const state = m.state === "invited" ? t("Invited") : m.state === "left" ? t("Left") : t("Joined");
  const status = m.status === "unverified" ? t("Not verified") : m.person?.pin === "changed" ? t("Key changed") : m.person?.compared ? t("Verified") : "";
  return [state, t("Can view"), status].filter(Boolean).join(" · ");
}

function MemberDialog({ sh, m, busy, onClose, onRemove }: { sh: Share; m: MemberView; busy: string; onClose: () => void; onRemove: () => void }) {
  const th = useAppTheme();
  const [removing, setRemoving] = useState(false);
  return (
    <Dialog visible onDismiss={onClose}>
      <Dialog.Title>{m.email}</Dialog.Title>
      <Dialog.Content>
        {removing
          ? <Text variant="bodyMedium">{t("{email} loses access to your library and keeps anything already downloaded or saved.", { email: m.email })}</Text>
          : (
            <>
              {m.person ? <VerifyButton person={m.person} email={m.email} beforeOpen={onClose} onVerified={() => { refreshShares().catch(() => {}); }} /> : null}
              {m.status === "unverified" ? <Problem>{t("This member's key isn't the one you signed. Verify encryption with them, or remove them.")}</Problem> : null}
            </>
          )}
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={removing ? () => setRemoving(false) : onClose}>{removing ? t("Cancel") : t("Close")}</Button>
        {sh.state === "owner" ? (
          <Button textColor={th.colors.error} disabled={!!busy} icon={busy === "remove" ? busyIcon : undefined} onPress={() => (removing ? onRemove() : setRemoving(true))}>{t("Remove")}</Button>
        ) : null}
      </Dialog.Actions>
    </Dialog>
  );
}
