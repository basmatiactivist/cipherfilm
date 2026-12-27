// Notices: what the server asks every other device of the account to show once (server/notices.go): a new sign-in,
// an administrator turning two-step sign-in off, the password used for a sign-in that wasn't finished (no right
// code followed), or a change to two-step sign-in made on another device (an authenticator app or a passkey added or
// removed, new recovery codes, turned off), or a new recovery key made on another device. They are listed behind the
// bell next to Account (app/notices.tsx), which shows how many are unread. Dismissing a sign-in, unfinished-password
// or admin-reset notice takes it down on every device; a two-step change or a new recovery key only on this one. This part has no React Native: it checks what arrived, keeps only kinds it knows, and
// words them. The store (noticesStore.ts) fetches, dismisses and remembers what was read.
import { locale, t } from "./i18n";

/** Changes to two-step sign-in made on one of the account's devices (`device` made them). */
export type TwoStepChange = "totp_added" | "totp_removed" | "passkey_added" | "passkey_removed" | "passkey_unlock" | "recovery_codes" | "2fa_off";
/** Shared albums (docs/SHARING.md section 6.3), naming the other person (`actor`, their e-mail; never the album). A new
 *  comment names no one (one notice until it is dismissed). */
export type ShareNotice = "share_invited" | "share_joined" | "share_left" | "share_removed" | "share_comment" | "partner_invited";
export type NoticeKind = "sign_in" | "2fa_reset" | "password_used" | "recovery_key" | TwoStepChange | ShareNotice;
export interface Notice { id: number; kind: NoticeKind; device: string; at: number; actor?: string }
const CHANGES = new Set<string>(["totp_added", "totp_removed", "passkey_added", "passkey_removed", "passkey_unlock", "recovery_codes", "2fa_off"]);
const SHARING = new Set<string>(["share_invited", "share_joined", "share_left", "share_removed", "share_comment", "partner_invited"]);
const KINDS = new Set<string>(["sign_in", "2fa_reset", "password_used", "recovery_key", ...CHANGES, ...SHARING]);
export const isShareNotice = (k: NoticeKind): k is ShareNotice => SHARING.has(k);
/** Whether the notice is a change to two-step sign-in made on a device of the account. */
export const isTwoStepChange = (k: NoticeKind): k is TwoStepChange => CHANGES.has(k);

/** The notices to show from a server answer: well formed, of a known kind, not dismissed here, newest first. */
export function visibleNotices(answer: unknown, dismissed: ReadonlySet<number>): Notice[] {
  const list = (answer as { notices?: unknown } | null)?.notices;
  if (!Array.isArray(list)) return [];
  const out: Notice[] = [];
  for (const x of list) {
    const n = x as Partial<Notice> | null;
    if (!n || typeof n.id !== "number" || typeof n.kind !== "string" || !KINDS.has(n.kind) || typeof n.at !== "number" || dismissed.has(n.id)) continue;
    const actor = typeof n.actor === "string" ? n.actor.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 254) : "";
    out.push({ id: n.id, kind: n.kind as NoticeKind, device: typeof n.device === "string" ? n.device : "", at: n.at, ...(actor ? { actor } : {}) });
  }
  return out.sort((a, b) => b.at - a.at || b.id - a.id);
}

/** When it happened, in the phone's language. */
export const noticeTime = (at: number): string =>
  new Date(at * 1000).toLocaleString(locale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** A device's label as the server keeps it ("Chrome on macOS", "Pixel 8 (Android app)", "Upload tool"), in the
 *  phone's language. Anything else stays as it is. */
export function deviceLabel(d: string): string {
  const app = /^(.*) \((Android app)\)$/.exec(d);
  if (app) return `${app[1]} (${t(app[2])})`;
  const on = /^(Chrome|Firefox|Safari|Edge) on (Android|iPhone|iPad|macOS|Windows|Linux)$/.exec(d);
  if (on) return t("{browser} on {os}", { browser: on[1], os: on[2] });
  if (d === "Upload tool" || d === "Android app") return t(d);
  return d;
}

export function noticeText(n: Notice): string {
  const time = noticeTime(n.at);
  if (isShareNotice(n.kind)) {
    const who = n.actor || t("Someone");
    switch (n.kind) {
      case "share_invited": return t("{email} wants to share an album with you ({time}). Open Albums to accept or decline.", { email: who, time });
      case "share_joined": return t("{email} joined an album you share ({time}).", { email: who, time });
      case "share_left": return t("{email} left an album you share ({time}).", { email: who, time });
      case "share_removed": return t("You were removed from a shared album ({time}).", { time });
      case "share_comment": return t("New comment in a shared album ({time}).", { time });
      // someone shares their library (docs/SHARING.md section 19)
      case "partner_invited": return t("{email} wants to share their library with you ({time}). Open Albums to accept or decline.", { email: who, time });
    }
  }
  const device = n.device ? deviceLabel(n.device) : t("an unknown device");
  switch (n.kind) {
    case "totp_added": return t("An authenticator app was added to two-step sign-in on {device}, {time}. Not you?", { device, time });
    case "totp_removed": return t("The authenticator app was removed from two-step sign-in on {device}, {time}. Not you?", { device, time });
    case "passkey_added": return t("A passkey was added to two-step sign-in on {device}, {time}. Not you?", { device, time });
    case "passkey_removed": return t("A passkey was removed from two-step sign-in on {device}, {time}. Not you?", { device, time });
    // the kind's name stays from 2.12.0: it now means a sign-in passkey was added
    case "passkey_unlock": return t("A passkey that signs in and unlocks your library without the password was added on {device}, {time}. Not you?", { device, time });
    case "recovery_codes": return t("New recovery codes were made on {device}, {time}; the old ones no longer work. Not you?", { device, time });
    case "2fa_off": return t("Two-step sign-in was turned off on {device}, {time}. Not you?", { device, time });
  }
  // the password is changed in the browser (Account says so)
  if (n.kind === "password_used") return t("Your password was used to start a sign-in that wasn't finished ({time}). Not you? Change your password in Cipherfilm in the browser.", { time });
  if (n.kind === "recovery_key") return t("A new recovery key was made on {device}, {time}; the old one no longer works. Not you? Make a new one in Cipherfilm in the browser.", { device, time });
  if (n.kind === "2fa_reset") return t("An administrator turned off two-step sign-in for your account ({time}). Turn it on again under Account.", { time });
  return t("New sign-in: {device}, {time}. Not you? Review devices.", { device, time });
}

/** "Active now", minutes or hours ago, or the date: for the device list. */
export function lastActive(sec: number, now = Date.now() / 1000): string {
  const m = Math.max(0, Math.round((now - sec) / 60));
  if (m < 2) return t("Active now");
  if (m < 60) return t("{n} minutes ago", { n: m });
  const h = Math.round(m / 60);
  if (h < 36) return h === 1 ? t("An hour ago") : t("{n} hours ago", { n: h });
  return new Date(sec * 1000).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
}

/** Where a notice's button leads in the notifications list (app/notices.tsx); null: no button (the password and the
 *  recovery key are changed in the browser). A new sign-in passkey leads to the list of them. */
export const noticeOpens = (k: NoticeKind): "devices" | "two-step" | "signin-passkeys" | "albums" | null =>
  (k === "sign_in" ? "devices" : k === "passkey_unlock" ? "signin-passkeys" : k === "2fa_reset" || isTwoStepChange(k) ? "two-step"
    : k === "share_invited" || k === "partner_invited" || k === "share_joined" || k === "share_left" || k === "share_comment" ? "albums" : null);

// Read: what this phone showed in the notifications list. Mostly the newest id shown is enough (ids only grow), but a
// "password used" notice gets its id at the password step and is listed only a while later (server/notices.go): a
// newer notice can be shown first. So the ids shown are kept too, and a late kind below the newest shown that wasn't
// among them counts as unread. A mark from before this (only the number) keeps everything up to it read.
const LATE = new Set<string>(["password_used"]);
const KEEP_IDS = 500;

export interface ReadMark { upTo: number; ids: ReadonlySet<number>; legacy: boolean }
export const NO_MARK: ReadMark = { upTo: 0, ids: new Set(), legacy: false };

/** The mark as stored (a plain number: an older version's). */
export function parseMark(v: string | null | undefined): ReadMark {
  if (!v) return NO_MARK;
  if (/^\d+$/.test(v)) { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? { upTo: n, ids: new Set(), legacy: true } : NO_MARK; }
  try {
    const o = JSON.parse(v) as { upTo?: unknown; ids?: unknown };
    const upTo = typeof o.upTo === "number" && Number.isSafeInteger(o.upTo) && o.upTo > 0 ? o.upTo : 0;
    const ids = Array.isArray(o.ids) ? o.ids.filter((x): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0) : [];
    return { upTo, ids: new Set(ids), legacy: false };
  } catch { return NO_MARK; }
}

/** The mark as stored. */
export const storedMark = (m: ReadMark): string => JSON.stringify({ upTo: m.upTo, ids: [...m.ids] });

/** The mark after the list was shown: the newest id never goes back, the ids shown are the list's. */
export function markedWith(prev: ReadMark, list: readonly Notice[]): ReadMark {
  return { upTo: Math.max(prev.upTo, ...list.map((n) => n.id)), ids: new Set(list.map((n) => n.id).sort((a, b) => b - a).slice(0, KEEP_IDS)), legacy: false };
}

/** Whether the notice wasn't shown in the list yet. */
export const isUnread = (n: Notice, m: ReadMark): boolean =>
  !m.ids.has(n.id) && (n.id > m.upTo || (!m.legacy && LATE.has(n.kind)));

/** How many of the notices weren't shown in the list yet (the bell's badge). */
export const unreadCount = (list: readonly Notice[], m: ReadMark): number => list.filter((n) => isUnread(n, m)).length;
