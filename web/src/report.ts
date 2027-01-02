// "Report a problem" on the web: this browser's details for the issue form's link (shared/report.ts, the same link as
// Android's).
import type { ReportDetails } from "./shared/report";

export { ISSUE_FORM, reportUrl, summary, type ReportDetails } from "./shared/report";

interface UAData { brands?: { brand: string; version: string }[]; platform?: string; mobile?: boolean }

/** Browser and system, coarse: the major browser version and the system's name, nothing more. The low-entropy
 *  navigator.userAgentData where there is one (Chromium), else a short reading of the user agent (Firefox, Safari).
 *  Browsers freeze the system version in the user agent anyway, so it would only mislead. */
export function browserSummary(ua: string, data?: UAData): string {
  let browser = "";
  const brands = (data?.brands ?? []).filter((b) => !/not.?a.?brand/i.test(b.brand));
  // Chromium lists itself next to the browser built on it: the other one is the name people know
  const brand = brands.find((b) => b.brand !== "Chromium") ?? brands[0];
  if (brand) browser = `${brand.brand.replace(/^Google /, "")} ${brand.version}`;
  else {
    const m = /\b(Edg|OPR|Firefox|FxiOS|CriOS|EdgiOS)\/(\d+)/.exec(ua) ?? (/Chrome\/(\d+)/.test(ua) ? ["", "Chrome", /Chrome\/(\d+)/.exec(ua)![1]] : null);
    const names: Record<string, string> = { Edg: "Edge", EdgiOS: "Edge", OPR: "Opera", FxiOS: "Firefox", CriOS: "Chrome" };
    if (m) browser = `${names[m[1]] ?? m[1]} ${m[2]}`;
    else if (/Safari\//.test(ua)) { const v = /Version\/(\d+(?:\.\d+)?)/.exec(ua); browser = v ? `Safari ${v[1]}` : "Safari"; }
    else browser = "Unknown browser";
  }
  let os = data?.platform ?? "";
  if (!os) {
    if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
    else if (/Android/.test(ua)) os = "Android";
    else if (/Mac OS X|Macintosh/.test(ua)) os = "macOS";
    else if (/Windows/.test(ua)) os = "Windows";
    else if (/CrOS/.test(ua)) os = "ChromeOS";
    else if (/Linux/.test(ua)) os = "Linux";
  }
  return os ? `${browser} · ${os}` : browser;
}

/** This browser's details, for the dialog and the link. */
export function thisBrowser(serverVersion?: string): ReportDetails {
  const nav = navigator as Navigator & { userAgentData?: UAData };
  return { app: "Web", appVersion: `${__APP_VERSION__} (web)`, device: browserSummary(nav.userAgent, nav.userAgentData), serverVersion: serverVersion || undefined };
}
