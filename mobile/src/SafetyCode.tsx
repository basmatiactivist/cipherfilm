// The safety code two people compare (docs/SHARING.md section 2.6): six groups of five digits, the same on both
// sides; comparing it in person or on a call proves no one swapped a key. Optional, shown with "Mark as compared".
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Button, Text } from "react-native-paper";
import { compareStep, markPersonCompared, pinPerson, safetyCodeWith, type Person } from "./contacts";
import { Problem, useAppTheme } from "./ui";
import { busyIcon } from "./Loader";
import { t } from "./i18n";

export function SafetyCode({ person, email, onChanged }: { person: Person; email: string; onChanged?: () => void }) {
  const th = useAppTheme();
  const [code, setCode] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setCode(null);
    if (person.identity) safetyCodeWith(person.identity).then(setCode, () => setCode(null));
  }, [person.identity?.userId, person.identity?.fp]);
  if (!person.identity) return <Problem>{t("This person's keys couldn't be verified.")}</Problem>;
  const changed = person.pin === "changed";
  const mark = async () => {
    setBusy(true); setError(undefined);
    try {
      // a key not pinned yet is pinned as compared (as the web's pinContact(id, true)); a pinned one is marked
      if (compareStep(person) === "pin") await pinPerson(person.identity!, true); else await markPersonCompared(person.identity!);
      onChanged?.();
    } catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  return (
    <View>
      {changed ? <Problem>{t("{email}'s sharing key has changed. Compare your safety code with {email} before you go on.", { email })}</Problem> : null}
      <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant }}>{t("Safety code with {email}", { email })}</Text>
      <Text variant="titleMedium" selectable style={{ fontFamily: "monospace", letterSpacing: 1, marginVertical: 6 }} accessibilityLabel={code ? code.join(", ") : undefined}>
        {code ? `${code.slice(0, 3).join(" ")}\n${code.slice(3).join(" ")}` : "…"}
      </Text>
      <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>
        {t("Compare it with {email} in person or on a call. If both of you see the same digits, no one swapped a key.", { email })}
      </Text>
      <Problem>{error}</Problem>
      {person.compared && !changed
        ? <Text variant="bodySmall" style={{ color: th.colors.primary, marginTop: 6 }}>{t("You compared this code.")}</Text>
        : <Button mode={changed ? "contained" : "text"} compact onPress={mark} disabled={busy || !code} icon={busy ? busyIcon : undefined} style={{ alignSelf: "flex-start", marginTop: 6, marginLeft: changed ? 0 : -8 }}>
          {changed ? t("We compared it. Trust the new key") : t("Mark as compared")}
        </Button>}
    </View>
  );
}
