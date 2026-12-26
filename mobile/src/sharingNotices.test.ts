import { describe, expect, it, vi } from "vitest";

// Sharing's notices (docs/SHARING.md section 6.3) and how its photos leave the app: the notifications never carry an
// e-mail or an album name (the lock screen and anything reading notifications would get them), the list behind the bell
// names the person; a shared photo whose original was withheld leaves as the preview members see.
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: {} }));
vi.mock("./api", () => ({ getBytes: async () => new Uint8Array(0) }));
vi.mock("./session", () => ({ onWipe: () => {}, session: () => ({ masterKey: new Uint8Array(32) }) }));
vi.mock("./autolock", () => ({ away: (f: () => Promise<unknown>) => f() }));
vi.mock("expo-file-system", () => ({ Directory: class {}, File: class {}, Paths: {} }));

import { setLang } from "./i18n";
import { noticeOpens, noticeText, visibleNotices } from "./notices";
import { alertText } from "./noticeAlerts";
import { leaving } from "./outbox";
import { itemBase } from "./itemPath";
import type { Item } from "./library";

const ACTOR = "anna@example.test";

describe("sharing notices", () => {
  it("are kept with their actor (control and direction marks dropped), and lead to Albums", () => {
    const list = visibleNotices({ notices: [
      { id: 1, kind: "share_invited", at: 10, actor: "anna\u202e@example.test" },
      { id: 2, kind: "share_removed", at: 11 },
      { id: 3, kind: "share_unknown", at: 12, actor: ACTOR },
    ] }, new Set());
    expect(list.map((n) => [n.id, n.actor])).toEqual([[2, undefined], [1, ACTOR]]);
    expect(noticeOpens("share_invited")).toBe("albums");
    expect(noticeOpens("share_removed")).toBeNull();
  });

  it("name the person in the app, but never in a notification", () => {
    setLang("en");
    for (const kind of ["share_invited", "share_joined", "share_left", "share_removed"] as const) {
      const n = { id: 1, kind, device: "", at: 1_800_000_000, actor: ACTOR };
      if (kind !== "share_removed") expect(noticeText(n)).toContain(ACTOR);
      const a = alertText(n);
      for (const part of [a.title, a.text, a.publicTitle]) expect(part).not.toContain("@");
    }
    setLang("de");
    expect(alertText({ id: 1, kind: "share_invited", device: "", at: 1, actor: ACTOR }).text).not.toContain("@");
    setLang("en");
  });
});

describe("a shared photo leaving the app", () => {
  const shared = (orig: boolean, own: boolean): Item => ({
    id: "1".repeat(32), kind: "image", size: 10, segment_count: 1, created_at: 1, has_thumb: true, has_preview: true,
    share: { id: "a".repeat(32), orig, own, addedBy: "", addedAt: 0, metaEnc: "" },
  });
  it("is the preview where the original was withheld (even when the original is asked for), else the original", () => {
    expect(leaving(shared(false, false))).toBe("preview");
    expect(leaving(shared(false, false), true)).toBe("preview");
    expect(leaving(shared(true, false))).toBe("original");
    expect(leaving(shared(false, true))).toBe("original"); // one's own photo
  });
  it("is fetched through the share, with checked ids", () => {
    expect(itemBase(shared(true, false))).toBe(`/api/shares/${"a".repeat(32)}/items/${"1".repeat(32)}`);
    expect(itemBase({ id: "1".repeat(32) })).toBe(`/api/items/${"1".repeat(32)}`);
    expect(() => itemBase({ id: "../x", share: { id: "a".repeat(32) } })).toThrow();
  });
});
