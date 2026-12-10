// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Passkey unlock (docs/CRYPTO.md §1, §5): the master key wrapped under KDF(prf, "PRFWRAP1", 1), bound to the e-mail and
// the passkey's credential id. tools/decrypt/testdata/prf.json is shared with the Mac app's tests (and the Android app,
// which runs this code); it is written once by this file with WRITE_PRF_VECTORS=/path/prf.json.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, b64, unb64, Sodium } from "./sodium";
import { prfSalt, prfWrapKey, unlockWithPasskey, wrapForPasskey } from "./account";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

describe("passkey unlock", () => {
  test("the salt is SHA-256 of the fixed label", () => {
    expect(hex(prfSalt(s))).toBe(createHash("sha256").update("cipherfilm prf unlock v1").digest("hex"));
  });

  test("round trip, and only for its own e-mail, passkey and secret", () => {
    const master = s.randombytes_buf(32);
    const prf = s.randombytes_buf(32);
    const w = wrapForPasskey(s, "A@B.org ", "cred-1", master, prf);
    expect(unb64(s, w).length).toBe(73);
    expect(hex(unlockWithPasskey(s, "a@b.org", "cred-1", prf, w))).toBe(hex(master));
    expect(() => unlockWithPasskey(s, "a@b.org", "cred-2", prf, w)).toThrow();
    expect(() => unlockWithPasskey(s, "c@b.org", "cred-1", prf, w)).toThrow();
    expect(() => unlockWithPasskey(s, "a@b.org", "cred-1", s.randombytes_buf(32), w)).toThrow();
    expect(() => unlockWithPasskey(s, "a@b.org", "cred-1", s.randombytes_buf(16), w)).toThrow();
  });

  test.skipIf(!process.env.WRITE_PRF_VECTORS)("write vectors", () => {
    const master = s.randombytes_buf(32);
    const prf = s.randombytes_buf(32);
    const email = "Vector.User@Example.com";
    const cred_id = b64(s, s.randombytes_buf(16));
    writeFileSync(process.env.WRITE_PRF_VECTORS!, JSON.stringify({
      email, cred_id, salt: hex(prfSalt(s)), prf: b64(s, prf), wrap_key: hex(prfWrapKey(s, prf)), master_key: hex(master),
      wrapped_master_prf: wrapForPasskey(s, email, cred_id, master, prf),
    }, null, 1) + "\n");
  });

  test("the committed vectors", () => {
    const v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/prf.json", import.meta.url), "utf8"));
    const prf = unb64(s, v.prf);
    expect(hex(prfSalt(s))).toBe(v.salt);
    expect(hex(prfWrapKey(s, prf))).toBe(v.wrap_key);
    expect(hex(unlockWithPasskey(s, v.email, v.cred_id, prf, v.wrapped_master_prf))).toBe(v.master_key);
    expect(() => unlockWithPasskey(s, v.email, v.cred_id + "A", prf, v.wrapped_master_prf)).toThrow();
  });
});
