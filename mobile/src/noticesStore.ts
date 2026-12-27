// The notices this phone shows (notices.ts): loaded after unlocking and whenever the live stream says "notices".
// Dismissing one tells the server, which takes a sign-in notice down on every device (a two-step change or a new
// recovery key only for this one); it is gone here at once, and stays gone even
// if that request fails (it is tried again at the next load). Which ones were read is this phone's own: what the
// notifications list showed, per account (notices.ts ReadMark; the bell's badge counts the others).
import { useSyncExternalStore } from "react";
import { api, server } from "./api";
import { scheduleBackground } from "./backup";
import { dismissedInApp, shownInApp } from "./noticeCheck";
import { isUnread, markedWith, NO_MARK, parseMark, storedMark, type Notice, type ReadMark, visibleNotices } from "./notices";
import * as SecureStore from "expo-secure-store";
import { onWipe, session } from "./session";

let list: Notice[] = [];
let dismissed = new Set<number>();
const subs = new Set<() => void>();
let read: { userId: string; mark: ReadMark } = { userId: "", mark: NO_MARK };
const notify = () => subs.forEach((f) => f());
const set = (l: Notice[]) => { list = l; notify(); };
const readKey = (userId: string) => `notices_read_${userId}`;
const sub = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const useNotices = () => useSyncExternalStore(sub, () => list);
/** What the list showed on this phone. */
export const useReadMark = () => useSyncExternalStore(sub, () => read.mark);

async function loadRead(): Promise<void> {
  const userId = session().me?.user.id ?? "";
  if (!userId || read.userId === userId) return;
  const v = await SecureStore.getItemAsync(readKey(userId)).catch(() => null);
  read = { userId, mark: parseMark(v) };
  notify();
}

/** The list was opened: everything in it is read. */
export function markAllRead(): void {
  const userId = session().me?.user.id ?? "";
  if (!userId || !list.some((n) => isUnread(n, read.mark))) return;
  const mark = markedWith(read.mark, list);
  read = { userId, mark };
  notify();
  SecureStore.setItemAsync(readKey(userId), storedMark(mark)).catch(() => {});
}

export async function refreshNotices(): Promise<void> {
  await loadRead();
  const answer = await api("GET", "/api/me/notices");
  // a dismissal the server didn't get yet: once more
  const listed = visibleNotices(answer, new Set());
  for (const n of listed) if (dismissed.has(n.id)) api("POST", `/api/me/notices/${n.id}/dismiss`).catch(() => {});
  const shown = visibleNotices(answer, dismissed);
  set(shown);
  // shown here: no notification for them later (noticeCheck.ts); the first time after signing in, the background
  // task starts checking for new ones
  shownInApp(listed, server()).then((first) => { if (first) scheduleBackground().catch(() => {}); }, () => {});
}

export async function dismissNotice(id: number): Promise<void> {
  dismissed = new Set(dismissed).add(id);
  set(list.filter((n) => n.id !== id));
  dismissedInApp(id);
  await api("POST", `/api/me/notices/${id}/dismiss`).catch(() => {});
}

// another account or a sign-out: nothing of the old one stays
onWipe((how) => {
  if (how !== "ended") return;
  if (read.userId) SecureStore.deleteItemAsync(readKey(read.userId)).catch(() => {});
  dismissed = new Set(); read = { userId: "", mark: NO_MARK }; set([]);
});
