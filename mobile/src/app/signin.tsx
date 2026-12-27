import { useEffect, useRef, useState } from "react";
import { Keyboard, Linking, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Button, Portal, Text } from "react-native-paper";
import { Column, Field, type FieldHandle, Lead, Problem, Screen, Title, useAppTheme, Dialog } from "../ui";
import { CodeExpired, type CodeStep, declineBiometric, enableBiometric, login, loginWithPasskey, offerBiometric, useSession } from "../session";
import { cleanCode, codeReady, firstWay } from "../twoStep";
import { passkeysSupported } from "../passkeys";
import { useAction } from "../useAction";
import { away, expectAway } from "../autolock";
import { nameOf, SsoEnded, ssoInfo, ssoRequired, startSso, type SsoClaim, type SsoInfo } from "../sso";
import { busyIcon } from "../Loader";
import { t } from "../i18n";

export default function SignIn() {
  const th = useAppTheme();
  const { server, notice } = useSession();
  const passwordField = useRef<FieldHandle>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [offerBio, setOfferBio] = useState(false);
  const { busy, error, run, setError } = useAction();
  // two-step sign-in: the password was right, a code comes next
  const [step, setStep] = useState<CodeStep | null>(null);
  const [code, setCode] = useState("");
  // how the second step is given: a passkey, the app's code, or a recovery code
  const [how, setHow] = useState<"passkey" | "code" | "recovery">("code");
  const recovery = how === "recovery";
  const canPasskey = passkeysSupported();
  const [byPasskey, setByPasskey] = useState(false); // the busy mark goes on the button that was tapped
  // leaving the screen mid-way: the key derived from the password goes
  const stepRef = useRef<CodeStep | null>(null);
  stepRef.current = step;
  useEffect(() => () => stepRef.current?.cancel(), []);
  // single sign-on (sso.ts): whether the server offers it, the round trip's claim (its token in memory only) and the
  // name of the identity provider an account must sign in with (a password sign-in answered "sso_required")
  const [sso, setSso] = useState<SsoInfo | null>(null);
  const [claim, setClaim] = useState<SsoClaim | null>(null);
  const [required, setRequired] = useState<string | null>(null);
  const [bySso, setBySso] = useState(false);
  useEffect(() => {
    let live = true;
    if (server) ssoInfo(server).then((i) => { if (live) setSso(i); });
    return () => { live = false; };
  }, [server]);
  const ssoName = nameOf(claim?.display_name ?? (required || sso?.display_name));
  const done = () => router.replace("/library");
  const signedIn = async () => {
    setPassword("");
    if (await offerBiometric()) setOfferBio(true);
    else done();
  };
  /** A password or passkey sign-in refused because the account signs in through the identity provider: say so, and
   *  offer its button. */
  const orSso = (e: unknown): never => {
    const req = ssoRequired(e);
    if (req) { setPassword(""); setRequired(req.name); throw new Error(t("This account signs in with {name}. Your password then unlocks it.", { name: req.name })); }
    throw e;
  };
  const go = () => run(async () => {
    Keyboard.dismiss();
    let next: CodeStep | null;
    try {
      next = claim ? await login(claim.email, password, claim.token) : await login(email, password);
    } catch (e) {
      if (claim && e instanceof SsoEnded) { setClaim(null); setPassword(""); }
      if (!claim) orSso(e);
      throw e;
    }
    if (next) { setPassword(""); setCode(""); setHow(firstWay(next, canPasskey)); setStep(next); return; }
    setClaim(null);
    await signedIn();
  });
  const goSso = () => run(async () => {
    Keyboard.dismiss();
    setBySso(true);
    try {
      const c = await startSso(server);
      setRequired(null); setPassword(""); setClaim(c);
    } finally {
      setBySso(false);
    }
  });
  const ssoOver = () => { setClaim(null); setPassword(""); setError(undefined); };
  const startOver = () => { step?.cancel(); setStep(null); setCode(""); setHow("code"); setError(undefined); setClaim(null); };
  const attempt = (f: (s: CodeStep) => Promise<void>) => run(async () => {
    if (!step) return;
    Keyboard.dismiss();
    try {
      await f(step);
    } catch (e) {
      setCode("");
      // the sign-in waiting for its second step ended: a single sign-on's token went with it
      if (e instanceof CodeExpired) { setStep(null); setHow("code"); setClaim(null); }
      throw e;
    }
    setStep(null);
    setClaim(null);
    await signedIn();
  });
  const send = () => attempt((s) => s.finish(code));
  const usePasskey = () => attempt((s) => s.usePasskey());
  if (step) {
    const ways = ([["passkey", t("Use a passkey")], ["code", t("Use the authenticator app")], ["recovery", t("Use a recovery code")]] as const)
      .filter(([w]) => w !== how && (w !== "passkey" || (step.passkey && canPasskey)) && (w !== "code" || step.totp));
    return (
      <Screen form>
        <Column>
          <Title>{t("Two-step sign-in")}</Title>
          <Lead>{how === "passkey" ? t("Confirm with your passkey from your password manager or a security key. For a server on a private network, your browser opens for it.")
            : recovery ? t("Enter one of your recovery codes. Each one works once.") : t("Enter the 6-digit code from your authenticator app.")}</Lead>
          <Problem>{error}</Problem>
          {how === "passkey" ? (
            <Button mode="contained" onPress={usePasskey} icon={busy ? busyIcon : undefined} disabled={busy} contentStyle={{ height: 48 }}>{t("Use your passkey")}</Button>
          ) : (
            <>
              {recovery ? (
                <Field key="recovery" label={t("Recovery code")} value={code} onChangeText={(v) => setCode(cleanCode(v, true))} autoCapitalize="none" autoFocus
                  returnKeyType="go" onSubmitEditing={() => { if (codeReady(code, true)) send(); }} hint={busy ? t("Checking…") : undefined} />
              ) : (
                // one-time-code: React Native gives Android's autofill the SMS one-time-code hint, the nearest it has;
                // importantForAutofill so a password manager's autofill service (Bitwarden…) is asked for this field
                <Field key="totp" label={t("Code")} value={code} onChangeText={(v) => setCode(cleanCode(v, false))} keyboardType="number-pad" textContentType="oneTimeCode"
                  autoComplete="one-time-code" importantForAutofill="yes" maxLength={6} autoFocus returnKeyType="go" onSubmitEditing={() => { if (codeReady(code, false)) send(); }}
                  hint={busy ? t("Checking…") : undefined} />
              )}
              <Button mode="contained" onPress={send} icon={busy ? busyIcon : undefined} disabled={busy || !codeReady(code, recovery)} contentStyle={{ height: 48 }}>{t("Sign in")}</Button>
            </>
          )}
          {ways.map(([w, label]) => (
            <Button key={w} mode="text" onPress={() => { setHow(w); setCode(""); setError(undefined); }} disabled={busy} style={{ marginTop: 8 }}>{label}</Button>
          ))}
          <Button mode="text" onPress={startOver} disabled={busy}>{t("Start over")}</Button>
        </Column>
      </Screen>
    );
  }
  if (claim?.kind === "signup") {
    // the app makes no new accounts (no recovery key to show and confirm here): once in the browser, then here
    return (
      <Screen form>
        <Column>
          <Title>{t("Create your account")}</Title>
          <Lead>{t("There's no account for {email} here yet. Create it once in Cipherfilm in the browser at {server}, with {name}. Then sign in here with {name}.", { email: claim.email, server: server.replace(/^https:\/\//, ""), name: ssoName })}</Lead>
          <Button mode="contained" contentStyle={{ height: 48 }} onPress={() => { expectAway(); Linking.openURL(server).catch(() => {}); }}>{t("Open in the browser")}</Button>
          <Button mode="text" onPress={ssoOver} style={{ marginTop: 8 }}>{t("Back")}</Button>
        </Column>
      </Screen>
    );
  }
  if (claim) {
    const linking = claim.kind === "link";
    return (
      <Screen form>
        <Column>
          <Title>{linking ? t("Link your account") : t("Unlock your library")}</Title>
          <Lead>{linking
            ? t("An account for {email} already exists here. Enter its password to link it with {name}. You'll then sign in with {name} and unlock with this password.", { email: claim.email, name: ssoName })
            : t("Signed in as {email} with {name}. Enter your password to unlock your library.", { email: claim.email, name: ssoName })}</Lead>
          <Problem>{error}</Problem>
          <Field label={t("E-mail")} value={claim.email} editable={false} />
          <Field label={t("Password")} value={password} onChangeText={setPassword} password textContentType="password" autoComplete="current-password" autoFocus returnKeyType="go"
            onSubmitEditing={() => { if (password) go(); }} hint={busy ? t("Unlocking…") : undefined} />
          <Button mode="contained" onPress={go} icon={busy ? busyIcon : undefined} disabled={busy || !password} contentStyle={{ height: 48 }}>
            {linking ? t("Link and sign in") : t("Unlock")}
          </Button>
          <Button mode="text" onPress={ssoOver} disabled={busy} style={{ marginTop: 8 }}>{t("Start over")}</Button>
        </Column>
      </Screen>
    );
  }
  const showSso = !!sso?.enabled || !!required;
  return (
    <Screen form>
      <Column>
        <Title>{t("Sign in")}</Title>
        <Lead>{server.replace(/^https:\/\//, "")}</Lead>
        <Problem>{error ?? notice}</Problem>
        <Field label={t("E-mail")} value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" textContentType="emailAddress" autoComplete="email" returnKeyType="next"
          onSubmitEditing={() => passwordField.current?.focus()} submitBehavior="submit" />
        <Field inputRef={passwordField} label={t("Password")} value={password} onChangeText={setPassword} password textContentType="password" autoComplete="current-password" returnKeyType="go" onSubmitEditing={go}
          hint={busy && !byPasskey && !bySso ? t("Unlocking…") : undefined} />
        <Button mode="contained" onPress={go} icon={busy && !byPasskey && !bySso ? busyIcon : undefined} disabled={busy || !email || !password} contentStyle={{ height: 48 }}>{t("Sign in")}</Button>
        {canPasskey ? (
          // a sign-in passkey signs in and unlocks alone (docs/CRYPTO.md §5, Account › Sign in with passkey)
          <>
            <View style={st.or} accessible={false} importantForAccessibility="no-hide-descendants">
              <View style={[st.line, { backgroundColor: th.colors.outlineVariant }]} />
              <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, marginHorizontal: 12 }}>{t("or")}</Text>
              <View style={[st.line, { backgroundColor: th.colors.outlineVariant }]} />
            </View>
            <Button mode="outlined" icon={busy && byPasskey ? busyIcon : "fingerprint"} contentStyle={{ height: 48 }} disabled={busy}
              onPress={() => { setByPasskey(true); run(async () => { Keyboard.dismiss(); try { await loginWithPasskey().catch(orSso); } finally { setByPasskey(false); } await signedIn(); }); }}>
              {t("Sign in with passkey")}
            </Button>
          </>
        ) : null}
        {showSso ? (
          // the identity provider in the browser proves who it is; the password then unlocks (sso.ts)
          <Button mode={required ? "contained" : "outlined"} icon={busy && bySso ? busyIcon : "key"} contentStyle={{ height: 48 }} disabled={busy} onPress={goSso} style={{ marginTop: 12 }}>
            {t("Sign in with {name}", { name: ssoName })}
          </Button>
        ) : null}
        {/* signed in and unlocked on the web: the QR code there signs this phone in without the password (pair.tsx) */}
        <Button mode="outlined" icon="phone" contentStyle={{ height: 48 }} disabled={busy} onPress={() => router.push("/pair")} style={{ marginTop: canPasskey ? 12 : 20 }}>
          {t("Scan code from the web")}
        </Button>
        <Button mode="text" onPress={() => router.push("/server")} style={{ marginTop: 8 }}>{t("Use a different address")}</Button>
        <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 24 }}>
          {t("New here, or forgot your password? Use Cipherfilm in the browser.")}
        </Text>
      </Column>
      <Portal>
        <Dialog visible={offerBio} onDismiss={done}>
          <Dialog.Title>{t("Unlock with your fingerprint?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("Your key stays in this phone's secure hardware. You can turn this off in Account.")}</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={async () => { await declineBiometric().catch(() => {}); done(); }}>{t("Not now")}</Button>
            <Button onPress={async () => { try { await away(enableBiometric); } catch (e) { setError((e as Error).message); } done(); }}>{t("Turn on")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </Screen>
  );
}

const st = StyleSheet.create({
  or: { flexDirection: "row", alignItems: "center", marginTop: 20, marginBottom: 12 },
  line: { flex: 1, height: StyleSheet.hairlineWidth },
});
