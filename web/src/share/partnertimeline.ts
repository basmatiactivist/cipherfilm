// Whether this browser shows the photos of the libraries shared with this account (partner shares, docs/SHARING.md
// §18) in the account's own timeline, marked as theirs. Off by default; a choice per browser (no account data: one
// flag, kept over sign-out like the theme).
const KEY = "cf-partner-timeline";
const listeners = new Set<() => void>();
export const partnerInTimeline = (): boolean => { try { return localStorage.getItem(KEY) === "1"; } catch { return false; } };
export function setPartnerInTimeline(on: boolean) {
  try { on ? localStorage.setItem(KEY, "1") : localStorage.removeItem(KEY); } catch { /* storage off */ }
  for (const f of listeners) f();
}
export const onPartnerTimeline = (f: () => void): (() => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
