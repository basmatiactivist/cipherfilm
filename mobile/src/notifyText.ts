// The words of the progress notification (the backup's, the uploads', BackupNative.kt): how far, how fast. Never a
// file name, an album name or anything else about what is uploaded: a notification can show up where others see it
// (the lock screen with the phone's setting "show all content" in older builds, a watch, a screen recording, a
// notification history), so only counts and progress, and those only in the private version. The lock screen gets
// the neutral public version ("Cipherfilm", BackupNative.kt) or nothing (VISIBILITY_SECRET).
import { fmtSpeed } from "./backupProgress";
import { locale, t } from "./i18n";

/** "42 % done · 2.4 MB/s": the whole run's progress (0..1), and how fast when known. */
export function progressText(fraction: number, speed?: number): string {
  const pct = Math.round(Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0)) * 100);
  const done = t("{pct} % done", { pct: pct.toLocaleString(locale()) });
  return speed && speed > 0 ? `${done} · ${fmtSpeed(speed)}` : done;
}

/** While a file waits to be sent again after the server didn't answer (which file: on the Backup screen). */
export const waitingText = () => t("Waiting for the server…");
