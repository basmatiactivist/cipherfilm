import { beforeEach, describe, expect, it, vi } from "vitest";

// the server, as far as these calls go: the rules standing, blocks, reports
const srv = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body?: any }[],
  rulesOk: false,
  version: 1,
  blocked: [] as { user_id: string; email: string; at: number }[],
  next: [] as any[], // answers (or errors) for the next non-GET calls, in order
}));
vi.mock("../api", async () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public body: any = null) { super(message); }
    get code(): string { return typeof this.body?.code === "string" ? this.body.code : ""; }
  }
  return {
    ApiError,
    api: async (method: string, path: string, body?: any) => {
      srv.calls.push({ method, path, body });
      if (method === "GET" && path === "/api/me/sharing") return { rules_version: srv.version, rules_accepted: srv.rulesOk ? srv.version : 0, rules_accepted_at: srv.rulesOk ? 1 : 0, rules_ok: srv.rulesOk, blocked: srv.blocked };
      if (path === "/api/me/sharing/rules") {
        if (body.version !== srv.version) throw new ApiError(409, "changed", { code: "rules_version", rules_version: srv.version });
        srv.rulesOk = true; return null;
      }
      const n = srv.next.shift();
      if (n instanceof Error) throw n;
      return n ?? null;
    },
  };
});
import { ApiError } from "../api";
import { block, cleanNote, forgetStanding, isBlocked, loadStanding, MAX_REPORT_TEXT, report, REPORT_REASONS, RulesDeclined, setRulesAsker, unblock, unlessDeclined, withRules, blockedInvite } from "./safety";
import { RULES } from "./safetyui";

const refused = () => new ApiError(403, "accept the sharing rules first", { code: "sharing_rules", rules_version: srv.version });

beforeEach(() => {
  srv.calls = []; srv.rulesOk = false; srv.version = 1; srv.blocked = []; srv.next = [];
  forgetStanding();
  setRulesAsker(null);
});

describe("the sharing rules", () => {
  it("are shown before the first share, and accepted with the version shown", async () => {
    const asked: number[] = [];
    setRulesAsker(async (v) => { asked.push(v); return true; });
    const f = vi.fn(async () => "done");
    expect(await withRules(f)).toBe("done");
    expect(asked).toEqual([1]);
    expect(srv.calls.find((c) => c.path === "/api/me/sharing/rules")?.body).toEqual({ version: 1 });
    expect(f).toHaveBeenCalledTimes(1);
    // once: the next share doesn't ask again
    await withRules(f);
    expect(asked).toEqual([1]);
  });
  it("\"Not now\" doesn't run the action, and is no error to show", async () => {
    setRulesAsker(async () => false);
    const f = vi.fn(async () => {});
    await expect(withRules(f)).rejects.toBeInstanceOf(RulesDeclined);
    expect(f).not.toHaveBeenCalled();
    await expect(unlessDeclined(() => withRules(f))).resolves.toBeUndefined();
    expect(srv.calls.some((c) => c.path === "/api/me/sharing/rules")).toBe(false);
    // without a screen to ask on, nothing runs either
    setRulesAsker(null);
    await expect(withRules(f)).rejects.toBeInstanceOf(RulesDeclined);
  });
  it("answer the server's sharing_rules refusal: shown, then the action once more", async () => {
    srv.rulesOk = true; // the tab thinks so; the server knows newer rules
    await loadStanding();
    srv.rulesOk = false; srv.version = 2;
    const asked: number[] = [];
    setRulesAsker(async (v) => { asked.push(v); return true; });
    let n = 0;
    const f = async () => { if (n++ === 0) throw refused(); return n; };
    expect(await withRules(f)).toBe(2);
    expect(asked).toEqual([2]);
    // refused again: not a loop
    const g = async () => { throw refused(); };
    await expect(withRules(g)).rejects.toBeInstanceOf(ApiError);
  });
  it("show the newer version when they changed while shown", async () => {
    const asked: number[] = [];
    setRulesAsker(async (v) => { asked.push(v); if (v === 1) srv.version = 2; return true; });
    await withRules(async () => {});
    expect(asked).toEqual([1, 2]);
    expect(srv.rulesOk).toBe(true);
  });
  it("say what the server can do and what is the person's", () => {
    const all = RULES.join(" ");
    for (const w of ["illegal", "minors", "harassment", "administrator", "turn sharing off", "reports", "responsible"]) expect(all).toContain(w);
  });
});

describe("blocking", () => {
  it("posts the person's id, and the list follows", async () => {
    srv.blocked = [{ user_id: "a".repeat(32), email: "a@example.org", at: 1 }];
    await block("a".repeat(32));
    expect(srv.calls[0]).toEqual({ method: "POST", path: "/api/me/blocks", body: { user_id: "a".repeat(32) } });
    expect(isBlocked("a".repeat(32))).toBe(true);
    srv.blocked = [];
    await unblock("a".repeat(32));
    expect(srv.calls.some((c) => c.method === "DELETE" && c.path === `/api/me/blocks/${"a".repeat(32)}`)).toBe(true);
    expect(isBlocked("a".repeat(32))).toBe(false);
  });
  it("an invitation to someone blocked is told apart", () => {
    expect(blockedInvite(new ApiError(409, "x", { code: "blocked" }))).toBe(true);
    expect(blockedInvite(new ApiError(409, "x", { code: "roster_seq" }))).toBe(false);
  });
});

describe("reports", () => {
  it("carry only the accounts, the album, the reason and the note", async () => {
    await report({ userId: "b".repeat(32), shareId: "c".repeat(32), reason: "harassment", text: "  hello\r\nthere\u0007 " });
    expect(srv.calls[0]).toEqual({ method: "POST", path: "/api/reports", body: { user_id: "b".repeat(32), share_id: "c".repeat(32), reason: "harassment", text: "hello\nthere" } });
    await report({ userId: "b".repeat(32), reason: "spam", text: "" });
    expect(srv.calls[1].body).toEqual({ user_id: "b".repeat(32), reason: "spam", text: "" });
  });
  it("say so when there were too many today", async () => {
    srv.next.push(new ApiError(429, "too many"));
    await expect(report({ userId: "b".repeat(32), reason: "spam", text: "" })).rejects.toThrow(/many reports today/);
  });
  it("notes are cut at 500 characters, counted as the server counts", () => {
    expect(Array.from(cleanNote("ü".repeat(600))).length).toBe(MAX_REPORT_TEXT);
    expect(cleanNote("a\tb")).toBe("a b");
    expect(cleanNote("a\u2028b")).toBe("a b");
  });
  it("the reasons, child safety first", () => {
    expect(REPORT_REASONS.map((r) => r.id)).toEqual(["child_safety", "illegal", "harassment", "spam", "other"]);
  });
});
