// Verify encryption with one person (docs/SHARING.md section 2.6), as on the web (web/src/share/verify.tsx): the status
// this phone can tell by itself at the top, the QR code of the pair with "Scan their code" (the camera, read on the
// phone: CfQrScanner), and the 60-digit safety number with "They match". A matching scan or "They match" marks the
// person verified in the contacts document (synced to the account's other devices); a scan that doesn't match warns
// and changes nothing. The number and the code come from @crypto/verify, the same as the web's.
import { useEffect, useMemo, useRef, useState } from "react";
import { PermissionsAndroid, ScrollView, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { Appbar, Button, Divider, List, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, G, Path, Rect } from "react-native-svg";
import { getSodium, type Sodium } from "@crypto/sodium";
import { pinState } from "@crypto/contacts";
import { encodeQR, qrPath } from "@crypto/qr";
import { QrScanner } from "../../modules/cf-native/src/CfNativeModule";
import { safetyNumberWith, scanWith, useContacts, verifiedPerson, verifyCodeWith, verifyStatusOf, type Person, type ScanResult, type VerifyStatus } from "../contacts";
import { verifyTarget } from "../verifyTarget";
import { away } from "../autolock";
import { Problem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { busyIcon, Loading } from "../Loader";
import { radius, space, text } from "../tokens";
import { locale, t } from "../i18n";
import { plainText, shownEmail } from "../emailWrap";

const day = (unix: number) => new Date(unix * 1000).toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });

export default function Verify() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const target = useMemo(() => verifyTarget(), []);
  const { doc } = useContacts();
  const [s, setS] = useState<Sodium | null>(null);
  const [number, setNumber] = useState<string[] | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [how, setHow] = useState(false);
  const id = target?.person.identity ?? null;
  useEffect(() => {
    getSodium().then(setS);
    if (id) {
      safetyNumberWith(id).then(setNumber, () => setNumber([]));
      verifyCodeWith(id).then(setCode, () => setCode(null));
    }
  }, []);
  // the person as the document has them now (after a verification, or a change on another device)
  const person: Person | null = useMemo(() => {
    if (!target) return null;
    if (!id || !s || !doc) return target.person;
    const pin = pinState(s, doc, id);
    return { identity: id, pin, compared: pin === "same" && !!doc.c[id.userId]?.ok };
  }, [target, s, doc]);
  const status = verifyStatusOf(doc, person);
  const qr = useMemo(() => { try { return code ? encodeQR(code) : null; } catch { return null; } }, [code]);

  if (!target || !person) {
    return <Shell><Text variant="bodyMedium" style={{ padding: 16 }}>{t("Open Verify encryption from a person in an album's People, or from Account › Sharing.")}</Text></Shell>;
  }
  const email = shownEmail(target.email); // kept in one piece on screen; labels below read the plain address
  const verified = status.kind === "verified";

  const confirm = async () => {
    setBusy(true); setError(undefined);
    try { await verifiedPerson(person); target.onVerified?.(); }
    catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const scanned = async (textRead: string) => {
    setScanning(false);
    const r = await scanWith(textRead, id!).catch(() => "invalid" as const);
    setScan(r);
    if (r === "match") await confirm();
  };

  if (scanning) return <Camera email={email} onText={scanned} onCancel={() => setScanning(false)} />;

  const st = statusText(status, email, !id ? "bad" : person.pin === "new" ? "new" : undefined);
  return (
    <Shell>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 32 }}>
        <View style={s_.status} accessibilityLiveRegion="polite">
          <Art kind={status.kind} />
          <Text style={[text.title, { color: status.kind === "changed" ? th.colors.error : th.colors.onSurface, textAlign: "center", marginTop: space.s4 }]} accessibilityRole="header">{st.title}</Text>
          <Text variant="bodyMedium" accessibilityLabel={plainText(st.body)} style={{ color: th.colors.onSurfaceVariant, textAlign: "center", marginTop: space.s2 }}>{st.body}</Text>
        </View>

        {id ? (
          <>
            <Divider />
            <List.Subheader>{t("Scan QR code")}</List.Subheader>
            <View style={s_.block}>
              {qr ? (
                <View style={s_.qr} accessible accessibilityLabel={t("Your QR code with {email}", { email: target.email })}>
                  <Svg width={220} height={220} viewBox={`0 0 ${qr.size + 8} ${qr.size + 8}`}>
                    {/* always dark on white: scanners expect it, also in dark mode */}
                    <Rect x={0} y={0} width={qr.size + 8} height={qr.size + 8} fill="#ffffff" />
                    <Path d={qrPath(qr)} fill="#000000" />
                  </Svg>
                </View>
              ) : <Loading inline label={t("Making the code…")} />}
              <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, textAlign: "center", marginTop: space.s2 }}>{t("Your QR code")}</Text>
              <Plain variant="bodyMedium" style={{ marginTop: space.s4 }}>{t("Scan the code on {email}'s screen, or let them scan yours.", { email })}</Plain>
              <ScanNote result={scan} email={email} />
              <Button mode="outlined" icon={() => <Icon name="qr" color={th.colors.primary} size={18} />} onPress={() => { setScan(null); setScanning(true); }}
                style={{ alignSelf: "flex-start", marginTop: space.s3 }} contentStyle={{ height: 48 }}>{t("Scan their code")}</Button>
            </View>

            <Divider style={{ marginTop: space.s4 }} />
            <List.Subheader>{t("Compare the number")}</List.Subheader>
            <View style={s_.block}>
              <Plain variant="bodyMedium">{t("Check that {email} sees the same 60 digits.", { email })}</Plain>
              {number === null ? <Loading inline label={t("Working out the number…")} /> : (
                <View style={[s_.number, { backgroundColor: th.colors.surfaceVariant }]} accessible accessibilityLabel={t("Safety number: {digits}", { digits: number.join(" ") })}>
                  {number.map((g, i) => <Text key={i} selectable style={[s_.group, { color: th.colors.onSurface }]}>{g}</Text>)}
                </View>
              )}
              <Problem>{error}</Problem>
              {verified
                ? <View style={s_.done}><Icon name="check" color={th.cf.ok} size={20} /><Text style={[text.label, { color: th.cf.ok }]}>{t("Verified")}</Text></View>
                : <Button mode="contained" onPress={confirm} disabled={busy || !number?.length} icon={busy ? busyIcon : "check"} style={{ alignSelf: "flex-start" }} contentStyle={{ height: 48 }}>{t("They match")}</Button>}
              {!verified ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: space.s3 }}>{t("If the numbers don't match, don't share anything with this account, and tell the person another way.")}</Text> : null}
            </View>
          </>
        ) : null}

        <Divider style={{ marginTop: space.s4 }} />
        {/* Paper draws its own chevron with an icon font the app doesn't ship (it showed as an empty box): the app's own */}
        <List.Accordion title={t("How it works")} expanded={how} onPress={() => setHow(!how)} titleStyle={{ color: th.colors.onPrimaryContainer, fontWeight: "600" }} style={{ backgroundColor: th.colors.background }}
          right={({ isExpanded }) => <Icon name={isExpanded ? "up" : "down"} size={24} color={th.colors.onSurfaceVariant} />}>
          <View style={[s_.block, { gap: space.s3 }]}>
            {HOW().map(([h, d]) => (
              <View key={h}>
                <Text style={text.label}>{h}</Text>
                <Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant, marginTop: 2 }}>{d}</Text>
              </View>
            ))}
          </View>
        </List.Accordion>
      </ScrollView>
    </Shell>
  );
}

const HOW = (): [string, string][] => [
  [t("The status at the top"), t("Your phone keeps the key it first saw for each person and checks that the key is signed by their account. If the key ever changes, it says so, and sharing with them stops until you verify again. That can't tell whether the first key was really theirs.")],
  [t("The QR code"), t("Made from both of your keys. When one of you scans the other's code and it matches, each of you has the other's real key, and no one is in between.")],
  [t("The 60-digit number"), t("The same check without a camera: read it out in person or on a call. If all 60 digits are the same on both screens, tap They match.")],
];

/** What the status says, plainly, and no more than the phone checks (the web's statusText). */
function statusText(st: VerifyStatus, email: string, why?: "bad" | "new"): { title: string; body: string } {
  switch (st.kind) {
    case "verified":
      return {
        title: t("Verified in person"),
        body: st.at
          ? t("On {date} you confirmed that your codes match with {email}. Your phone will tell you here if their key ever changes.", { date: day(st.at), email })
          : t("You confirmed that your codes match with {email}. Your phone will tell you here if their key ever changes.", { email }),
      };
    case "unchanged":
      return {
        title: t("Key unchanged since {date}", { date: day(st.since) }),
        body: t("Your phone has seen the same key for {email} since then, signed by their account. That shows nothing changed since, not that the key was theirs to begin with. Verify in person to be sure.", { email }),
      };
    case "changed":
      return {
        title: st.at ? t("Key changed on {date}, verify again", { date: day(st.at) }) : t("Key changed, verify again"),
        body: t("{email}'s key isn't the one your phone saw before. That happens when they made their account again, or when someone pretends to be them. Nothing is shared with them until you verify the new key.", { email }),
      };
    default:
      return {
        title: t("Key can't be checked"),
        body: why === "bad" ? t("The server sent keys for {email} that their account didn't sign. Don't share with this account, and tell them another way.", { email })
          : why === "new" ? t("Your phone hasn't kept a key for {email} yet. Verify it below, or it is kept the first time you share.", { email })
          : t("Your list of trusted keys can't be used right now. See Account › Sharing."),
      };
  }
}

function ScanNote({ result, email }: { result: ScanResult | null; email: string }) {
  const th = useAppTheme();
  if (!result) return null;
  if (result === "match") return <Plain style={[text.label, { color: th.cf.ok, marginTop: space.s3 }]} accessibilityLiveRegion="polite">{t("The codes match. {email} is verified.", { email })}</Plain>;
  return (
    <Problem>{result === "mismatch"
      ? t("This code doesn't match. The keys you and {email} see aren't the same: someone may be in between, or one of you has a new key. Nothing was changed. Don't share with this account until you know why.", { email })
      : result === "other" ? t("That's a verification code for other people. Scan the code on {email}'s screen.", { email })
      : t("That isn't a verification code. Scan the code under Verify encryption on {email}'s screen.", { email })}</Problem>
  );
}

/** The calm picture at the top: two people's sheets and the seal between them (the web's VerifyArt). */
function Art({ kind }: { kind: VerifyStatus["kind"] }) {
  const th = useAppTheme();
  const p = th.cf;
  const [ink, ground] = kind === "changed" ? [p.danger, p.dangerTint] : kind === "unknown" ? [p.faint, p.paperDeep] : [p.teal, p.tealTint];
  const dash = kind === "unknown" ? "3 4" : undefined;
  const person = (x: number) => (
    <G>
      <Rect x={x} y={24} width={28} height={40} rx={4} fill={p.card} strokeDasharray={dash} />
      <Circle cx={x + 14} cy={38} r={5} strokeDasharray={dash} />
      <Path d={`M${x + 6} 55c0-4.4 3.6-8 8-8s8 3.6 8 8`} strokeDasharray={dash} />
    </G>
  );
  return (
    <View style={{ padding: space.s2, borderRadius: radius.card, backgroundColor: ground }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={126} height={90} viewBox="6 16 84 60" fill="none" stroke={ink} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
        {person(12)}
        <G rotation={kind === "changed" ? 9 : 0} origin="70, 44">{person(56)}</G>
        <Path d={kind === "changed" ? "M40 70h5M51 70h5" : "M26 70h44"} />
        <Circle cx={48} cy={44} r={11} fill={p.card} />
        {kind === "verified" ? <Path d="M43 44.5l3.5 3.5 7-7.5" /> : null}
        {kind === "unchanged" ? <><Circle cx={45.5} cy={46.5} r={3} /><Path d="M47.7 44.3l5-5M51 41l1.8 1.8" /></> : null}
        {kind === "changed" ? <><Path d="M48 38.5v6.5" /><Path d="M48 49.5v.1" /></> : null}
        {kind === "unknown" ? <><Path d="M44.8 41.2a3.4 3.4 0 1 1 4.6 3.1c-.9.4-1.4 1.1-1.4 2v.6" /><Path d="M48 50.5v.1" /></> : null}
      </Svg>
    </View>
  );
}

/** The camera with the QR reader (CfQrScanner: CameraX and ZXing, on the phone, offline). Asks for the camera only here. */
function Camera({ email, onText, onCancel }: { email: string; onText: (text: string) => void; onCancel: () => void }) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [why, setWhy] = useState<"permission" | "camera" | null>(null);
  const done = useRef(false);
  useEffect(() => {
    (async () => {
      const ok = (await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA).catch(() => false))
        || (await away(() => PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA)).catch(() => null)) === PermissionsAndroid.RESULTS.GRANTED;
      setAllowed(ok);
      if (!ok) setWhy("permission");
    })();
  }, []);
  return (
    <Shell onBack={onCancel}>
      <View style={{ flex: 1, padding: space.s4, paddingBottom: inset.bottom + space.s4, gap: space.s4 }}>
        <Plain variant="bodyMedium">{t("Point your camera at the QR code on {email}'s screen.", { email })}</Plain>
        <View style={[s_.frame, { borderColor: th.colors.outlineVariant, backgroundColor: th.colors.surfaceVariant }]}>
          {allowed && !why ? (
            <QrScanner style={StyleSheet.absoluteFill} active
              onCode={(e) => { if (!done.current) { done.current = true; onText(e.nativeEvent.text); } }}
              onError={(e) => setWhy(e.nativeEvent.why)} />
          ) : null}
        </View>
        {why ? <Problem>{why === "permission"
          ? t("Cipherfilm needs the camera to read the code. Allow it in the app's settings, or compare the number instead.")
          : t("The camera couldn't start. Close other apps that use it and try again.")}</Problem> : null}
        <Button mode="text" onPress={onCancel} style={{ alignSelf: "center" }}>{t("Cancel")}</Button>
      </View>
    </Shell>
  );
}

/** Text with an e-mail from shownEmail in it: drawn as it is, read out as plain text. */
function Plain(p: React.ComponentProps<typeof Text> & { children: string }) {
  return <Text {...p} accessibilityLabel={plainText(p.children)} />;
}

function Shell({ children, onBack }: { children: React.ReactNode; onBack?: () => void }) {
  const th = useAppTheme();
  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={onBack ?? (() => router.back())} />
        <Appbar.Content title={t("Verify encryption")} titleStyle={text.page} />
      </Appbar.Header>
      {children}
    </View>
  );
}

const s_ = StyleSheet.create({
  status: { alignItems: "center", paddingHorizontal: space.s6, paddingTop: space.s4, paddingBottom: space.s6 },
  block: { paddingHorizontal: space.s4 },
  qr: { alignSelf: "center", marginTop: space.s2, borderRadius: radius.card, overflow: "hidden" },
  number: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", rowGap: space.s2, columnGap: space.s4, marginVertical: space.s4, paddingVertical: space.s4, paddingHorizontal: space.s2, borderRadius: radius.card },
  // four groups a row: 12 groups, three rows, like the web
  group: { ...text.dialog, fontFamily: undefined, width: "20%", textAlign: "center", fontWeight: "500", fontVariant: ["tabular-nums"], letterSpacing: 0.5 },
  done: { flexDirection: "row", alignItems: "center", gap: space.s2, minHeight: 48 },
  frame: { width: "100%", aspectRatio: 1, borderRadius: radius.card, borderWidth: 1, overflow: "hidden" },
});
