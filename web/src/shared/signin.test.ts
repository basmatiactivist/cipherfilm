import { describe, expect, it, vi } from "vitest";
import { codeProblem, methods, pendingToken, postLogin, saneKdf, type SigninApi } from "./signin";
import type { KdfParams } from "../crypto/kdf";

// The parts of signing in both apps share (web auth/signin.ts, the phone's session.ts and twoStep.ts).
const MiB = 1024 * 1024;
const good: KdfParams = { alg: "argon2id13", v: 1, ops: 3, mem: 128 * MiB, salt: "AAAAAAAAAAAAAAAAAAAAAA" };

describe("password settings from the server", () => {
  it("runs only Argon2id version 1 in the server's range, with a 16-byte salt", () => {
    expect(saneKdf(good)).toBe(true);
    for (const bad of [
      { alg: "argon2i13" }, { v: 2 }, { ops: 1 }, { ops: 11 }, { ops: 3.5 }, { mem: 16 * MiB }, { mem: 2048 * MiB }, { mem: 64 * MiB + 0.5 },
      { salt: "AAAA" }, { salt: "A".repeat(23) }, { salt: "AAAAAAAAAAAAAAAAAAAA==" }, { salt: 5 },
    ]) expect(saneKdf({ ...good, ...bad } as KdfParams), JSON.stringify(bad)).toBe(false);
    expect(saneKdf(null as never)).toBe(false);
  });
});

describe("the answers to the password step", () => {
  const f = (status: number, code: string, body: unknown = null) => ({ status, code, body });
  it("a pending token only with a code required", () => {
    expect(pendingToken(f(401, "two_factor_required", { pending: "p" }))).toBe("p");
    for (const e of [f(401, "two_factor_required", { pending: "" }), f(403, "two_factor_required", { pending: "p" }), f(401, "x", { pending: "p" }), null]) expect(pendingToken(e)).toBeNull();
  });
  it("a wrong code at 401 (or where the app says so), an expired sign-in at 401 only", () => {
    expect(codeProblem(f(401, "wrong_passkey"))).toBe("wrong");
    expect(codeProblem(f(403, "wrong_code"))).toBe("other");
    expect(codeProblem(f(403, "wrong_code"), [403])).toBe("wrong");
    expect(codeProblem(f(0, "wrong_code"), [403])).toBe("other");
    expect(codeProblem(f(401, "two_factor_expired"))).toBe("expired");
    expect(codeProblem(f(403, "two_factor_expired"), [403])).toBe("other");
  });
  it("the second steps, a code when an older server says nothing", () => {
    expect(methods(f(401, "", { totp: false, passkey: true }))).toEqual({ totp: false, passkey: true });
    expect(methods(f(401, "", {}))).toEqual({ totp: true, passkey: false });
    expect(methods(null)).toEqual({ totp: true, passkey: false });
  });
});

describe("the sign-in request", () => {
  const raise = { body: { new_kdf: good, new_auth: "n" }, kek: new Uint8Array(32) };
  const send = (fail: (body: Record<string, unknown>) => number | null) => {
    const bodies: Record<string, unknown>[] = [];
    const a: SigninApi = {
      api: vi.fn(async (_m: string, _p: string, body?: unknown) => {
        bodies.push(body as Record<string, unknown>);
        const st = fail(body as Record<string, unknown>);
        if (st) throw Object.assign(new Error("x"), { status: st });
        return { ok: true } as never;
      }),
      setCsrf: () => {}, status: (e) => (e as { status?: number }).status ?? null,
    };
    return { a, bodies };
  };
  it("sends the raise, and once more without it where an older server refuses it", async () => {
    const s = send((b) => ("new_auth" in b ? 400 : null));
    await postLogin(s.a, "a@x.org", "auth", raise, "tok");
    expect(s.bodies).toEqual([{ email: "a@x.org", auth: "auth", sso: "tok", new_kdf: good, new_auth: "n" }, { email: "a@x.org", auth: "auth", sso: "tok" }]);
  });
  it("tries once only for any other failure, or without a raise", async () => {
    const s = send(() => 401);
    await expect(postLogin(s.a, "a@x.org", "auth", raise)).rejects.toThrow();
    const t = send(() => 400);
    await expect(postLogin(t.a, "a@x.org", "auth", null)).rejects.toThrow();
    expect([s.bodies.length, t.bodies.length]).toEqual([1, 1]);
  });
});
