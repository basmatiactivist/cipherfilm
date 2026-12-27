// Where a person shows up in sharing (an invitation, an album's People, Account › Sharing): one line of how their key
// stands and "Verify encryption", which opens the verify screen (app/verify.tsx; docs/SHARING.md section 2.6).
// beforeOpen closes a dialog first: Paper's dialogs are drawn above every screen.
import { View } from "react-native";
import { Button, Text } from "react-native-paper";
import { useContacts, verifyStatusOf, type Person } from "./contacts";
import { openVerify } from "./verifyTarget";
import { Problem, useAppTheme } from "./ui";
import { Icon } from "./icons";
import { t } from "./i18n";

export function VerifyButton({ person, email, onVerified, beforeOpen }: { person: Person; email: string; onVerified?: () => void; beforeOpen?: () => void }) {
  const th = useAppTheme();
  const { doc } = useContacts();
  if (!person.identity) return <Problem>{t("This person's keys couldn't be verified.")}</Problem>;
  const st = verifyStatusOf(doc, person);
  const changed = st.kind === "changed" || person.pin === "changed";
  const line = changed ? t("{email}'s sharing key has changed. Verify encryption with {email} before you go on.", { email })
    : st.kind === "verified" ? t("Verified in person.")
    : t("Not verified yet: optional, but the only way to be sure the key is theirs.");
  return (
    <View style={{ gap: 4 }}>
      {changed ? <Problem>{line}</Problem> : <Text variant="bodySmall" style={{ color: st.kind === "verified" ? th.cf.ok : th.colors.onSurfaceVariant }}>{line}</Text>}
      <Button mode={changed ? "contained" : "outlined"} icon={() => <Icon name="shield" color={changed ? th.colors.onPrimary : th.colors.primary} size={18} />}
        onPress={() => { beforeOpen?.(); openVerify({ person, email, onVerified }); }} style={{ alignSelf: "flex-start", maxWidth: "100%", marginTop: 4 }}>
        {t("Verify encryption")}
      </Button>
    </View>
  );
}
