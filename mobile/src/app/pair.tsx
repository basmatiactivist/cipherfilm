import { useEffect, useRef, useState } from "react";
import { Linking, PermissionsAndroid, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Button, Portal, Text } from "react-native-paper";
import type { PairLink } from "@crypto/pair";
import { codeGroups } from "@crypto/pair";
import { Column, Dialog, Lead, Problem, Screen, Title, useAppTheme } from "../ui";
import { declineBiometric, enableBiometric, offerBiometric, pairIO, pairReplaces, signInPaired, useSession } from "../session";
import { hostOfOrigin, join, onAddress, PairFailed, readCode, takeAddress, type Joined, type Offered } from "../pair";
import { QrScanner } from "../../modules/cf-native/src/CfNativeModule";
import { away } from "../autolock";
import { Loading } from "../Loader";
import { radius, space, text } from "../tokens";
import { t } from "../i18n";

// Scan code from the web (pair.ts): the camera reads the QR code from Account › Connect a phone, the person confirms the
// server, both screens show the same code, and once it is allowed on the web the phone asks "Sign in as <e-mail> on
// <host>?" with the account the web sealed for; only then is this phone signed in and unlocked, as after a sign-in with
// the password.

type Step =
  | { at: "camera" }
  | { at: "noCamera"; why: "permission" | "camera" }
  | { at: "confirm"; link: PairLink }
  | { at: "joining"; link: PairLink }
  | { at: "waiting"; link: PairLink; joined: Joined }
  | { at: "account"; link: PairLink; email: string; replaces: boolean }
  | { at: "signing" }
  | { at: "failed"; message: string }
  | { at: "signedIn" };

export default function PairScreen() {
  const th = useAppTheme();
  const { phase } = useSession();
  const [step, setStep] = useState<Step>({ at: "camera" });
  const [notCode, setNotCode] = useState(false);
  const [offerBio, setOfferBio] = useState(false);
  const joinedRef = useRef<Joined | null>(null);
  // the answer to "Sign in as ...?" while it is asked (no answer when the screen goes: no)
  const answerRef = useRef<((yes: boolean) => void) | null>(null);
  const answer = (yes: boolean) => { const f = answerRef.current; answerRef.current = null; f?.(yes); };
  const reading = useRef(false);
  // leaving the screen while it waits or asks: the one-time key goes, nothing is claimed
  useEffect(() => () => { answer(false); joinedRef.current?.cancel(); }, []);

  // opened by the phone's camera app with the code's address, also while this screen already shows: straight to the
  // question, unless a connection is under way (then the address is dropped: its secret isn't kept)
  const busy = useRef(false);
  busy.current = step.at === "joining" || step.at === "waiting" || step.at === "signing" || step.at === "signedIn";
  useEffect(() => {
    const take = () => {
      const held = takeAddress();
      if (!held || busy.current) return;
      readCode(held).then((l) => { if (!busy.current) { setNotCode(false); setStep(l ? { at: "confirm", link: l } : { at: "failed", message: t("That isn't a code from Cipherfilm on the web.") }); } });
    };
    take();
    return onAddress(take);
  }, []);

  // the camera, asked for only here
  const [allowed, setAllowed] = useState<boolean | null>(null);
  useEffect(() => {
    if (step.at !== "camera" || allowed !== null) return;
    (async () => {
      const ok = (await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA).catch(() => false))
        || (await away(() => PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA)).catch(() => null)) === PermissionsAndroid.RESULTS.GRANTED;
      setAllowed(ok);
      if (!ok) setStep({ at: "noCamera", why: "permission" });
    })();
  }, [step.at, allowed]);

  const scanned = async (textRead: string) => {
    if (reading.current || step.at !== "camera") return;
    reading.current = true;
    try {
      const link = await readCode(textRead);
      if (link) { setNotCode(false); setStep({ at: "confirm", link }); } else setNotCode(true);
    } finally {
      reading.current = false;
    }
  };

  const connect = async (link: PairLink) => {
    setStep({ at: "joining", link });
    try {
      const joined = await join(link, pairIO(link.origin));
      joinedRef.current = joined;
      setStep({ at: "waiting", link, joined });
      // the account the web sealed for, before anything is claimed: a code from someone else's screen names theirs
      const ask = async (who: Offered) => {
        const replaces = await pairReplaces(link.origin, who.userId).catch(() => false);
        return new Promise<boolean>((resolve) => {
          answerRef.current = resolve;
          setStep({ at: "account", link, email: who.email, replaces });
        });
      };
      const { me, masterKey } = await joined.finish(ask);
      setStep({ at: "signing" });
      await signInPaired(link.origin, me, masterKey);
      joinedRef.current = null;
      setStep({ at: "signedIn" });
      if (await offerBiometric()) setOfferBio(true);
      else done();
    } catch (e) {
      joinedRef.current = null;
      setStep({ at: "failed", message: e instanceof PairFailed || e instanceof Error ? e.message : t("Something went wrong.") });
    }
  };

  const again = () => { answer(false); joinedRef.current?.cancel(); joinedRef.current = null; setNotCode(false); setStep({ at: "camera" }); };
  const leave = () => { answer(false); joinedRef.current?.cancel(); joinedRef.current = null; router.canGoBack() ? router.back() : router.replace("/"); };
  // this screen was opened on top of the sign-in or address screen: the whole stack goes, or Back would show that
  // screen again while the library is open
  const fresh = (to: "/library" | "/") => { if (router.canDismiss()) router.dismissAll(); router.replace(to); };
  const done = () => fresh("/library");

  // already signed in (the camera app opened the address): nothing to connect
  if ((phase === "locked" || phase === "unlocked") && step.at !== "signedIn" && step.at !== "signing") {
    return (
      <Screen form>
        <Column>
          <Title>{t("Already signed in")}</Title>
          <Lead>{t("This phone is signed in already. To connect it to another account, sign out first.")}</Lead>
          <Button mode="contained" onPress={() => fresh("/")} contentStyle={{ height: 48 }}>{t("Back")}</Button>
        </Column>
      </Screen>
    );
  }

  if (step.at === "camera") {
    return (
      <Screen>
        <View style={st.head}>
          <Title>{t("Scan code from the web")}</Title>
          <Lead>{t("In Cipherfilm in the browser, open Account › Connect a phone. Then point this phone at the code.")}</Lead>
        </View>
        <View style={[st.frame, { borderColor: th.colors.outlineVariant, backgroundColor: th.colors.surfaceVariant }]}>
          {allowed ? (
            <QrScanner style={StyleSheet.absoluteFill} active onCode={(e) => scanned(e.nativeEvent.text)}
              onError={(e) => setStep({ at: "noCamera", why: e.nativeEvent.why })} />
          ) : null}
        </View>
        <View style={st.foot}>
          {notCode ? <Problem>{t("That isn't a code from Cipherfilm on the web.")}</Problem> : null}
          <Button mode="text" onPress={leave}>{t("Cancel")}</Button>
        </View>
      </Screen>
    );
  }

  return (
    <Screen form>
      <Column>
        {step.at === "noCamera" && (
          <>
            <Title>{t("Scan code from the web")}</Title>
            <Problem>{step.why === "permission" ? t("Cipherfilm needs the camera to read the code. Allow it in the app's settings, or sign in with your password.") : t("The camera couldn't start. Close other apps that use it and try again.")}</Problem>
            {step.why === "permission" ? <Button mode="contained" onPress={() => { setAllowed(null); Linking.openSettings().catch(() => {}); setStep({ at: "camera" }); }} contentStyle={{ height: 48 }}>{t("Open settings")}</Button>
              : <Button mode="contained" onPress={again} contentStyle={{ height: 48 }}>{t("Try again")}</Button>}
            <Button mode="text" onPress={leave} style={{ marginTop: 8 }}>{t("Cancel")}</Button>
          </>
        )}
        {step.at === "confirm" && (
          <>
            <Title>{t("Connect to {host}?", { host: hostOfOrigin(step.link.origin) })}</Title>
            <Lead>{t("This phone signs in to the account that shows the code, with full access to its photos. Only connect to your own Cipherfilm.")}</Lead>
            <Button mode="contained" onPress={() => connect(step.link)} contentStyle={{ height: 48 }}>{t("Connect")}</Button>
            <Button mode="text" onPress={again} style={{ marginTop: 8 }}>{t("Cancel")}</Button>
          </>
        )}
        {step.at === "joining" && <Loading label={t("Connecting…")} />}
        {step.at === "waiting" && (
          <>
            <Title>{t("Allow it on the web")}</Title>
            <Lead>{t("Your browser shows this phone and a code. Allow it there if the code is the same:")}</Lead>
            <Text style={[st.code, { color: th.colors.onSurface, backgroundColor: th.colors.surfaceVariant }]}
              accessibilityLabel={t("Code {digits}", { digits: step.joined.code.split("").join(" ") })}>{codeGroups(step.joined.code)}</Text>
            <Loading inline label={t("Waiting for the web…")} />
            <Button mode="text" onPress={again} style={{ marginTop: 16 }}>{t("Cancel")}</Button>
          </>
        )}
        {step.at === "account" && (
          <>
            <Title>{t("Sign in as {email} on {host}?", { email: step.email, host: hostOfOrigin(step.link.origin) })}</Title>
            <Lead>{t("This is the account that showed the code. If it isn't yours, cancel: this phone would back up to it.")}</Lead>
            {step.replaces ? <Lead>{t("This phone was used with another account or server. What it kept for that one is deleted from this phone.")}</Lead> : null}
            <Button mode="contained" onPress={() => { setStep({ at: "signing" }); answer(true); }} contentStyle={{ height: 48 }}>{t("Sign in")}</Button>
            <Button mode="text" onPress={() => answer(false)} style={{ marginTop: 8 }}>{t("Cancel")}</Button>
          </>
        )}
        {(step.at === "signing" || step.at === "signedIn") && <Loading label={t("Unlocking…")} />}
        {step.at === "failed" && (
          <>
            <Title>{t("Not connected")}</Title>
            <Problem>{step.message}</Problem>
            <Button mode="contained" onPress={again} contentStyle={{ height: 48 }}>{t("Scan again")}</Button>
            <Button mode="text" onPress={leave} style={{ marginTop: 8 }}>{t("Sign in with your password")}</Button>
          </>
        )}
      </Column>
      <Portal>
        <Dialog visible={offerBio} onDismiss={done}>
          <Dialog.Title>{t("Unlock with your fingerprint?")}</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">{t("Your key stays in this phone's secure hardware. You can turn this off in Account.")}</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={async () => { await declineBiometric().catch(() => {}); done(); }}>{t("Not now")}</Button>
            <Button onPress={async () => { try { await away(enableBiometric); } catch { /* it can be turned on in Account */ } done(); }}>{t("Turn on")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </Screen>
  );
}

const st = StyleSheet.create({
  head: { paddingHorizontal: space.s6, paddingTop: space.s6 },
  frame: { flex: 1, marginHorizontal: space.s6, marginVertical: space.s4, borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  foot: { paddingHorizontal: space.s6, paddingBottom: space.s4 },
  code: { ...text.auth, fontFamily: undefined, fontWeight: "600", letterSpacing: 4, fontVariant: ["tabular-nums"], textAlign: "center", paddingVertical: space.s4, borderRadius: radius.card, marginVertical: space.s4 },
});
