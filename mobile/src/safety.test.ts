import { beforeEach, describe, expect, it, vi } from "vitest";

// Safety around sharing (server/safety.go): the sharing rules asked for once before an action that needs them (and
// again on a 403 sharing_rules, retrying once), "Not now" cancelling the action, blocking, and reports with their
// reason and a cleaned note. The server is a stand-in that records what was sent.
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
import { block, cleanReportText, notAccepted, reasonLabel, report, REPORT_REASONS, resetRules, rulesLines, setRulesAsker, unblock, withRules, loadSharing } from "./safety";
import { setLang } from "./i18n";

const A = "a".repeat(32);
const S = "b".repeat(32);
const sharing = (ok: boolean, version = 1) => ({ rules_version: version, rules_accepted: ok ? version : 0, rules_accepted_at: 0, rules_ok: ok, blocked: [] });
const rulesError = (version = 1) => new (ApiError as any)(403, "Accept the sharing rules first.", "", "sharing_rules", { code: "sharing_rules", rules_version: version });

beforeEach(() => { calls.length = 0; resetRules(); setRulesAsker(null); answer = () => null; setLang("en"); });

describe("the sharing rules", () => {
  it("are shown before the first action and accepted with the version shown; then not asked again", async () => {
    answer = (m, p) => (m === "GET" && p === "/api/me/sharing" ? sharing(false, 3) : null);
    const asked: number[] = [];
    setRulesAsker(async (v) => { asked.push(v); return true; });
    let ran = 0;
    expect(await withRules(async () => { ran++; return "done"; })).toBe("done");
    expect(asked).toEqual([3]);
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([["GET", "/api/me/sharing", undefined], ["POST", "/api/me/sharing/rules", { version: 3 }]]);
    calls.length = 0;
    await withRules(async () => { ran++; });
    expect(ran).toBe(2);
    expect(asked).toEqual([3]); // accepted in this session: no second question, no second check
    expect(calls).toEqual([]);
  });

  it("aren't shown when the account accepted them already", async () => {
    answer = () => sharing(true);
    const ask = vi.fn(async () => true);
    setRulesAsker(ask);
    await withRules(async () => {});
    expect(ask).not.toHaveBeenCalled();
    expect(calls.map((c) => c.path)).toEqual(["/api/me/sharing"]);
  });

  it("\"Not now\" cancels the action: it never runs, nothing is accepted", async () => {
    answer = () => sharing(false);
    setRulesAsker(async () => false);
    const action = vi.fn(async () => {});
    const e = await withRules(action).catch((x) => x);
    expect(notAccepted(e)).toBe(true);
    expect(action).not.toHaveBeenCalled();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("without the rules screen mounted, nothing that needs them runs", async () => {
    answer = () => sharing(false);
    const action = vi.fn(async () => {});
    expect(notAccepted(await withRules(action).catch((x) => x))).toBe(true);
    expect(action).not.toHaveBeenCalled();
  });

  it("a 403 sharing_rules shows them and tries the action once more after accepting", async () => {
    answer = () => sharing(true, 1); // the check said fine (accepted elsewhere, then a new version)
    const asked: number[] = [];
    setRulesAsker(async (v) => { asked.push(v); return true; });
    let n = 0;
    const r = await withRules(async () => { n++; if (n === 1) throw rulesError(2); return n; });
    expect(r).toBe(2);
    expect(asked).toEqual([2]);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ version: 2 }]);
  });

  it("retries only once: a second 403 is the action's error", async () => {
    answer = () => sharing(true);
    setRulesAsker(async () => true);
    let n = 0;
    const e = await withRules(async () => { n++; throw rulesError(); }).catch((x) => x);
    expect(n).toBe(2);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("sharing_rules");
  });

  it("a 403 answered with \"Not now\" doesn't retry", async () => {
    answer = () => sharing(true);
    setRulesAsker(async () => false);
    let n = 0;
    const e = await withRules(async () => { n++; throw rulesError(); }).catch((x) => x);
    expect(n).toBe(1);
    expect(notAccepted(e)).toBe(true);
  });

  it("rules changed while shown (409 rules_version): the new version is shown and accepted", async () => {
    let posts = 0;
    answer = (m, p) => {
      if (m === "GET") return sharing(false, posts ? 5 : 4);
      if (p === "/api/me/sharing/rules" && posts++ === 0) throw new (ApiError as any)(409, "x", "", "rules_version", { code: "rules_version", rules_version: 5 });
      return null;
    };
    const asked: number[] = [];
    setRulesAsker(async (v) => { asked.push(v); return true; });
    await withRules(async () => {});
    expect(asked).toEqual([4, 5]);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ version: 4 }, { version: 5 }]);
  });

  it("other errors of the action pass through untouched", async () => {
    answer = () => sharing(true);
    const boom = new (ApiError as any)(409, "blocked", "", "blocked");
    expect(await withRules(async () => { throw boom; }).catch((x) => x)).toBe(boom);
  });

  it("are five short lines, in German too", () => {
    expect(rulesLines()).toHaveLength(5);
    setLang("de");
    expect(rulesLines()[1]).toBe("Niemals Inhalte, die Minderjährige sexualisieren.");
    setLang("en");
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
    answer = () => ({ ...sharing(true), blocked: [{ user_id: A, email: "anna@example.test", at: 7 }, { user_id: "nope", email: "x", at: 1 }] });
    const st = await loadSharing();
    expect(st.rulesOk).toBe(true);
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
