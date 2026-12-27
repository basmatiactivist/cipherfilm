import { describe, expect, it } from "vitest";
import { ChangeEnded, KeyNotKept, passwordCommit, passwordProblem, recoveryNote, type ChangeBody, type ChangeIO } from "./passwordChange";

// Changing the password on the phone: the password and the new recovery key go in one request, sent only by commit();
// a lost answer is found by the server's settings (never sent again with the old password); a change made elsewhere
// meanwhile ends it; an older server that kept the old key is said so; a refused second step can be tried again.
const kdf = (salt: string) => ({ alg: "argon2id13", v: 1, ops: 3, mem: 64 << 20, salt }) as any;
const body: ChangeBody = {
  current_auth: "OLD", new_auth: "NEW", new_kdf: kdf("new"), new_wrapped_master_pw: "WPW",
  new_wrapped_master_recovery: "WREC", new_recovery_verifier: "RV",
};
class Failed extends Error { constructor(public status: number, m: string, public code = "") { super(m); } }

function io(answers: (() => any)[], server = { kdf: kdf("old"), wrapped_master_pw: "OLDW" }) {
  const sent: any[] = [];
  const settled: [string, string][] = [];
  const x: ChangeIO = {
    post: async (b) => { sent.push(b); const a = answers.shift(); if (!a) throw new Error("no answer"); return a(); },
    current: async () => server,
    settled: (k, w) => { settled.push([k.salt, w]); },
  };
  return { x, sent, settled, server };
}

describe("password change with a new recovery key", () => {
  it("sends the password and the new recovery key together, with the second step, and takes the new settings", async () => {
    const t = io([() => ({ ok: true, recovery_key_replaced: true })]);
    await passwordCommit(t.x, body)({ code: " 123456 " });
    expect(t.sent).toEqual([{ ...body, code: "123456" }]);
    expect(t.settled).toEqual([["new", "WPW"]]);
  });

  it("an older server that kept the old recovery key: said so, also when pressed again, and never sent twice", async () => {
    const t = io([() => ({ ok: true })]);
    const commit = passwordCommit(t.x, body);
    await expect(commit()).rejects.toBeInstanceOf(KeyNotKept);
    await expect(commit()).rejects.toBeInstanceOf(KeyNotKept);
    expect(t.sent).toHaveLength(1);
    expect(t.settled).toEqual([["new", "WPW"]]); // the password did change
  });

  it("changed on another device meanwhile (409, or the proof no longer fits): start over with the current settings", async () => {
    for (const e of [new Failed(409, "your password was changed on another device"), new Failed(403, "wrong password")]) {
      const t = io([() => { throw e; }]);
      await expect(passwordCommit(t.x, body)()).rejects.toBeInstanceOf(ChangeEnded);
      expect(t.settled).toEqual([["old", "OLDW"]]);
    }
  });

  it("a wrong code is refused as it is, nothing settled, and the same change can be sent again", async () => {
    const t = io([() => { throw new Failed(403, "wrong code", "wrong_code"); }, () => ({ recovery_key_replaced: true })]);
    const commit = passwordCommit(t.x, body);
    await expect(commit({ code: "000000" })).rejects.toMatchObject({ code: "wrong_code" });
    expect(t.settled).toEqual([]);
    await commit({ code: "123456" });
    expect(t.sent.map((b) => b.code)).toEqual(["000000", "123456"]);
    expect(t.sent[1].new_recovery_verifier).toBe("RV"); // the same key as shown
  });

  it("a lost answer: done when the server has this change's settings, without sending again", async () => {
    const t = io([() => { throw new Failed(0, "offline"); }], { kdf: kdf("new"), wrapped_master_pw: "WPW" });
    const commit = passwordCommit(t.x, body);
    await commit();
    await commit();
    expect(t.sent).toHaveLength(1);
    expect(t.settled).toEqual([["new", "WPW"]]);
  });

  it("a server error that stored nothing: the error, and the phone keeps the server's current settings", async () => {
    const t = io([() => { throw new Failed(500, "server error"); }]);
    await expect(passwordCommit(t.x, body)()).rejects.toMatchObject({ status: 500 });
    expect(t.settled).toEqual([["old", "OLDW"]]);
  });

  it("checks the new password and words the key as a note", () => {
    expect(passwordProblem("short", "short")).toMatch(/at least 10/);
    expect(passwordProblem("long enough pw", "long enough pW")).toMatch(/don't match/);
    expect(passwordProblem("long enough pw", "long enough pw")).toBe("");
    const note = recoveryNote("a@x.org", ["abandon", "ability"]);
    expect(note).toContain("a@x.org");
    expect(note).toContain("1. abandon\n2. ability");
  });
});
