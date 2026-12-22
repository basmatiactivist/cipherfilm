import { beforeEach, describe, expect, it, vi } from "vitest";

// Resetting the password with the recovery key on an account with two-step sign-in: finishing needs a code or a
// passkey as well. A stand-in server and key material, as in auth2fa.test.ts.
const server = vi.hoisted(() => ({
  calls: [] as { path: string; body: any }[],
  twoFactor: true,
  answer: null as null | (() => never),
  done: false,
  lose: false,
}));

vi.mock("./api", async () => {
  const real = await vi.importActual<typeof import("./api")>("./api");
  return {
    ApiError: real.ApiError,
    setCsrf: () => {},
    dropRequests: () => {},
    api: async (method: string, path: string, body: any) => {
      server.calls.push({ path, body });
      if (path === "/api/auth/recover/start") {
        if (body.recovery_auth !== "proof:old words" && !(server.done && body.recovery_auth === "proof:new1")) throw new real.ApiError(401, "Wrong.", {});
        return { ticket: "t1", wrapped_master_recovery: "w", two_factor: server.twoFactor, totp: true, passkey: true };
      }
      if (path === "/api/auth/recover/passkey") {
        if (body.ticket !== "t1") throw new real.ApiError(403, "Gone.", { code: "recovery_expired" });
        if (server.answer) server.answer();
        return { options: { challenge: "c1" } };
      }
      if (path === "/api/auth/recover/finish") {
        if (server.answer) server.answer();
        if (server.twoFactor) {
          if (!body.code && !body.passkey) throw new real.ApiError(403, "Two-step.", { code: "second_step_required", totp: true, passkey: true });
          if (body.passkey ? body.passkey.answered !== "c1" : body.code !== "123456") throw new real.ApiError(403, "No.", { code: body.passkey ? "wrong_passkey" : "wrong_code" });
        }
        server.done = true;
        if (server.lose) throw new TypeError("network");
        return { ok: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
});
vi.mock("./crypto/account", () => ({
  normEmail: (e: string) => e.trim().toLowerCase(),
  recoveryProof: async (_s: unknown, words: string) => ({ recovery_auth: `proof:${words}`, recWrap: new Uint8Array([1]) }),
  unlockWithRecovery: () => new Uint8Array([5]),
  finishRecovery: async () => ({ recoveryWords: ["new1"], body: { new_auth: "na", new_wrapped_master_pw: "np" } }),
}));
vi.mock("./cache", () => ({ clearCaches: () => {} }));
vi.mock("./passkeys", () => ({ getPasskey: async (o: { challenge: string }) => ({ id: "k", answered: o.challenge }) }));
vi.mock("./player", () => ({ clearPlayer: () => {} }));
vi.mock("./items", () => ({ clearUploadMemory: () => {}, forgetDecrypted: () => {}, forgetVersions: () => {} }));

const finishes = () => server.calls.filter((c) => c.path === "/api/auth/recover/finish");
const starts = () => server.calls.filter((c) => c.path === "/api/auth/recover/start");

describe("recovery with two-step sign-in", () => {
  beforeEach(() => { server.calls = []; server.twoFactor = true; server.answer = null; server.done = false; server.lose = false; vi.resetModules(); });

  it("tells which second steps the account has, and finishes only with one", async () => {
    const auth = await import("./auth");
    const tf = await import("./twofactor");
    const h = await auth.recoverStart("A@x.org", "old words");
    expect(h).toMatchObject({ twoFactor: true, totp: true, passkey: true });
    const k = await auth.recoverFinish(h, "pw");
    expect(k.step).toMatchObject({ on: true, totp: true, passkey: true });
    const none = await k.commit().catch((e) => e);
    expect(tf.needsStep(none)).toBe(true); // the screen asks for the step
    const wrong = await k.commit({ code: "000000" }).catch((e) => e);
    expect((tf.stepError(wrong) as Error).message).toMatch(/code isn't right/);
    await k.commit({ code: " 123456 " });
    expect(server.done).toBe(true);
    // every try sends the same ticket and new keys, with the step given
    expect(finishes().map((c) => c.body.code)).toEqual([undefined, "000000", "123456"]);
    expect(finishes().every((c) => c.body.ticket === "t1" && c.body.new_auth === "na")).toBe(true);
    expect(starts()).toHaveLength(1); // a refused step is never "checked" by starting another recovery
  });

  it("a passkey answers the ticket's own challenge", async () => {
    const auth = await import("./auth");
    const pk = await import("./passkeys");
    const k = await auth.recoverFinish(await auth.recoverStart("a@x.org", "old words"), "pw");
    await k.commit({ passkey: await pk.getPasskey(await k.step!.challenge()) });
    expect(finishes()[0].body.passkey).toEqual({ id: "k", answered: "c1" });
    expect(server.calls.find((c) => c.path === "/api/auth/recover/passkey")?.body).toEqual({ ticket: "t1" });
  });

  it("an account without two-step sign-in needs nothing more", async () => {
    server.twoFactor = false;
    const auth = await import("./auth");
    const h = await auth.recoverStart("a@x.org", "old words");
    expect(h.twoFactor).toBe(false);
    const k = await auth.recoverFinish(h, "pw");
    expect(k.step?.on).toBe(false);
    await k.commit();
    expect(finishes()[0].body).not.toHaveProperty("code");
    expect(finishes()[0].body).not.toHaveProperty("passkey");
  });

  it("an ended reset, a check still running and too many tries say so in plain words", async () => {
    const auth = await import("./auth");
    const { ApiError } = await import("./api");
    const k = await auth.recoverFinish(await auth.recoverStart("a@x.org", "old words"), "pw");
    const cases: [InstanceType<typeof ApiError>, RegExp][] = [
      [new ApiError(403, "x", { code: "recovery_expired" }), /reset has ended.*Start again/],
      [new ApiError(409, "x", { error: "busy" }), /still being checked/],
      [new ApiError(429, "x", {}), /Too many tries/],
    ];
    for (const [err, msg] of cases) {
      server.answer = () => { throw err; };
      await expect(k.commit({ code: "123456" })).rejects.toThrow(msg);
    }
    server.answer = () => { throw cases[0][0]; };
    expect((await k.commit({ code: "123456" }).catch((e) => e)).message).toBe(auth.RECOVERY_ENDED); // the screen offers to start again
    for (const [code, msg] of [["no_passkey", /no passkey for this address/], ["passkeys_unavailable", /can't be used on this server/], ["recovery_expired", /reset has ended/]] as const) {
      server.answer = () => { throw new ApiError(code === "recovery_expired" ? 403 : 409, "x", { code }); };
      await expect(k.step!.challenge()).rejects.toThrow(msg);
    }
    expect(starts()).toHaveLength(1);
  });

  it("a lost answer is checked with the new recovery key", async () => {
    server.lose = true;
    const auth = await import("./auth");
    const k = await auth.recoverFinish(await auth.recoverStart("a@x.org", "old words"), "pw");
    await k.commit({ code: "123456" }); // stored; only the answer was lost
    expect(starts().map((c) => c.body.recovery_auth)).toEqual(["proof:old words", "proof:new1"]);
  });
});
