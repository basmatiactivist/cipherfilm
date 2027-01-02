// "Report a problem": the link to the GitHub issue form (.github/ISSUE_TEMPLATE/bug_report.yml), the same in both apps
// (web/src/report.ts, mobile/src/report.ts: @shared/report); the field ids are the form's. Each app fills in its own
// details, only when the person agrees to it in the dialog, and sends nothing itself: the person's browser opens the
// link, and they see and can change every field on github.com before posting.

export const ISSUE_FORM = "https://github.com/basmatiactivist/cipherfilm/issues/new?template=bug_report.yml";

/** What goes into the form: exactly these fields, and exactly what the dialog shows (summary()). No server address,
 *  e-mail, names or anything about the library: the form is public. */
export interface ReportDetails {
  /** One of the form's "Which app?" options, word for word. */
  app: "Web" | "Android (Google Play)" | "Android (GitHub APK)";
  /** "2.3.0 (web)", "2.3.0 (Google Play)" */
  appVersion: string;
  /** "Firefox 140 · macOS", "Android 15 · Google Pixel 9" */
  device: string;
  /** The server's version, when known; not its address. */
  serverVersion?: string;
}

// Strict RFC 3986 escaping (encodeURIComponent leaves !'()* alone), so all three apps produce the same link; control
// characters go, and a length cap keeps an odd browser string or model name from making the link too long for GitHub (414).
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
const enc = (s: string) => encodeURIComponent(clean(s)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
// The server's version is what the server says, and it lands in a public form: only a plain release number ("2.8.0"),
// with at most a short ASCII pre-release suffix ("2.8.0-rc.1"), or "dev" goes in; anything else is left out.
const SERVER_VERSION = /^(dev|\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,20})?)$/;
const serverVersion = (v?: string) => (v && SERVER_VERSION.test(v) ? v : undefined);

/** The link; without details it is only the empty form. */
export function reportUrl(d?: ReportDetails): string {
  if (!d) return ISSUE_FORM;
  const fields: [string, string | undefined][] = [["app", d.app], ["app_version", d.appVersion], ["device", d.device], ["server_version", serverVersion(d.serverVersion)]];
  return ISSUE_FORM + fields.filter(([, v]) => v && clean(v)).map(([k, v]) => `&${k}=${enc(v!)}`).join("");
}

/** The line the dialog shows, built from the same fields the link carries. Not translated: it is what lands in the
 *  (English) form. */
export function summary(d: ReportDetails): string {
  return [`Cipherfilm ${clean(d.appVersion)}`, clean(d.device), serverVersion(d.serverVersion) ? `Server ${serverVersion(d.serverVersion)}` : ""].filter(Boolean).join(" · ");
}
