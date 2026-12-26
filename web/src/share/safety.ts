// Safety around sharing (docs/SHARING.md §17): the sharing rules each account accepts once before it shares, blocking
// a person, and reports to this server's administrators. The server stores who blocked whom and the reports; a report
// carries only the two accounts, the album's id, a reason and a short note: never a photo, a name or a key.
import { api, ApiError } from "../api";

export interface Blocked { user_id: string; email: string; at: number }
export interface SharingStanding { rules_version: number; rules_accepted: number; rules_accepted_at: number; rules_ok: boolean; blocked: Blocked[] }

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

/** The account's rules standing and the people it blocked. */
export async function loadStanding(): Promise<SharingStanding> {
  standing = await api<SharingStanding>("GET", "/api/me/sharing");
  changed();
  return standing;
}

export const isBlocked = (userId: string): boolean => !!standing?.blocked.some((b) => b.user_id === userId);

// ---- the rules ----

/** The rules screen's host (rules.tsx): shows the rules of this version, resolves true for "I agree". */
let ask: ((version: number) => Promise<boolean>) | null = null;
export function setRulesAsker(f: typeof ask) { ask = f; }

/** "Not now" on the rules: the action that needed them doesn't run. Not an error to show. */
export class RulesDeclined extends Error {
  constructor() { super("Sharing needs the rules accepted first."); }
}

async function showRules(version: number): Promise<void> {
  if (!ask || !(await ask(version))) throw new RulesDeclined();
  try {
    await api("POST", "/api/me/sharing/rules", { version });
  } catch (e) {
    // the server has newer rules than the ones shown: show those
    if (e instanceof ApiError && e.code === "rules_version" && typeof e.body?.rules_version === "number" && e.body.rules_version !== version) return showRules(e.body.rules_version);
    throw e;
  }
  if (standing) standing = { ...standing, rules_accepted: version, rules_ok: true, rules_accepted_at: Math.floor(Date.now() / 1000) };
  changed();
}

/** Makes sure the rules are accepted before f runs (asks if they aren't), and answers the server's sharing_rules
 *  refusal by asking and trying f once more. Throws RulesDeclined when the person chose "Not now". */
export async function withRules<T>(f: () => Promise<T>): Promise<T> {
  const st = standing ?? await loadStanding().catch(() => null);
  if (st && !st.rules_ok) await showRules(st.rules_version);
  try {
    return await f();
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "sharing_rules")) throw e;
    await showRules(typeof e.body?.rules_version === "number" ? e.body.rules_version : st?.rules_version ?? 1);
    return f();
  }
}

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

export async function report(r: { userId: string; shareId?: string; reason: ReportReason; text: string }): Promise<void> {
  try {
    await api("POST", "/api/reports", { user_id: r.userId, ...(r.shareId ? { share_id: r.shareId } : {}), reason: r.reason, text: cleanNote(r.text) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) throw new Error("You've sent many reports today. Try again tomorrow.");
    if (e instanceof ApiError && e.status === 404) throw new Error("This person isn't in an album with you any more, so they can't be reported from here.");
    throw e;
  }
}

/** Runs f; "Not now" on the rules ends it quietly (nothing to show), anything else is thrown on. */
export async function unlessDeclined(f: () => Promise<void>): Promise<void> {
  try { await f(); } catch (e) { if (!(e instanceof RulesDeclined)) throw e; }
}

/** The server's answer to an invitation of someone this account blocked. */
export const blockedInvite = (e: unknown): boolean => e instanceof ApiError && e.code === "blocked";
