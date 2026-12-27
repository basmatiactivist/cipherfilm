// Account › Passkeys: one list of the account's passkeys, each with what it is for: signing in (and unlocking) without
// the password, a second step of two-step sign-in after it, or both (passkeys.ts mergePasskeys). The server keeps the
// two lists apart (server/signinpasskeys.go, server/passkeys.go); one passkey for both is in both with the same
// credential id. Adding one asks what it is for first. Every change of a second step, and adding any passkey, needs the
// password and, while two-step sign-in is on, a second step too; renaming and stopping a passkey from signing in need
// nothing more (as before). A sign-in passkey keeps its own copy of the master key, wrapped under its PRF secret on this
// phone (session.ts addSigninPasskey).
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Divider, List, Portal, RadioButton, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api } from "../api";
import { addSigninPasskey, passwordProof, refreshMe, useSession } from "../session";
import * as pk from "../passkeys";
import { Field, Problem, useAppTheme, Dialog } from "../ui";
import { Icon } from "../icons";
import { busyIcon } from "../Loader";
import { useAction } from "../useAction";
import { stepButtons, stepError, stepNeeded, withStep, type Ways } from "../twoStep";
import { SecondStepFields, stepReady, takeStep, useSecondStep } from "../SecondStep";
import { away } from "../autolock";
import { text } from "../tokens";
import { locale, t } from "../i18n";
import { Codes } from "./two-step";

type Use = "step" | "signin" | "both";
type Ask = { add: true } | { open: pk.AccountPasskey } | { rename: pk.AccountPasskey } | { remove: pk.AccountPasskey } | { alsoStep: pk.AccountPasskey } | null;
interface TwoStep { on: boolean; totp: boolean }

const day = (sec: number) => new Date(sec * 1000).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });

export default function Passkeys() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me } = useSession();
  const [steps, setSteps] = useState<pk.Passkey[]>([]);
  const [keys, setKeys] = useState<pk.AccountPasskey[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [max, setMax] = useState(0);
  const [two, setTwo] = useState<TwoStep | null>(null);
  const [ask, setAsk] = useState<Ask>(null);
  const [use, setUse] = useState<Use>("step");
  // for a passkey used for both: which use goes (or both)
  const [drop, setDrop] = useState<Use>("both");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const step = useSecondStep();
  const page = useAction();
  const dialog = useAction();
  const canPasskey = pk.passkeysSupported();

  const fetchAll = async () => {
    const [r, s, st] = await Promise.all([
      pk.signinList(),
      api<{ enabled: boolean; totp?: boolean }>("GET", "/api/me/2fa").catch(() => null),
      pk.list().catch(() => ({ passkeys: [] as pk.Passkey[] })),
    ]);
    setSteps(st.passkeys ?? []);
    setKeys(pk.mergePasskeys(r.passkeys ?? [], st.passkeys ?? []));
    setAvailable(r.available !== false);
    setMax(typeof r.max === "number" ? r.max : 0);
    const on = s ? !!s.enabled : !!me?.two_factor;
    setTwo({ on, totp: s ? (s.totp ?? s.enabled) : true });
  };
  const load = () => page.run(fetchAll);
  useEffect(() => { load(); }, []);

  const on = !!two?.on;
  const ways: Ways = { totp: !!two?.totp, passkey: canPasskey && steps.some((k) => k.here) };
  const buttons = stepButtons(ways, step.recovery);
  const full = !!keys && max > 0 && keys.length >= max;

  const target = ask && !("add" in ask) ? ("open" in ask ? ask.open : "rename" in ask ? ask.rename : "remove" in ask ? ask.remove : ask.alsoStep) : null;
  const adding = !!ask && "add" in ask;
  const removing = !!ask && "remove" in ask;
  const alsoStep = !!ask && "alsoStep" in ask;
  const renaming = !!ask && "rename" in ask;
  const opened = !!ask && "open" in ask;
  // what goes when removing: a passkey used for both can lose one use
  const goes: Use = removing && target ? (target.signin && target.step ? drop : target.signin ? "signin" : "step") : "step";
  // the changes that need the password (and the second step while two-step sign-in is on)
  const proving = adding || alsoStep || (removing && goes !== "signin");
  const second = proving && on;
  const signinUse = adding && use !== "step";
  const onlyStep = !!target?.step && steps.length === 1 && !two?.totp;

  const closeAsk = () => { if (!dialog.busy) { setAsk(null); setPassword(""); setName(""); step.reset(); dialog.setError(undefined); } };
  const done = async (c?: string[] | null) => {
    setAsk(null); setPassword(""); setName(""); step.reset();
    if (c && c.length) setCodes(c);
    await refreshMe().catch(() => null);
    await fetchAll().catch(() => {});
  };
  const proof = async (withPasskey: boolean): Promise<pk.Proof> => withStep({ current_auth: await passwordProof(password) }, second ? await takeStep(step, withPasskey) : null);
  // two-step sign-in was turned on elsewhere meanwhile: the dialog asks for the second step now
  const guarded = async <T,>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) { if (stepNeeded(e)) await fetchAll().catch(() => {}); throw stepError(e); }
  };

  const confirm = (withPasskey: boolean) => dialog.run(async () => {
    const nm = name.trim() || t("Passkey on this phone");
    // the passkey prompts (the second step's, making the new one, its answer) are no leave that locks the app
    await away(async () => {
      const p = await proof(withPasskey);
      if (adding) {
        const c = await guarded(() => (use === "step" ? pk.add(p, nm) : addSigninPasskey(p, nm, use === "both")));
        await done(c);
      } else if (alsoStep && target?.signin) {
        const c = await guarded(() => pk.signinAsSecondStep(target.signin!.id, p));
        await done(c);
      } else if (removing && target) {
        if (goes !== "signin" && target.step) await guarded(() => pk.remove(target.step!.id, p));
        if (goes !== "step" && target.signin) await pk.signinRemove(target.signin.id);
        await done();
      }
    });
  });
  const removeSignin = (k: pk.AccountPasskey) => dialog.run(async () => { await pk.signinRemove(k.signin!.id); await done(); });
  const rename = (k: pk.AccountPasskey) => dialog.run(async () => {
    const n = name.trim();
    if (n && n !== k.name) {
      if (k.signin) await pk.signinRename(k.signin.id, n);
      if (k.step) await pk.rename(k.step.id, n);
    }
    await done();
  });

  const title = adding ? t("Add a passkey") : removing ? t("Remove {name}?", { name: target!.name }) : alsoStep ? t("Also as a second step")
    : renaming ? t("Rename passkey") : target ? target.name : "";
  const line = (k: pk.AccountPasskey) => [pk.passkeyUse(k), k.last_used_at > k.created_at ? t("Last used {date}", { date: day(k.last_used_at) }) : t("Added {date}", { date: day(k.created_at) }), k.here ? "" : k.rp_id].filter(Boolean).join(" · ");

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => { if (codes) setCodes(null); else router.back(); }} />
        <Appbar.Content title={t("Passkeys")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 24 }} keyboardShouldPersistTaps="handled">
        <View style={st.block}>
          <Problem>{page.error}</Problem>
          {codes ? <Codes codes={codes} onDone={() => setCodes(null)} />
            : <Text variant="bodyMedium">{t("A passkey signs you in without your password, or confirms a sign-in after it (two-step sign-in).")}</Text>}
        </View>
        {keys && !codes ? (
          <>
            <Divider />
            {keys.length === 0 ? <Text variant="bodyMedium" style={[st.note, { color: th.colors.onSurfaceVariant, paddingTop: 12 }]}>{t("No passkeys yet.")}</Text> : null}
            {keys.map((k) => (
              <List.Item key={k.key} title={k.name} titleNumberOfLines={2} description={line(k)} descriptionNumberOfLines={3}
                left={() => <View style={st.icon}><Icon name={k.signin ? "fingerprint" : "key"} color={th.colors.primary} /></View>}
                right={() => <View style={st.icon}><Icon name="more" color={th.colors.onSurfaceVariant} /></View>}
                onPress={() => setAsk({ open: k })} style={st.item} accessibilityHint={t("Options")} />
            ))}
            {!available ? (
              <Text variant="bodySmall" style={[st.note, { color: th.colors.onSurfaceVariant }]}>{t("This server can't add passkeys.")}</Text>
            ) : !canPasskey ? (
              <Text variant="bodySmall" style={[st.note, { color: th.colors.onSurfaceVariant }]}>{t("Passkeys need Android 14 or newer.")}</Text>
            ) : full ? (
              <Text variant="bodySmall" style={[st.note, { color: th.colors.onSurfaceVariant }]}>{t("That's the most passkeys an account can have. Remove one to add another.")}</Text>
            ) : (
              <List.Item title={t("Add a passkey")} description={t("From this phone, your password manager or a security key")} descriptionNumberOfLines={3}
                left={() => <View style={st.icon}><Icon name="plus" color={th.colors.primary} /></View>} disabled={!two}
                onPress={() => { setName(t("Passkey on this phone")); setUse("step"); setAsk({ add: true }); }} style={st.item} />
            )}
          </>
        ) : null}
      </ScrollView>
      <Portal>
        <Dialog visible={ask !== null} onDismiss={closeAsk}>
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.ScrollArea style={st.scroll}>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingVertical: 8 }}>
              {opened && target ? (
                <>
                  <Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant, marginBottom: 4 }}>{pk.passkeyUse(target)}</Text>
                  <List.Item title={t("Rename")} left={() => <View style={st.icon}><Icon name="edit" color={th.colors.primary} /></View>} style={st.row}
                    onPress={() => { setName(target.name); setAsk({ rename: target }); }} />
                  {target.signin && !target.step && canPasskey ? (
                    <List.Item title={t("Also as a second step…")} left={() => <View style={st.icon}><Icon name="key" color={th.colors.primary} /></View>} style={st.row}
                      onPress={() => setAsk({ alsoStep: target })} />
                  ) : null}
                  <List.Item title={t("Remove…")} titleStyle={{ color: th.colors.error }} left={() => <View style={st.icon}><Icon name="trash" color={th.colors.error} /></View>} style={st.row}
                    onPress={() => { setDrop("both"); setAsk({ remove: target }); }} />
                </>
              ) : null}
              {adding ? (
                <>
                  <Text variant="labelLarge" style={{ marginBottom: 4 }}>{t("What is it for?")}</Text>
                  <RadioButton.Group onValueChange={(v) => setUse(v as Use)} value={use}>
                    <RadioButton.Item label={t("A second step after the password")} value="step" position="leading" labelStyle={st.radio} disabled={dialog.busy} />
                    <RadioButton.Item label={t("Signing in without the password")} value="signin" position="leading" labelStyle={st.radio} disabled={dialog.busy} />
                    <RadioButton.Item label={t("Both")} value="both" position="leading" labelStyle={st.radio} disabled={dialog.busy} />
                  </RadioButton.Group>
                  {signinUse ? (
                    <>
                      <Text variant="bodyMedium" style={{ marginVertical: 8, color: th.colors.error }}>{t("Anyone who can use this passkey can open your photos without your password, on every device it syncs to.")}</Text>
                      <Text variant="bodySmall" style={{ marginBottom: 8, color: th.colors.onSurfaceVariant }}>{t("Your phone asks for it twice: to make it, and for the key to your library.")}</Text>
                    </>
                  ) : null}
                </>
              ) : null}
              {removing && target ? (
                <>
                  {target.signin && target.step ? (
                    <RadioButton.Group onValueChange={(v) => setDrop(v as Use)} value={drop}>
                      <RadioButton.Item label={t("Stop signing in with it")} value="signin" position="leading" labelStyle={st.radio} disabled={dialog.busy} />
                      <RadioButton.Item label={t("Stop it as a second step")} value="step" position="leading" labelStyle={st.radio} disabled={dialog.busy} />
                      <RadioButton.Item label={t("Remove it completely")} value="both" position="leading" labelStyle={st.radio} disabled={dialog.busy} />
                    </RadioButton.Group>
                  ) : null}
                  {goes !== "step" ? <Text variant="bodyMedium" style={{ marginVertical: 4 }}>{t("It no longer signs in. Your password manager may keep the passkey itself: you can delete it there.")}</Text> : null}
                  {goes !== "signin" && onlyStep ? <Text variant="bodyMedium" style={{ marginVertical: 4 }}>{t("It's your only second step: two-step sign-in turns off.")}</Text> : null}
                </>
              ) : null}
              {alsoStep ? <Text variant="bodyMedium" style={{ marginBottom: 8 }}>{t("It then also confirms a sign-in after your password.")}</Text> : null}
              {adding || renaming ? (
                <Field label={t("Name")} value={name} onChangeText={setName} maxLength={64} autoFocus={renaming}
                  returnKeyType={adding ? "next" : "done"} onSubmitEditing={() => { if (renaming && target && !dialog.busy) rename(target); }} />
              ) : null}
              {proving ? (
                <Field label={t("Password")} value={password} onChangeText={setPassword} password textContentType="password" autoComplete="current-password"
                  returnKeyType="go" onSubmitEditing={() => { if (!second && password && !dialog.busy) confirm(false); }}
                  hint={dialog.busy ? t("Checking your password…") : undefined} />
              ) : null}
              {second ? <SecondStepFields step={step} ways={ways} /> : null}
              <Problem>{dialog.error}</Problem>
            </ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button onPress={closeAsk} disabled={dialog.busy}>{opened ? t("Close") : t("Cancel")}</Button>
            {proving ? (
              <>
                {second && buttons.passkey ? (
                  <Button onPress={() => confirm(true)} disabled={dialog.busy || !password}>{t("Confirm with a passkey")}</Button>
                ) : null}
                {!second || buttons.code ? (
                  <Button onPress={() => confirm(false)} icon={dialog.busy ? busyIcon : undefined} textColor={removing ? th.colors.error : undefined}
                    disabled={dialog.busy || !password || (second && !stepReady(step, ways))}>{removing ? t("Remove") : t("Continue")}</Button>
                ) : null}
              </>
            ) : removing && target ? (
              <Button onPress={() => removeSignin(target)} icon={dialog.busy ? busyIcon : undefined} textColor={th.colors.error} disabled={dialog.busy}>{t("Remove")}</Button>
            ) : renaming && target ? (
              <Button onPress={() => rename(target)} icon={dialog.busy ? busyIcon : undefined} disabled={dialog.busy || !name.trim()}>{t("Save")}</Button>
            ) : null}
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}

const st = StyleSheet.create({
  block: { paddingHorizontal: 16, paddingVertical: 16 },
  item: { minHeight: 64, paddingHorizontal: 8 },
  row: { minHeight: 48, paddingHorizontal: 0 },
  icon: { width: 40, alignItems: "center", justifyContent: "center", marginLeft: 8 },
  note: { paddingHorizontal: 24, paddingBottom: 12 },
  radio: { textAlign: "left" },
  scroll: { paddingHorizontal: 24, borderTopWidth: 0, borderBottomWidth: 0, maxHeight: 460 },
});
