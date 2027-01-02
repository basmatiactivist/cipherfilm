// @ts-nocheck (reads a Go file with Node APIs; only ever runs under vitest)
// The password hash's default (docs/CRYPTO.md section 2): every new password gets it, the raise at sign-in goes to
// it, the server's copy of it (server/kdfupgrade.go) is the same, and an Argon2 that can't get its memory says so.
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { getSumo } from "./sodium-sumo";
import type { Sodium } from "./sodium";
import { DEFAULT_KDF, deriveFromPassword, isKdfMemoryError, KDF_MEMORY_TEXT, KdfMemoryError, KDF_RANGE, kdfInRange, newKdfParams, pwhash32 } from "./kdf";
import { createAccount, finishRecovery, raisedKdf, recoveryProof, rewrapForPassword, unlockWithRecovery } from "./account";
import { LINK_KDF, newLinkKdf } from "./link";
import { workerFailure } from "./kdf-async";

const MiB = 1024 * 1024;
let s: Sodium;
beforeAll(async () => { s = await getSumo(); });

describe("the default", () => {
  test("3 passes over 128 MiB, inside the range every client accepts", () => {
    expect(DEFAULT_KDF).toEqual({ ops: 3, mem: 128 * MiB });
    expect(kdfInRange(DEFAULT_KDF.ops, DEFAULT_KDF.mem)).toBe(true);
    expect(kdfInRange(2, 32 * MiB) && kdfInRange(10, 1024 * MiB)).toBe(true);
    expect(kdfInRange(1, 128 * MiB) || kdfInRange(3, 2048 * MiB)).toBe(false);
  });

  test("the range is the server's", () => {
    const dir = new URL("../../../server/", import.meta.url);
    const go = readdirSync(dir).filter((f: string) => f.endsWith(".go") && !f.endsWith("_test.go")).map((f: string) => readFileSync(new URL(f, dir), "utf8")).join("\n");
    const m = go.match(/minOps, maxOps = (\d+), (\d+)\s+minMem, maxMem = (\d+) << 20, 1 << (\d+)/);
    expect(m && { minOps: +m[1], maxOps: +m[2], minMem: +m[3] * MiB, maxMem: 2 ** +m[4] }).toEqual(KDF_RANGE);
  });

  test("the server raises to the same settings and answers unknown addresses with them", () => {
    const go = readFileSync(new URL("../../../server/kdfupgrade.go", import.meta.url), "utf8");
    const m = go.match(/defaultOps, defaultMem = (\d+), (\d+) << 20/);
    expect(m && [Number(m[1]), Number(m[2]) * MiB]).toEqual([DEFAULT_KDF.ops, DEFAULT_KDF.mem]);
    const auth = readFileSync(new URL("../../../server/handlers_auth.go", import.meta.url), "utf8");
    expect(auth).toMatch(/fakeParams[\s\S]*Ops: defaultOps, Mem: defaultMem/);
  });

  test("new passwords get it: sign-up (and single sign-on's), password change, recovery, share links", async () => {
    const want = { alg: "argon2id13", v: 1, ops: 3, mem: 128 * MiB };
    expect(newKdfParams(s)).toMatchObject(want);
    const acct = await createAccount(s, "a@b.org", "pw pw pw pw");
    expect(acct.bundle.kdf).toMatchObject(want);
    expect((await rewrapForPassword(s, "a@b.org", acct.masterKey, "new pw new pw")).new_kdf).toMatchObject(want);
    expect((await finishRecovery(s, "a@b.org", acct.masterKey, "new pw new pw")).body.new_kdf).toMatchObject(want);
    expect(LINK_KDF).toEqual(DEFAULT_KDF);
    expect(newLinkKdf(s)).toMatchObject({ ops: 3, mem: 128 * MiB });
  }, 30_000);

  test("the recovery key isn't stretched: no Argon2 on its path", async () => {
    const acct = await createAccount(s, "a@b.org", "pw pw pw pw", newKdfParams(s, 2, 32 * MiB));
    const fail = { ...s, crypto_pwhash: () => { throw new Error("Argon2 must not run"); } };
    const { recWrap } = await recoveryProof(fail, acct.recoveryWords.join(" "));
    expect(unlockWithRecovery(fail, "a@b.org", recWrap, acct.bundle.wrapped_master_recovery)).toEqual(acct.masterKey);
  });

  test("the raise: below the default in either part, to the default, the stronger part kept", () => {
    const k = (ops: number, mem: number) => ({ ...newKdfParams(s, ops, mem) });
    expect(raisedKdf(s, k(3, 64 * MiB))).toMatchObject({ ops: 3, mem: 128 * MiB }); // the default of 2.17 and before
    expect(raisedKdf(s, k(2, 32 * MiB))).toMatchObject({ ops: 3, mem: 128 * MiB });
    expect(raisedKdf(s, k(4, 64 * MiB))).toMatchObject({ ops: 4, mem: 128 * MiB });
    expect(raisedKdf(s, k(2, 256 * MiB))).toMatchObject({ ops: 3, mem: 256 * MiB });
    expect(raisedKdf(s, k(3, 128 * MiB))).toBeNull();
    expect(raisedKdf(s, k(5, 512 * MiB))).toBeNull();
  });
});

describe("an Argon2 short of memory", () => {
  // libsodium fails (throws, in libsodium.js; returns -1, in C) when it can't allocate the memory
  const short = () => ({ ...s, crypto_pwhash: () => { throw new Error("internal error"); } });

  test("is told as such, at sign-in and for a link password", () => {
    const p = newKdfParams(s);
    expect(() => deriveFromPassword(short(), "pw", p)).toThrow(KdfMemoryError);
    expect(() => deriveFromPassword(short(), "pw", p)).toThrow(KDF_MEMORY_TEXT);
    expect(() => pwhash32(short(), "pw", s.randombytes_buf(16), 3, 128 * MiB)).toThrow(KdfMemoryError);
    expect(isKdfMemoryError(new KdfMemoryError())).toBe(true);
    expect(isKdfMemoryError(Object.assign(new Error("x"), { name: "KdfMemoryError" }))).toBe(true);
    expect(isKdfMemoryError(new Error("x"))).toBe(false);
  });

  test("settings the clients don't take are refused as such, before Argon2", () => {
    expect(() => deriveFromPassword(short(), "pw", { ...newKdfParams(s), salt: "AAAA" })).toThrow("unsupported kdf params");
    expect(() => deriveFromPassword(short(), "pw", { ...newKdfParams(s), alg: "scrypt" } as any)).toThrow("unsupported kdf params");
    expect(() => pwhash32(short(), "pw", s.randombytes_buf(16), 3, 2048 * MiB)).toThrow("unsupported kdf params");
  });

  test("the worker's answer: short of memory, or the worker itself failed", () => {
    expect(workerFailure(true)).toBeInstanceOf(KdfMemoryError);
    expect(workerFailure(false)).not.toBeInstanceOf(KdfMemoryError);
    expect(workerFailure(undefined).message).toMatch(/Reload the page/);
  });
});
