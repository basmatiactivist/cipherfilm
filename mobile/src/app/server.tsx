import { useState } from "react";
import { Keyboard, Linking } from "react-native";
import { router } from "expo-router";
import { Button } from "react-native-paper";
import { Column, Field, Lead, Problem, Screen, Title } from "../ui";
import { chooseServer, session } from "../session";
import { useAction } from "../useAction";
import { privacyUrl } from "../store";
import { busyIcon } from "../Loader";
import { t } from "../i18n";

export default function ServerScreen() {
  const [address, setAddress] = useState(session().server.replace(/^https:\/\//, ""));
  const { busy, error, run } = useAction();
  const go = () => run(async () => {
    Keyboard.dismiss(); await chooseServer(address); router.replace("/signin"); });
  return (
    <Screen form>
      <Column>
        <Title>{t("Connect to your Cipherfilm")}</Title>
        <Lead>{t("The address of Cipherfilm in your browser.")}</Lead>
        <Problem>{error}</Problem>
        <Field label={t("Address")} value={address} onChangeText={setAddress} placeholder="photos.example.com" autoCapitalize="none" keyboardType="url" textContentType="URL" returnKeyType="go" onSubmitEditing={go} />
        <Button mode="contained" onPress={go} icon={busy ? busyIcon : undefined} disabled={busy || !address.trim()} contentStyle={{ height: 48 }}>{t("Connect")}</Button>
        {/* the web's QR code names the server itself (pair.tsx) */}
        <Button mode="outlined" icon="phone" onPress={() => router.push("/pair")} disabled={busy} contentStyle={{ height: 48 }} style={{ marginTop: 12 }}>{t("Scan code from the web")}</Button>
        <Button mode="text" onPress={() => Linking.openURL(privacyUrl())} style={{ marginTop: 8 }}>{t("Privacy policy")}</Button>
      </Column>
    </Screen>
  );
}
