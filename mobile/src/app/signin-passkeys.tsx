// Account › Sign in with passkey: the account's sign-in passkeys (server/signinpasskeys.go), a list apart from those
// of two-step sign-in. Each one signs in and unlocks alone, with its own copy of the master key wrapped under its PRF
// secret on this phone (session.ts addSigninPasskey). Adding one needs the password and, while two-step sign-in is on,
// a second step too (as every change in Two-step sign-in); renaming and removing need nothing more.
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Divider, IconButton, List, Portal, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api } from "../api";
import { addSigninPasskey, passwordProof, useSession } from "../session";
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

type Ask = "add" | { rename: pk.SigninPasskey } | { remove: pk.SigninPasskey } | null;
interface TwoStep { on: boolean; totp: boolean; passkeyHere: boolean }

const day = (sec: number) => new Date(sec * 1000).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });

export default function SigninPasskeys() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { me } = useSession();
  const [keys, setKeys] = useState<pk.SigninPasskey[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [max, setMax] = useState(0);
  const [two, setTwo] = useState<TwoStep | null>(null);
  const [ask, setAsk] = useState<Ask>(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const step = useSecondStep();
  const page = useAction();
  const dialog = useAction();
  const canPasskey = pk.passkeysSupported();

  const fetchAll = async () => {
    const r = await pk.signinList();
    setKeys(r.passkeys ?? []);
    setAvailable(r.available !== false);
    setMax(typeof r.max === "number" ? r.max : 0);
    // whether adding one needs a second step, and which ones this phone can give
    const s = await api<{ enabled: boolean; totp?: boolean }>("GET", "/api/me/2fa").catch(() => null);
    const on = s ? !!s.enabled : !!me?.two_factor;
    const here = on && canPasskey ? (await pk.list().catch(() => ({ passkeys: [] as pk.Passkey[] }))).passkeys.some((k) => k.here) : false;
    setTwo({ on, totp: s ? (s.totp ?? s.enabled) : true, passkeyHere: here });
  };
  const load = () => page.run(fetchAll);
  useEffect(() => { load(); }, []);

  const demo = !!me?.demo;
  const adding = ask === "add";
  const second = adding && !!two?.on;
  const ways: Ways = { totp: !!two?.totp, passkey: !!two?.passkeyHere };
  const buttons = stepButtons(ways, step.recovery);
  const full = !!keys && max > 0 && keys.length >= max;

  const closeAsk = () => { if (!dialog.busy) { setAsk(null); setPassword(""); setName(""); step.reset(); dialog.setError(undefined); } };
  const done = async () => { setAsk(null); setPassword(""); setName(""); step.reset(); await fetchAll().catch(() => {}); };

  const add = (withPasskey: boolean) => dialog.run(async () => {
    // the passkey prompts (the second step's, making the new one, its answer) are no leave that locks the app
    await away(async () => {
      const proof: pk.Proof = withStep({ current_auth: await passwordProof(password) }, second ? await takeStep(step, withPasskey) : null);
      try {
        await addSigninPasskey(proof, name.trim() || t("Passkey on this phone"));
      } catch (e) {
        // two-step sign-in was turned on elsewhere meanwhile: the dialog asks for the second step now
        if (stepNeeded(e)) await fetchAll().catch(() => {});
        throw stepError(e);
      }
    });
    await done();
  });
  const rename = (k: pk.SigninPasskey) => dialog.run(async () => {
    const n = name.trim();
    if (n && n !== k.name) await pk.signinRename(k.id, n);
    await done();
  });
  const remove = (k: pk.SigninPasskey) => dialog.run(async () => {
    await pk.signinRemove(k.id);
    await done();
  });

  const target = ask && typeof ask === "object" ? ("rename" in ask ? ask.rename : ask.remove) : null;
  const removing = !!ask && typeof ask === "object" && "remove" in ask;
  const title = adding ? t("Add a passkey that signs in") : removing ? t("Remove {name}?", { name: target!.name }) : target ? t("Rename passkey") : "";

  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={t("Sign in with passkey")} titleStyle={text.page} />
      </Appbar.Header>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 24 }} keyboardShouldPersistTaps="handled">
        <View style={st.block}>
          <Problem>{page.error}</Problem>
          {demo ? (
            <Text variant="bodyMedium">{t("Not available in the public demo.")}</Text>
          ) : (
            <Text variant="bodyMedium">{t("A passkey here signs in and unlocks your library on its own, without your password. It's separate from two-step sign-in, whose passkeys only confirm a sign-in with your password.")}</Text>
          )}
        </View>
        {!demo && keys ? (
          <>
            <Divider />
            <List.Subheader>{t("Passkeys")}</List.Subheader>
            {keys.length === 0 ? <Text variant="bodyMedium" style={[st.note, { color: th.colors.onSurfaceVariant }]}>{t("No passkeys yet.")}</Text> : null}
            {keys.map((k) => (
              <List.Item key={k.id} title={k.name} titleNumberOfLines={2} descriptionNumberOfLines={3}
                description={[t("Added {date}", { date: day(k.created_at) }), k.last_used_at > k.created_at ? t("Last used {date}", { date: day(k.last_used_at) }) : t("Not used yet"), k.here ? "" : k.rp_id].filter(Boolean).join(" · ")}
                left={() => <View style={st.icon}><Icon name="fingerprint" color={th.colors.primary} /></View>}
                right={() => (
                  <View style={st.actions}>
                    <IconButton icon="edit" accessibilityLabel={t("Rename")} onPress={() => { setName(k.name); setAsk({ rename: k }); }} />
                    <IconButton icon="trash" accessibilityLabel={t("Remove")} onPress={() => setAsk({ remove: k })} />
                  </View>
                )}
                onPress={() => { setName(k.name); setAsk({ rename: k }); }} style={st.item} />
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
                onPress={() => { setName(t("Passkey on this phone")); setAsk("add"); }} style={st.item} />
            )}
          </>
        ) : null}
      </ScrollView>
      <Portal>
        <Dialog visible={ask !== null} onDismiss={closeAsk}>
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.ScrollArea style={st.scroll}>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingVertical: 8 }}>
              {adding ? (
                <>
                  <Text variant="bodyMedium" style={{ marginBottom: 8 }}>{t("Your phone asks for the passkey twice: once to make it, once more for the key that opens your library. Your password keeps working.")}</Text>
                  <Text variant="bodyMedium" style={{ marginBottom: 12, color: th.colors.error }}>{t("Anyone who can use this passkey can open your photos, without your password. If it syncs (in a password manager, or your phone's or computer's account), that includes every device of that account.")}</Text>
                </>
              ) : null}
              {removing ? (
                <Text variant="bodyMedium">{t("It no longer signs in to Cipherfilm. Your password manager may keep the passkey itself: you can delete it there.")}</Text>
              ) : (
                <Field label={t("Name")} value={name} onChangeText={setName} maxLength={64} autoFocus={!adding}
                  returnKeyType={adding ? "next" : "done"} onSubmitEditing={() => { if (target && !dialog.busy) rename(target); }} />
              )}
              {adding ? (
                <Field label={t("Password")} value={password} onChangeText={setPassword} password textContentType="password" autoComplete="current-password"
                  returnKeyType="go" onSubmitEditing={() => { if (!second && password && !dialog.busy) add(false); }}
                  hint={dialog.busy ? t("Checking your password…") : undefined} />
              ) : null}
              {second ? <SecondStepFields step={step} ways={ways} /> : null}
              <Problem>{dialog.error}</Problem>
            </ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button onPress={closeAsk} disabled={dialog.busy}>{t("Cancel")}</Button>
            {adding ? (
              <>
                {second && buttons.passkey ? (
                  <Button onPress={() => add(true)} disabled={dialog.busy || !password}>{t("Confirm with a passkey")}</Button>
                ) : null}
                {!second || buttons.code ? (
                  <Button onPress={() => add(false)} icon={dialog.busy ? busyIcon : undefined} disabled={dialog.busy || !password || (second && !stepReady(step, ways))}>{t("Continue")}</Button>
                ) : null}
              </>
            ) : removing ? (
              <Button onPress={() => remove(target!)} icon={dialog.busy ? busyIcon : undefined} textColor={th.colors.error} disabled={dialog.busy}>{t("Remove")}</Button>
            ) : target ? (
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
  icon: { width: 40, alignItems: "center", justifyContent: "center", marginLeft: 8 },
  actions: { flexDirection: "row", alignItems: "center" },
  note: { paddingHorizontal: 24, paddingBottom: 12 },
  scroll: { paddingHorizontal: 24, borderTopWidth: 0, borderBottomWidth: 0, maxHeight: 460 },
});
