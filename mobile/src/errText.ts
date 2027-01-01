// What a failed action shows: the error's own message (the server's or the app's, already in the person's language),
// else a plain fallback.
import { t } from "./i18n";

export const errText = (e: unknown, fallback = t("That didn't work.")): string => (e instanceof Error ? e.message : fallback);
