import { beforeEach, describe, expect, it, vi } from "vitest";

// the server, as far as these calls go: blocks, reports
const srv = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body?: any }[],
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
      if (method === "GET" && path === "/api/me/sharing") return { rules_ok: true, blocked: srv.blocked };
      const n = srv.next.shift();
      if (n instanceof Error) throw n;
      return n ?? null;
    },
  };
});
import { ApiError } from "../api";
import * as safety from "./safety";
import { block, cleanNote, forgetStanding, isBlocked, loadStanding, MAX_REPORT_TEXT, report, REPORT_REASONS, unblock, blockedInvite } from "./safety";

beforeEach(() => {
  srv.calls = []; srv.blocked = []; srv.next = [];
  forgetStanding();
});

describe("no sharing rules", () => {
  it("there is nothing to accept before sharing (removed after 2.16.0)", async () => {
    expect("withRules" in safety).toBe(false);
    await loadStanding();
    expect(srv.calls.some((c) => c.path === "/api/me/sharing/rules")).toBe(false);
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
