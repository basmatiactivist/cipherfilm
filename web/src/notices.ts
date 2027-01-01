// Notices: what the other devices of an account show once (server/notices.go). A new sign-in ("Not you? Review
// devices"), two-step sign-in turned off by an administrator, and the password used for a sign-in that wasn't finished
// (no right code followed: "Not you? Change your password"), and a change to two-step sign-in made on another device (an
// authenticator app or a passkey added or removed, new recovery codes, turned off: "Not you? Review two-step sign-in"),
// and a new recovery key made on another device ("Open recovery key"). They arrive with the live updates ("notices")
// and are listed under the bell in the top bar (noticesui.tsx). Removing a sign-in, unfinished-password or admin-reset
// notice dismisses it on every device; a change to two-step sign-in or a new recovery key is dismissed only on the
// device that removes it, so another session can't take it down for the others. A dismissed one never comes back.
import { api } from "./api";

/** The changes to two-step sign-in that the account's other devices hear about. */
const TWO_FACTOR = ["totp_added", "totp_removed", "passkey_added", "passkey_removed", "passkey_unlock", "recovery_codes", "2fa_off"] as const;
/** Sharing (docs/SHARING.md §6.3): an invitation to this account, and to the owner someone joining or leaving; to a
 *  member, being removed. They name the other person (actor, their e-mail as the server knows it). A new comment in a
 *  shared album (share_comment, section 18) names nobody and no album: one until it's dismissed. */
const SHARING = ["share_invited", "share_joined", "share_left", "share_removed", "share_comment", "partner_invited"] as const;
export type Kind = "sign_in" | "2fa_reset" | "password_used" | "recovery_key" | (typeof TWO_FACTOR)[number] | (typeof SHARING)[number];
export interface Notice { id: number; kind: Kind; device: string; at: number; actor?: string }

const KINDS = new Set<string>(["sign_in", "2fa_reset", "password_used", "recovery_key", ...TWO_FACTOR, ...SHARING]);
export const isSharingNotice = (n: Notice) => (SHARING as readonly string[]).includes(n.kind);

// the person named in a sharing notice, as the server sends it: without control or direction characters (which could
// turn the text around it), as on the phone (mobile/src/notices.ts); the server refuses them too, this doesn't rely on it
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
function actorOf(a: unknown): { actor?: string } {
  const actor = typeof a === "string" ? a.replace(INVISIBLE, "").slice(0, 254) : "";
  return actor ? { actor } : {};
}

/** The notices to show from the server's answer: known kinds only (a newer server may add some), not the ones this
 *  tab already dismissed, newest first. */
export function usable(raw: unknown, dismissed: ReadonlySet<number> = new Set()): Notice[] {
  const list = (raw as { notices?: unknown })?.notices;
  if (!Array.isArray(list)) return [];
  return list
    .filter((n): n is Notice => !!n && typeof n === "object" && typeof n.id === "number" && KINDS.has(n.kind) && typeof n.at === "number")
    .map((n) => ({ id: n.id, kind: n.kind, device: typeof n.device === "string" ? n.device : "", at: n.at, ...actorOf(n.actor) }))
    .filter((n) => !dismissed.has(n.id))
    .sort((a, b) => b.at - a.at || b.id - a.id);
}

/** When it happened, in the browser's language and time zone: "5 Mar, 14:02". */
export const when = (at: number): string =>
  new Date(at * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** What happened, as a sentence (the action, "Review devices", is a separate link). */
export function noticeText(n: Notice): string {
  const on = `on ${n.device || "an unknown device"}, ${when(n.at)}`;
  const who = n.actor || "Someone";
  switch (n.kind) {
    case "share_invited": return `${who} invited you to a shared album (${when(n.at)}).`;
    case "partner_invited": return `${who} wants to share their library with you (${when(n.at)}).`;
    case "share_joined": return `${who} joined your shared album (${when(n.at)}).`;
    case "share_left": return `${who} left your shared album (${when(n.at)}).`;
    case "share_removed": return `${who} removed you from a shared album (${when(n.at)}). The photos you added are still in your library.`;
    case "share_comment": return `New comment in a shared album (${when(n.at)}).`;
    case "totp_added": return `An authenticator app was added to two-step sign-in ${on}. Not you?`;
    case "totp_removed": return `The authenticator app was removed from two-step sign-in ${on}. Not you?`;
    case "passkey_added": return `A passkey was added to two-step sign-in ${on}. Not you?`;
    case "passkey_removed": return `A passkey was removed from two-step sign-in ${on}. Not you?`;
    case "passkey_unlock": return `A passkey that signs in and unlocks your library without the password was added ${on}. Not you?`;
    case "recovery_codes": return `New recovery codes were made ${on}; the old ones no longer work. Not you?`;
    case "2fa_off": return `Two-step sign-in was turned off ${on}. Not you?`;
    case "recovery_key": return `A new recovery key was made ${on}; the old one no longer works. Not you?`;
  }
  if (n.kind === "password_used") return `Your password was used to start a sign-in that wasn't finished (${when(n.at)}). Not you?`;
  if (n.kind === "2fa_reset") return `An administrator turned off two-step sign-in for your account (${when(n.at)}). Turn it on again under Account.`;
  return `New sign-in: ${n.device || "an unknown device"}, ${when(n.at)}. Not you?`;
}

/** Where the notice's link goes: the part of Account it opens, and what it says. */
export function noticeAction(n: Notice): { open: "devices" | "2fa" | "passkeys" | "password" | "recovery" | "albums"; label: string } {
  // a sharing notice opens Albums, where the invitations and shared albums are (not Account)
  if (n.kind === "share_invited" || n.kind === "partner_invited") return { open: "albums", label: "Open invitation" };
  if (isSharingNotice(n)) return { open: "albums", label: "Open albums" };
  if (n.kind === "sign_in") return { open: "devices", label: "Review devices" };
  if (n.kind === "password_used") return { open: "password", label: "Change your password" };
  if (n.kind === "2fa_reset") return { open: "2fa", label: "Open Account" };
  if (n.kind === "recovery_key") return { open: "recovery", label: "Open recovery key" };
  // every passkey is under Account › Passkeys, what it signs in or is a second step for
  if (n.kind === "passkey_unlock" || n.kind === "passkey_added" || n.kind === "passkey_removed") return { open: "passkeys", label: "Review passkeys" };
  return { open: "2fa", label: "Review two-step sign-in" };
}

export const dismissNotice = (id: number) => api("POST", `/api/me/notices/${id}/dismiss`);

/** The notices to show. One this tab dismissed whose dismissal didn't reach the server is sent again, so the server
 *  learns it (and, for the account-wide kinds, it doesn't come back on the other devices either). */
export async function loadNotices(dismissed: ReadonlySet<number> = new Set()): Promise<Notice[]> {
  const raw = await api("GET", "/api/me/notices");
  for (const n of usable(raw)) if (dismissed.has(n.id)) dismissNotice(n.id).catch(() => {});
  return usable(raw, dismissed);
}

// Unread: the notices this browser hasn't shown in the open list yet, per account. Notice ids only grow (a restore of
// the server moves them past every one handed out before), so mostly the newest id shown is enough. But a "password
// used" notice gets its id at the password step and is listed only a while later (server/notices.go): a newer notice
// can be shown first. So the ids shown are kept too, and a late kind below the newest shown that wasn't among them
// counts as unread. A mark from before this (only the number) keeps everything up to it read.
const READ = "cf-notices-read:";
const LATE = new Set<string>(["password_used"]);
const KEEP_IDS = 500;

export interface ReadMark { upTo: number; ids: ReadonlySet<number>; legacy: boolean }
const NONE: ReadMark = { upTo: 0, ids: new Set(), legacy: false };

/** The mark as stored (a plain number: an older version's). */
export function parseMark(v: string | null): ReadMark {
  if (!v) return NONE;
  if (/^\d+$/.test(v)) { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? { upTo: n, ids: new Set(), legacy: true } : NONE; }
  try {
    const o = JSON.parse(v) as { upTo?: unknown; ids?: unknown };
    const upTo = typeof o.upTo === "number" && Number.isSafeInteger(o.upTo) && o.upTo > 0 ? o.upTo : 0;
    const ids = Array.isArray(o.ids) ? o.ids.filter((x): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0) : [];
    return { upTo, ids: new Set(ids), legacy: false };
  } catch { return NONE; }
}

/** What this browser has shown for the account. */
export function readMark(account: string): ReadMark {
  try { return parseMark(localStorage.getItem(READ + account)); } catch { return NONE; }
}

/** The mark after the list was shown: the newest id never goes back, the ids shown are the list's. */
export function markedWith(prev: ReadMark, list: readonly Notice[]): ReadMark {
  return { upTo: Math.max(prev.upTo, newestId(list)), ids: new Set(list.map((n) => n.id).sort((a, b) => b - a).slice(0, KEEP_IDS)), legacy: false };
}

/** Remembers that the list was shown; returns the new mark. */
export function markRead(account: string, list: readonly Notice[]): ReadMark {
  const m = markedWith(readMark(account), list);
  try { localStorage.setItem(READ + account, JSON.stringify({ upTo: m.upTo, ids: [...m.ids] })); } catch { /* storage off: they count as unread again next time */ }
  return m;
}

/** Whether the notice wasn't shown yet. */
export const isUnread = (n: Notice, m: ReadMark): boolean =>
  !m.ids.has(n.id) && (n.id > m.upTo || (!m.legacy && LATE.has(n.kind)));

/** How many of the notices are unread. */
export const unreadCount = (list: readonly Notice[], m: ReadMark): number => list.filter((n) => isUnread(n, m)).length;

/** The newest id in the list (0 for none). */
export const newestId = (list: readonly Notice[]): number => list.reduce((m, n) => Math.max(m, n.id), 0);
