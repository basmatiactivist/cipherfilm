// Safety around sharing (docs/SHARING.md §17): blocking a person, and reports to this server's administrators. The server stores who blocked whom and the reports; a report
// carries only the two accounts, the album's id, a reason and a short note: never a photo, a name or a key.
import { api, ApiError } from "../api";

export interface Blocked { user_id: string; email: string; at: number }
export interface SharingStanding { blocked: Blocked[] }

export type ReportReason = "child_safety" | "illegal" | "harassment" | "spam" | "other";
/** The reasons, in the order they are offered. */
export const REPORT_REASONS: { id: ReportReason; label: string }[] = [
  { id: "child_safety", label: "Sexualises minors" },
  { id: "illegal", label: "Abusive or illegal content" },
  { id: "harassment", label: "Harassment" },
  { id: "spam", label: "Spam" },
  { id: "other", label: "Something else" },
];
export const MAX_REPORT_TEXT = 500;

let standing: SharingStanding | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const f of listeners) f(); };
export function onStanding(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }
export const standingNow = (): SharingStanding | null => standing;
/** Signed out or locked: what this tab knew goes. */
export function forgetStanding(): void { standing = null; changed(); }

/** The people the account blocked. */
export async function loadStanding(): Promise<SharingStanding> {
  standing = await api<SharingStanding>("GET", "/api/me/sharing");
  changed();
  return standing;
}

export const isBlocked = (userId: string): boolean => !!standing?.blocked.some((b) => b.user_id === userId);

// ---- blocking ----

export async function block(userId: string): Promise<void> {
  await api("POST", "/api/me/blocks", { user_id: userId });
  await loadStanding().catch(() => {});
}

export async function unblock(userId: string): Promise<void> {
  await api("DELETE", `/api/me/blocks/${encodeURIComponent(userId)}`);
  await loadStanding().catch(() => {});
}

// ---- reports ----

/** The note as the server takes it: trimmed, line breaks kept, other control characters out, at most 500 characters. */
export function cleanNote(t: string): string {
  // eslint-disable-next-line no-control-regex
  const s = t.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  return Array.from(s).slice(0, MAX_REPORT_TEXT).join("").trim();
}

/** A report about a person, optionally about an album they're both in, and optionally one comment of theirs in it
 *  (commentId needs shareId; the comment stays encrypted, the administrators get only its id). */
export async function report(r: { userId: string; shareId?: string; commentId?: string; reason: ReportReason; text: string }): Promise<void> {
  if (r.commentId && !r.shareId) throw new Error("A comment is reported with its album.");
  try {
    await api("POST", "/api/reports", { user_id: r.userId, ...(r.shareId ? { share_id: r.shareId } : {}), ...(r.commentId ? { comment_id: r.commentId } : {}), reason: r.reason, text: cleanNote(r.text) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) throw new Error("You've sent many reports today. Try again tomorrow.");
    if (e instanceof ApiError && e.status === 404) throw new Error("This person isn't in an album with you any more, so they can't be reported from here.");
    throw e;
  }
}

/** The server's answer to an invitation of someone this account blocked. */
export const blockedInvite = (e: unknown): boolean => e instanceof ApiError && e.code === "blocked";
