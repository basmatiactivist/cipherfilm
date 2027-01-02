// "Report a problem" on the phone: its details for the issue form's link (@shared/report, the same link as the web's).
// The app sends nothing itself: the browser opens the link, and the person sees and can change every field on
// github.com before posting (so Google Play's Data safety form is unaffected: no data leaves through the app).
import type { ReportDetails } from "@shared/report";

/** "Suggest an idea": the feature request form (.github/ISSUE_TEMPLATE/feature_request.yml) with "Which app?" set to
 *  Android. Nothing about the phone goes in; the person writes the idea on github.com. */
export const IDEA_FORM = "https://github.com/basmatiactivist/cipherfilm/issues/new?template=feature_request.yml&app=Android";

export { ISSUE_FORM, reportUrl, summary, type ReportDetails } from "@shared/report";

/** "Android 15 · Google Pixel 9" from Android's build constants. The maker goes first unless the model already says
 *  it ("Pixel 9" needs "Google"; "Redmi Note 13" from Xiaomi doesn't get it twice). */
export function deviceLine(c: { Release?: string; Version?: number; Manufacturer?: string; Model?: string }): string {
  const os = c.Release ? `Android ${c.Release}` : c.Version ? `Android (API ${c.Version})` : "Android";
  const maker = (c.Manufacturer ?? "").trim();
  const model = (c.Model ?? "").trim();
  const Maker = maker ? maker[0].toUpperCase() + maker.slice(1) : "";
  const phone = !model ? Maker : !maker || model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${Maker} ${model}`;
  return phone ? `${os} · ${phone}` : os;
}

export function details(p: { play: boolean; version?: string; constants: Parameters<typeof deviceLine>[0]; serverVersion?: string }): ReportDetails {
  return {
    app: p.play ? "Android (Google Play)" : "Android (GitHub APK)",
    appVersion: `${p.version || "unknown"} (${p.play ? "Google Play" : "GitHub APK"})`,
    device: deviceLine(p.constants),
    serverVersion: p.serverVersion || undefined,
  };
}

/** This phone's details. Read when asked, not at import: the unit tests (plain Node) load this module. */
export function thisPhone(serverVersion?: string): ReportDetails {
  const { Platform } = require("react-native") as typeof import("react-native");
  const { isPlayBuild } = require("./store") as typeof import("./store");
  let version: string | undefined;
  try { version = (require("../modules/cf-native/src/CfNativeModule").default as { appVersion(): { name: string } }).appVersion().name; } catch { /* "unknown" */ }
  return details({ play: isPlayBuild(), version, constants: Platform.constants as { Release?: string; Manufacturer?: string; Model?: string }, serverVersion });
}
