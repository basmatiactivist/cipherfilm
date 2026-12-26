// Safety around sharing (docs/SHARING.md, server/safety.go): the sharing rules each account accepts once before it
// shares, invites, accepts or makes a link; blocking a person (they aren't told; their invitations and notices don't
// reach this account; albums both are in stay as they are); and reports to this server's administrators. A report
// carries only who reported whom, which album, a reason and a short note: the photos stay encrypted.
import { api, ApiError } from "./api";
import { onWipe } from "./session";
import { t } from "./i18n";

// ---- what the server says ----

export interface BlockedPerson { userId: string; email: string; at: number }
export interface SharingState { rulesVersion: number; rulesOk: boolean; blocked: BlockedPerson[] }

interface RawSharing { rules_version: number; rules_accepted: number; rules_accepted_at: number; rules_ok: boolean; blocked?: { user_id: string; email: string; at: number }[] }

const ID = /^[0-9a-f]{32}$/;
const checked = (id: string) => { if (!ID.test(id)) throw new Error(t("That couldn't be found. It may have been removed.")); return id; };

/** The account's standing with the sharing rules, and the people it blocked. */
export async function loadSharing(): Promise<SharingState> {
  const r = await api<RawSharing>("GET", "/api/me/sharing");
  const st: SharingState = {
    rulesVersion: Number(r.rules_version) || 0,
    rulesOk: r.rules_ok === true,
    blocked: (r.blocked ?? []).filter((b) => ID.test(b.user_id)).map((b) => ({ userId: b.user_id, email: String(b.email), at: Number(b.at) || 0 })),
  };
  rulesOk = st.rulesOk;
  return st;
}

// ---- the sharing rules ----

/** The rules as the app shows them (the server only knows their version). */
export const rulesLines = (): string[] => [
  t("Share only what you have the right to share. Nothing illegal."),
  t("Never anything that sexualises minors."),
  t("No harassment, threats or hate."),
  t("The administrator of this server can turn sharing off for an account and sees the reports people send. They can't see your photos."),
  t("You are responsible for what you share."),
];

/** Shows the rules of this version; true for "I agree", false for "Not now". The host (SharingRules.tsx) sets it. */
export type AskRules = (version: number) => Promise<boolean>;
let asker: AskRules | null = null;
export function setRulesAsker(f: AskRules | null) { asker = f; }

/** "Not now" on the rules: the action that needed them didn't happen; nothing to show as an error. */
export class RulesNotAccepted extends Error {
  constructor() { super(t("You didn't agree to the sharing rules.")); }
}
export const notAccepted = (e: unknown) => e instanceof RulesNotAccepted;

// accepted in this session (null: not asked yet); the next account starts over
let rulesOk: boolean | null = null;
onWipe((how) => { if (how === "ended") rulesOk = null; });
/** For the unit tests. */
export function resetRules() { rulesOk = null; }

const needsRules = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 403 && e.code === "sharing_rules";
const versionOf = (e: ApiError, or: number) => Number((e.body as { rules_version?: unknown } | null)?.rules_version) || or;

/** Shows the rules (this version) until they are accepted, or throws RulesNotAccepted. A version changed on the
 *  server meanwhile (409 rules_version) shows the new ones. */
async function agree(version: number): Promise<void> {
  for (let tries = 0; tries < 3; tries++) {
    if (!asker || !(await asker(version))) throw new RulesNotAccepted();
    try {
      await api("POST", "/api/me/sharing/rules", { version });
      rulesOk = true;
      return;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409 && e.code === "rules_version")) throw e;
      version = versionOf(e, 0) || (await loadSharing()).rulesVersion;
    }
  }
  throw new Error(t("The sharing rules changed. Try again."));
}

/** Runs an action that needs the sharing rules (sharing, inviting, accepting, making a link): the rules first where
 *  this account hasn't accepted them, and once more after a 403 sharing_rules (accepted elsewhere was withdrawn, a new
 *  version). "Not now" throws RulesNotAccepted and the action doesn't run. */
export async function withRules<T>(action: () => Promise<T>): Promise<T> {
  if (rulesOk !== true) {
    const st = await loadSharing();
    if (!st.rulesOk) await agree(st.rulesVersion);
  }
  try {
    return await action();
  } catch (e) {
    if (!needsRules(e)) throw e;
    rulesOk = false;
    await agree(versionOf(e, 0) || (await loadSharing()).rulesVersion);
    return action();
  }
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

/** Sends a report about a person (and the album it is about, where there is one) to this server's administrators. */
export async function report(p: { userId: string; shareId?: string; reason: ReportReason; text?: string }): Promise<void> {
  if (!REPORT_REASONS.includes(p.reason)) throw new Error(t("Choose a reason."));
  const body: Record<string, string> = { user_id: checked(p.userId), reason: p.reason };
  if (p.shareId) body.share_id = checked(p.shareId);
  const text = cleanReportText(p.text ?? "");
  if (text) body.text = text;
  try {
    await api("POST", "/api/reports", body);
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) throw new Error(t("You've sent many reports today. Try again tomorrow."));
    throw e;
  }
}
