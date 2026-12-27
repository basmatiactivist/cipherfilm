// Safety around sharing (docs/SHARING.md, server/safety.go): blocking a person (they aren't told; their invitations and notices don't
// reach this account; albums both are in stay as they are); and reports to this server's administrators. A report
// carries only who reported whom, which album, a reason and a short note: the photos stay encrypted.
import { api, ApiError } from "./api";
import { t } from "./i18n";

// ---- what the server says ----

export interface BlockedPerson { userId: string; email: string; at: number }
export interface SharingState { blocked: BlockedPerson[] }

interface RawSharing { blocked?: { user_id: string; email: string; at: number }[] }

const ID = /^[0-9a-f]{32}$/;
const checked = (id: string) => { if (!ID.test(id)) throw new Error(t("That couldn't be found. It may have been removed.")); return id; };

/** The people the account blocked. */
export async function loadSharing(): Promise<SharingState> {
  const r = await api<RawSharing>("GET", "/api/me/sharing");
  const st: SharingState = {
    blocked: (r.blocked ?? []).filter((b) => ID.test(b.user_id)).map((b) => ({ userId: b.user_id, email: String(b.email), at: Number(b.at) || 0 })),
  };
  return st;
}

// ---- blocking ----

/** Blocks a person this account shares with (they aren't told). Albums both are in stay as they are. */
export const block = async (userId: string): Promise<void> => api("POST", "/api/me/blocks", { user_id: checked(userId) });
export const unblock = async (userId: string): Promise<void> => api("DELETE", `/api/me/blocks/${checked(userId)}`);

// ---- reports ----

export type ReportReason = "child_safety" | "illegal" | "harassment" | "spam" | "other";
export const REPORT_REASONS: ReportReason[] = ["child_safety", "illegal", "harassment", "spam", "other"];
export function reasonLabel(r: ReportReason): string {
  switch (r) {
    case "child_safety": return t("Sexualises minors");
    case "illegal": return t("Abusive or illegal content");
    case "harassment": return t("Harassment");
    case "spam": return t("Spam");
    case "other": return t("Something else");
  }
}

export const REPORT_TEXT_MAX = 500;
/** The note as the server takes it: line breaks kept (as \n), other control characters out, trimmed, at most 500
 *  characters (code points, as the server counts). */
export function cleanReportText(s: string): string {
  const one = s.replace(/\r\n?/g, "\n").replace(/[\u2028\u2029]/g, "\n");
  // eslint-disable-next-line no-control-regex
  const kept = one.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "").trim();
  return Array.from(kept).slice(0, REPORT_TEXT_MAX).join("").trim();
}

/** Sends a report about a person (and the album it is about, where there is one; and their comment in it) to this
 *  server's administrators. A comment's text stays encrypted: only its id goes. */
export async function report(p: { userId: string; shareId?: string; commentId?: string; reason: ReportReason; text?: string }): Promise<void> {
  if (!REPORT_REASONS.includes(p.reason)) throw new Error(t("Choose a reason."));
  const body: Record<string, string> = { user_id: checked(p.userId), reason: p.reason };
  if (p.shareId) body.share_id = checked(p.shareId);
  if (p.commentId) {
    if (!p.shareId) throw new Error(t("That couldn't be found. It may have been removed."));
    body.comment_id = checked(p.commentId);
  }
  const text = cleanReportText(p.text ?? "");
  if (text) body.text = text;
  try {
    await api("POST", "/api/reports", body);
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) throw new Error(t("You've sent many reports today. Try again tomorrow."));
    throw e;
  }
}
