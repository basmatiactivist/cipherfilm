// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Verify encryption (docs/SHARING.md section 2.6): the 60-digit safety number, the QR code and reading it back, the
// committed cross-platform vector (mobile/src/crypto/sign.test.ts checks the same one), and the status with the state
// changes: compared, a scan that matches or not, a changed key that never keeps the old "compared".
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { b64, getSodium, Sodium } from "./sodium";
import { kemKeyPair } from "./sealed";
import { fingerprint, identityPayload, sign, signingKeys, SIGN_LABEL } from "./sign";
import { decryptContacts, emptyContacts, encryptContacts, markCompared, mergeContacts, noteKeyChanged, pin, pinState, verifyIdentity, type PublicKeys } from "./contacts";
import { checkScan, NUMBER_GROUPS, QR_PREFIX, readVerifyCode, safetyNumber, verifyCode, verifyStatus } from "./verify";
import { encodeQR } from "./qr";

const v = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/sharing.json", import.meta.url), "utf8")).sign.pair;
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

function person(userId: string, email: string, master = s.randombytes_buf(32)): PublicKeys {
  const k = signingKeys(s, master);
  const pub = s.crypto_scalarmult_base(s.randombytes_buf(32));
  const kem = kemKeyPair(s, master).pk;
  const p = identityPayload(userId, email, k.pk, pub, kem);
  return { user_id: userId, email, sig_pubkey: b64(s, k.pk), identity_sig: b64(s, sign(s, k, SIGN_LABEL.identity, p)), pubkey: b64(s, pub), kem_pubkey: b64(s, kem) };
}
const fpOf = () => fingerprint(s, signingKeys(s, s.randombytes_buf(32)).pk);

describe("the safety number", () => {
  test("is the committed vector, in either order", () => {
    const a = s.from_hex(v.fp_a), b = s.from_hex(v.fp_b);
    expect(safetyNumber(s, a, b)).toEqual(v.number);
    expect(safetyNumber(s, b, a)).toEqual(v.number);
  });
  test("is 12 groups of 5 digits, the same for both, different for another pair", () => {
    const a = fpOf(), b = fpOf(), c = fpOf();
    const ab = safetyNumber(s, a, b);
    expect(ab.length).toBe(NUMBER_GROUPS);
    expect(ab.join("").length).toBe(60);
    ab.forEach((g) => expect(g).toMatch(/^\d{5}$/));
    expect(safetyNumber(s, b, a)).toEqual(ab);
    expect(safetyNumber(s, a, c)).not.toEqual(ab);
    expect(safetyNumber(s, a, a)).not.toEqual(ab);
    expect(() => safetyNumber(s, a.subarray(1), b)).toThrow();
    // at least 128 bits shown
    expect(NUMBER_GROUPS * Math.log2(100000)).toBeGreaterThan(128);
  });
});

describe("the QR code", () => {
  const me = () => ({ userId: "b".repeat(32), fp: fpOf() });
  const them = () => ({ userId: "a".repeat(32), fp: fpOf() });

  test("is the committed vector, the same whichever side makes it, and fits a QR code", () => {
    const a = { userId: v.user_a, fp: s.from_hex(v.fp_a) }, b = { userId: v.user_b, fp: s.from_hex(v.fp_b) };
    expect(verifyCode(s, a, b)).toBe(v.qr);
    expect(verifyCode(s, b, a)).toBe(v.qr);
    expect(v.qr.startsWith(QR_PREFIX)).toBe(true);
    expect(encodeQR(v.qr).version).toBeLessThanOrEqual(8);
    const read = readVerifyCode(s, v.qr);
    expect(read.map((x) => x.userId)).toEqual([v.user_b, v.user_a]); // sorted by user id
    expect(s.to_hex(read[1].fp)).toBe(v.fp_a);
  });

  test("a matching scan matches on both sides", () => {
    const a = me(), b = them();
    const code = verifyCode(s, b, a); // made on the other phone
    expect(checkScan(s, code, a, b)).toBe("match");
    expect(checkScan(s, code, b, a)).toBe("match");
  });

  test("another key on either side is a mismatch; other people's code is other; anything else invalid", () => {
    const a = me(), b = them();
    const theirs = verifyCode(s, { ...b, fp: fpOf() }, a); // they hold another key than this device sees for them
    expect(checkScan(s, theirs, a, b)).toBe("mismatch");
    const mine = verifyCode(s, b, { ...a, fp: fpOf() }); // they see another key for this account
    expect(checkScan(s, mine, a, b)).toBe("mismatch");
    expect(checkScan(s, verifyCode(s, { userId: "c".repeat(32), fp: b.fp }, a), a, b)).toBe("other");
    for (const bad of ["", "hello", "otpauth://totp/x", QR_PREFIX, QR_PREFIX + "!!", QR_PREFIX + "AQ", verifyCode(s, a, b).slice(0, -2)]) expect(checkScan(s, bad, a, b)).toBe("invalid");
    // version and order are checked
    const raw = s.from_base64(verifyCode(s, a, b).slice(QR_PREFIX.length), s.base64_variants.URLSAFE_NO_PADDING);
    const v2 = raw.slice(); v2[0] = 2;
    expect(readVerifyCode(s, QR_PREFIX + b64(s, v2))).toBeNull();
    const swapped = new Uint8Array(97); swapped[0] = 1; swapped.set(raw.subarray(49), 1); swapped.set(raw.subarray(1, 49), 49);
    expect(readVerifyCode(s, QR_PREFIX + b64(s, swapped))).toBeNull();
    expect(() => verifyCode(s, a, { ...a })).toThrow();
  });
});

describe("the status and its changes", () => {
  test("unknown, then unchanged since first seen, then verified with the date", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    let doc = emptyContacts();
    expect(verifyStatus(doc, a, pinState(s, doc, a))).toEqual({ kind: "unknown" });
    expect(verifyStatus(doc, null, "bad")).toEqual({ kind: "unknown" });
    doc = pin(s, doc, a, 1000);
    expect(verifyStatus(doc, a, pinState(s, doc, a))).toEqual({ kind: "unchanged", since: 1000 });
    doc = markCompared(s, doc, a, 2000);
    expect(doc.c[a.userId]).toMatchObject({ ok: true, oa: 2000, at: 1000 });
    expect(verifyStatus(doc, a, "same")).toEqual({ kind: "verified", at: 2000 });
    // marked again: the first date stays
    expect(pin(s, doc, a, 3000, true).c[a.userId].oa).toBe(2000);
  });

  test("an older app's 'compared' without a date is verified without one", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const doc = { v: 3, c: { [a.userId]: { e: a.email, k: b64(s, a.sigPubkey), at: 5, ok: true } } };
    expect(verifyStatus(doc, a, "same")).toEqual({ kind: "verified", at: null });
  });

  test("a changed key: noted once with its date, the stop stays, the old 'compared' never carries over", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    let doc = markCompared(s, pin(s, emptyContacts(), a, 1000), a, 2000);
    const b = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    expect(pinState(s, doc, b)).toBe("changed");
    expect(verifyStatus(doc, b, "changed")).toEqual({ kind: "changed", at: null });
    doc = noteKeyChanged(s, doc, b, 3000);
    expect(doc.c[a.userId].x).toBe(3000);
    expect(noteKeyChanged(s, doc, b, 4000)).toBe(doc); // noted already
    expect(noteKeyChanged(s, doc, a, 4000)).toBe(doc); // the pinned key: nothing
    expect(verifyStatus(doc, b, "changed")).toEqual({ kind: "changed", at: 3000 });
    // still a stop: pinning without verifying throws
    expect(() => pin(s, doc, b, 5000)).toThrow();
    // the old key's status isn't the new one's: for the old key it still reads verified
    expect(verifyStatus(doc, a, "same").kind).toBe("verified");
    // verified again (number or scan): a new entry, compared now, no old date and no change mark
    const after = pin(s, doc, b, 6000, true);
    expect(after.c[b.userId]).toEqual({ e: "anna@example.org", k: b64(s, b.sigPubkey), at: 6000, ok: true, oa: 6000 });
    expect(verifyStatus(after, b, "same")).toEqual({ kind: "verified", at: 6000 });
    expect(pinState(s, after, a)).toBe("changed");
  });

  test("a new user id under a pinned e-mail notes the change on the old pin", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const doc = noteKeyChanged(s, pin(s, emptyContacts(), a, 1000), verifyIdentity(s, person("2".repeat(32), "anna@example.org")), 1500);
    expect(doc.c[a.userId].x).toBe(1500);
    expect(verifyStatus(doc, verifyIdentity(s, person("2".repeat(32), "anna@example.org")), "changed")).toEqual({ kind: "changed", at: 1500 });
  });

  test("the dates survive encryption and merging; a copy with another key wins only by its version", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const master = s.randombytes_buf(32), me = "f".repeat(32);
    const base = pin(s, emptyContacts(), a, 1000);
    const compared = markCompared(s, base, a, 2000);
    const back = decryptContacts(s, encryptContacts(s, compared, master, me), master, me, 0);
    expect(back.c[a.userId]).toEqual(compared.c[a.userId]);
    // the server's copy behind, the device's compared: compared with its date
    const m = mergeContacts(base, compared);
    expect(m.doc.c[a.userId]).toMatchObject({ ok: true, oa: 2000 });
    expect(m.changed).toBe(true);
    // a date that isn't a number is refused as a whole
    const bad = { ...compared, c: { [a.userId]: { ...compared.c[a.userId], oa: "x" } } };
    expect(() => encryptContacts(s, bad, master, me)).toThrow();
  });
});
