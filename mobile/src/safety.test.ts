import { beforeEach, describe, expect, it, vi } from "vitest";

// Safety around sharing (server/safety.go): no sharing rules to accept (removed after 2.16.0), blocking, and reports with
// their reason and a cleaned note. The server is a stand-in that records what was sent.
const calls: { method: string; path: string; body?: unknown }[] = [];
let answer: (method: string, path: string, body?: unknown) => unknown = () => null;
vi.mock("./api", () => {
  class ApiError extends Error {
    constructor(public status: number, message: string, public detail = "", public code = "", public body: unknown = null) { super(message); }
  }
  return {
    ApiError,
    api: async (method: string, path: string, body?: unknown) => { calls.push({ method, path, body }); return answer(method, path, body); },
  };
});
vi.mock("./session", () => ({ onWipe: () => {} }));

import { ApiError } from "./api";
import * as safety from "./safety";
import { block, cleanReportText, reasonLabel, report, REPORT_REASONS, unblock, loadSharing } from "./safety";
import { setLang } from "./i18n";

const A = "a".repeat(32);
const S = "b".repeat(32);
const sharing = () => ({ rules_ok: true, blocked: [] });

beforeEach(() => { calls.length = 0; answer = () => null; setLang("en"); });

describe("no sharing rules", () => {
  it("nothing asks for them and nothing posts them", async () => {
    for (const k of ["withRules", "setRulesAsker", "rulesLines", "notAccepted"]) expect(k in safety).toBe(false);
    answer = () => sharing();
    await loadSharing();
    expect(calls.some((c) => c.path === "/api/me/sharing/rules")).toBe(false);
  });
});

describe("blocking", () => {
  it("posts and deletes by user id, never anything else in the path", async () => {
    await block(A);
    await unblock(A);
    expect(calls).toEqual([{ method: "POST", path: "/api/me/blocks", body: { user_id: A } }, { method: "DELETE", path: `/api/me/blocks/${A}`, body: undefined }]);
    await expect(unblock("../admin")).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  it("lists the blocked people from Account › Sharing's answer", async () => {
    answer = () => ({ ...sharing(), blocked: [{ user_id: A, email: "anna@example.test", at: 7 }, { user_id: "nope", email: "x", at: 1 }] });
    const st = await loadSharing();
    expect(st.blocked).toEqual([{ userId: A, email: "anna@example.test", at: 7 }]);
  });
});

describe("reports", () => {
  it("send the person, the album, the reason and the cleaned note", async () => {
    await report({ userId: A, shareId: S, reason: "harassment", text: "  line one\r\nline two\u0007  " });
    expect(calls).toEqual([{ method: "POST", path: "/api/reports", body: { user_id: A, share_id: S, reason: "harassment", text: "line one\nline two" } }]);
  });

  it("leave out an empty note and a missing album", async () => {
    await report({ userId: A, reason: "spam", text: "   " });
    expect(calls[0].body).toEqual({ user_id: A, reason: "spam" });
  });

  it("about a comment carry its id with the album (the text stays encrypted); never a comment without its album", async () => {
    const C = "e".repeat(32);
    await report({ userId: A, shareId: S, commentId: C, reason: "harassment" });
    expect(calls).toEqual([{ method: "POST", path: "/api/reports", body: { user_id: A, share_id: S, comment_id: C, reason: "harassment" } }]);
    await expect(report({ userId: A, commentId: C, reason: "spam" })).rejects.toThrow();
    await expect(report({ userId: A, shareId: S, commentId: "../x", reason: "spam" })).rejects.toThrow();
    expect(calls.length).toBe(1);
  });

  it("need one of the five reasons", async () => {
    expect(REPORT_REASONS).toEqual(["child_safety", "illegal", "harassment", "spam", "other"]);
    expect(REPORT_REASONS.map(reasonLabel)).toEqual(["Sexualises minors", "Abusive or illegal content", "Harassment", "Spam", "Something else"]);
    await expect(report({ userId: A, reason: "rude" as any })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("say so in plain words at the daily limit (429)", async () => {
    answer = () => { throw new (ApiError as any)(429, "Too many reports today, try again tomorrow."); };
    await expect(report({ userId: A, reason: "other" })).rejects.toThrow("You've sent many reports today. Try again tomorrow.");
  });

  it("notes are capped at 500 characters (as the server counts them) and keep their line breaks", () => {
    expect(cleanReportText("x".repeat(600))).toHaveLength(500);
    const emoji = "😀".repeat(501);
    expect(Array.from(cleanReportText(emoji))).toHaveLength(500);
    expect(cleanReportText("a\u2028b\tc\u0000d\n\ne")).toBe("a\nbcd\n\ne");
    expect(cleanReportText(" \n hi \n ")).toBe("hi");
  });
});
