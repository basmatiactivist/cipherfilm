// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// A password change with a new recovery key (docs/CRYPTO.md, "Password change"), as the web app and the Android app make
// it: the new password and the new recovery key open the same master key as before; the old recovery key doesn't open
// the new recovery wrap. tools/decrypt/testdata/rotate.json is shared with the Go decrypt tool's tests (a backup made
// after the change is opened with the new words); it is written once by this file:
//   WRITE_ROTATE_VECTORS=/abs/path/rotate.json npx vitest run src/crypto/rotate.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { beforeAll, describe, expect, it, test } from "vitest";
import { b64, getSodium, unb64, type Sodium } from "./sodium";
import { newKdfParams } from "./kdf";
import { createAccount, loginProof, newRecoveryKit, recoveryProof, rewrapForPassword, unlockMasterKey, unlockWithRecovery } from "./account";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const email = "Rotate.User@Example.com";

test.skipIf(!process.env.WRITE_ROTATE_VECTORS)("write the rotation vector", async () => {
  const acct = await createAccount(s, email, "the old password ü", newKdfParams(s, 2, 32 * 1024 * 1024));
  const newPassword = "the new password ß";
  const ch = await rewrapForPassword(s, email, acct.masterKey, newPassword, newKdfParams(s, 2, 32 * 1024 * 1024));
  const kit = await newRecoveryKit(s, email, acct.masterKey);
  writeFileSync(process.env.WRITE_ROTATE_VECTORS, JSON.stringify({
    email,
    master_key: b64(s, acct.masterKey),
    old_recovery_words: acct.recoveryWords.join(" "),
    old_wrapped_master_recovery: acct.bundle.wrapped_master_recovery,
    new_password: newPassword,
    new_kdf: ch.new_kdf,
    new_wrapped_master_pw: ch.new_wrapped_master_pw,
    new_recovery_words: kit.words.join(" "),
    new_wrapped_master_recovery: kit.wrapped_master_recovery,
  }, null, 2) + "\n");
});

describe("password change with a new recovery key", () => {
  let v;
  beforeAll(() => { v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/rotate.json", import.meta.url), "utf8")); });
  const viaWords = async (words: string, wrapped: string) => {
    const p = await recoveryProof(s, words);
    try { return unlockWithRecovery(s, email, p.recWrap, wrapped); } finally { s.memzero(p.recWrap); }
  };

  it("the new password and the new recovery key open the same master key", async () => {
    const { kek } = await loginProof(s, v.new_password, v.new_kdf);
    expect(b64(s, unlockMasterKey(s, v.email, kek, v.new_wrapped_master_pw))).toBe(v.master_key);
    expect(b64(s, await viaWords(v.new_recovery_words, v.new_wrapped_master_recovery))).toBe(v.master_key);
  });

  it("the old recovery key doesn't open the new wrap (it opened only the old one)", async () => {
    expect(b64(s, await viaWords(v.old_recovery_words, v.old_wrapped_master_recovery))).toBe(v.master_key);
    await expect(viaWords(v.old_recovery_words, v.new_wrapped_master_recovery)).rejects.toThrow();
    await expect(viaWords(v.new_recovery_words, v.old_wrapped_master_recovery)).rejects.toThrow();
  });

  it("a fresh change: new words each time, and the new wrap is bound to the account", async () => {
    const master = unb64(s, v.master_key);
    const a = await newRecoveryKit(s, email, master);
    const b = await newRecoveryKit(s, email, master);
    expect(a.words).not.toEqual(b.words);
    expect(b64(s, await viaWords(a.words.join(" "), a.wrapped_master_recovery))).toBe(v.master_key);
    const p = await recoveryProof(s, a.words.join(" "));
    expect(() => unlockWithRecovery(s, "someone.else@example.com", p.recWrap, a.wrapped_master_recovery)).toThrow();
  });
});
