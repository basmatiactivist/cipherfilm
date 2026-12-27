import { afterEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ dismissed: [] as string[], list: [] as unknown[] }));
vi.mock("./api", () => ({
  api: async (method: string, path: string) => {
    if (method === "GET" && path === "/api/me/notices") return { notices: sent.list };
    if (method === "POST") { sent.dismissed.push(path); return { ok: true }; }
    throw new Error(path);
  },
}));
import { loadNotices, markRead, newestId, type Notice, noticeAction, noticeText, readUpTo, unreadCount, usable } from "./notices";

describe("notices", () => {
  it("keeps known kinds only, newest first, without the dismissed", () => {
    const raw = { notices: [
      { id: 1, kind: "sign_in", device: "Pixel 8 (Android app)", at: 100 },
      { id: 2, kind: "2fa_reset", device: "", at: 300 },
      { id: 3, kind: "something_new", device: "", at: 400 },
      { id: 6, kind: "password_used", device: "", at: 250 },
      { id: 4, kind: "sign_in", at: 200 },
      { id: 9, kind: "passkey_added", device: "Firefox on Linux", at: 260 },
      { id: "5", kind: "sign_in", at: 500 },
      null,
    ] };
    expect(usable(raw).map((n) => n.id)).toEqual([2, 9, 6, 4, 1]);
    expect(usable(raw, new Set([2])).map((n) => n.id)).toEqual([9, 6, 4, 1]);
    expect(usable(raw)[3].device).toBe("");
    expect(usable({})).toEqual([]);
    expect(usable(null)).toEqual([]);
  });
  it("says what happened", () => {
    expect(noticeText({ id: 1, kind: "sign_in", device: "Firefox on Windows", at: 1_700_000_000 })).toMatch(/^New sign-in: Firefox on Windows, .+\. Not you\?$/);
    expect(noticeText({ id: 1, kind: "sign_in", device: "", at: 1_700_000_000 })).toContain("an unknown device");
    expect(noticeText({ id: 2, kind: "2fa_reset", device: "", at: 1_700_000_000 })).toMatch(/^An administrator turned off two-step sign-in/);
    expect(noticeText({ id: 3, kind: "password_used", device: "", at: 1_700_000_000 })).toMatch(/^Your password was used to start a sign-in that wasn't finished \(.+\)\. Not you\?$/);
  });
  it("says what changed in two-step sign-in, and where", () => {
    const t = (kind: string, device = "Pixel 8 (Android app)") => noticeText({ id: 1, kind: kind as Notice["kind"], device, at: 1_700_000_000 });
    expect(t("totp_added")).toMatch(/^An authenticator app was added to two-step sign-in on Pixel 8 \(Android app\), .+\. Not you\?$/);
    expect(t("totp_removed")).toMatch(/^The authenticator app was removed from two-step sign-in on Pixel 8 \(Android app\), .+\. Not you\?$/);
    expect(t("passkey_added")).toMatch(/^A passkey was added to two-step sign-in on Pixel 8/);
    expect(t("passkey_removed")).toMatch(/^A passkey was removed from two-step sign-in on Pixel 8/);
    expect(t("recovery_codes")).toMatch(/^New recovery codes were made on Pixel 8 \(Android app\), .+; the old ones no longer work\. Not you\?$/);
    expect(t("2fa_off")).toMatch(/^Two-step sign-in was turned off on Pixel 8 \(Android app\), .+\. Not you\?$/);
    expect(t("2fa_off", "")).toMatch(/^Two-step sign-in was turned off on an unknown device, /);
    for (const kind of ["totp_added", "totp_removed", "passkey_added", "passkey_removed", "recovery_codes", "2fa_off"]) {
      expect(usable({ notices: [{ id: 1, kind, device: "x", at: 1 }] })).toHaveLength(1);
      // the passkeys are all under Account › Passkeys
      expect(noticeAction({ id: 1, kind: kind as Notice["kind"], device: "", at: 1 })).toEqual(kind.startsWith("passkey_") ? { open: "passkeys", label: "Review passkeys" } : { open: "2fa", label: "Review two-step sign-in" });
    }
  });
  it("links to what can be done about it", () => {
    expect(noticeAction({ id: 1, kind: "sign_in", device: "", at: 1 })).toEqual({ open: "devices", label: "Review devices" });
    expect(noticeAction({ id: 2, kind: "2fa_reset", device: "", at: 1 })).toEqual({ open: "2fa", label: "Open Account" });
    expect(noticeAction({ id: 3, kind: "password_used", device: "", at: 1 })).toEqual({ open: "password", label: "Change your password" });
    expect(noticeAction({ id: 4, kind: "passkey_unlock", device: "", at: 1 })).toEqual({ open: "passkeys", label: "Review passkeys" });
  });
  it("tells of a new recovery key made on another device", () => {
    const n = { id: 4, kind: "recovery_key" as const, device: "Pixel 8 (Android app)", at: 1_700_000_000 };
    expect(usable({ notices: [n] })).toHaveLength(1);
    expect(noticeText(n)).toMatch(/^A new recovery key was made on Pixel 8 \(Android app\), .+; the old one no longer works\. Not you\?$/);
    expect(noticeAction(n)).toEqual({ open: "recovery", label: "Open recovery key" });
  });
  it("sends a dismissal again that didn't reach the server", async () => {
    sent.list = [{ id: 7, kind: "sign_in", device: "x", at: 1 }, { id: 8, kind: "sign_in", device: "y", at: 2 }];
    const shown = await loadNotices(new Set([7]));
    expect(shown.map((n) => n.id)).toEqual([8]);
    expect(sent.dismissed).toEqual(["/api/me/notices/7/dismiss"]);
  });
});

describe("unread notices", () => {
  const n = (id: number): Notice => ({ id, kind: "sign_in", device: "", at: id });
  const store = new Map<string, string>();
  const g = globalThis as any;
  afterEach(() => { delete g.localStorage; store.clear(); });
  const withStorage = () => { g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } }; };

  it("counts the ones newer than the newest already shown", () => {
    const list = [n(9), n(7), n(4)];
    expect(unreadCount(list, 0)).toBe(3);
    expect(unreadCount(list, 7)).toBe(1);
    expect(unreadCount(list, 9)).toBe(0);
    expect(unreadCount([], 3)).toBe(0);
    expect(newestId(list)).toBe(9);
    expect(newestId([])).toBe(0);
  });
  it("remembers per account, and never goes back", () => {
    withStorage();
    expect(readUpTo("a")).toBe(0);
    markRead("a", 7);
    expect(readUpTo("a")).toBe(7);
    expect(readUpTo("b")).toBe(0);
    markRead("a", 3);
    expect(readUpTo("a")).toBe(7);
    markRead("a", 0);
    expect(readUpTo("a")).toBe(7);
    store.set("cf-notices-read:a", "junk");
    expect(readUpTo("a")).toBe(0);
  });
  it("works without storage: everything counts as unread, nothing throws", () => {
    g.localStorage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readUpTo("a")).toBe(0);
    expect(() => markRead("a", 5)).not.toThrow();
    delete g.localStorage;
    expect(readUpTo("a")).toBe(0);
    expect(() => markRead("a", 5)).not.toThrow();
  });
});
