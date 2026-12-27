// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// The contacts document and pinning (docs/SHARING.md section 2.6): encryption bound to the account, rollback refused,
// merging with the device's copy, new / same / changed, identity statements, and the committed vector.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { b64, getSodium, Sodium, unb64 } from "./sodium";
import { kemKeyPair } from "./sealed";
import { identityPayload, sign, signingKeys, SIGN_LABEL } from "./sign";
import {
  contactsFresh, contactsProblem, ContactsRollback, decryptContacts, emptyContacts, encryptContacts, markCompared, mergeContacts, noteRosterSeqs,
  openSeen, pin, pinState, restartContacts, rosterSeqOf, sealSeen, seenName, sharesContradictFresh, verifyIdentity,
  type ContactsDoc, type PublicKeys,
} from "./contacts";

const all = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/sharing.json", import.meta.url), "utf8"));
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const ME = "a".repeat(32);

function person(userId: string, email: string, master = s.randombytes_buf(32)): PublicKeys {
  const k = signingKeys(s, master);
  const pub = s.crypto_scalarmult_base(s.randombytes_buf(32));
  const kem = kemKeyPair(s, master).pk;
  const p = identityPayload(userId, email, k.pk, pub, kem);
  return { user_id: userId, email, sig_pubkey: b64(s, k.pk), identity_sig: b64(s, sign(s, k, SIGN_LABEL.identity, p)), pubkey: b64(s, pub), kem_pubkey: b64(s, kem) };
}

describe("identity statements", () => {
  test("a valid one verifies; changing any field or the signature breaks it", () => {
    const p = person("1".repeat(32), "Anna@Example.org");
    const id = verifyIdentity(s, p);
    expect(id).not.toBeNull();
    expect(id.email).toBe("anna@example.org");
    expect(id.fp.length).toBe(32);
    const other = person("2".repeat(32), "bob@example.org");
    for (const bad of [
      { ...p, user_id: "2".repeat(32) }, { ...p, email: "bob@example.org" }, { ...p, pubkey: other.pubkey }, { ...p, kem_pubkey: other.kem_pubkey },
      { ...p, sig_pubkey: other.sig_pubkey }, { ...p, identity_sig: other.identity_sig }, { ...p, identity_sig: "" }, { ...p, kem_pubkey: "AAAA" },
    ]) expect(verifyIdentity(s, bad)).toBeNull();
  });
});

describe("pinning", () => {
  test("new, then same; another key under the same id is changed and needs comparing", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    let doc = emptyContacts();
    expect(pinState(s, doc, a)).toBe("new");
    doc = pin(s, doc, a, 1767225600);
    expect(doc.v).toBe(1);
    expect(doc.c[a.userId]).toEqual({ e: "anna@example.org", k: b64(s, a.sigPubkey), at: 1767225600, ok: false });
    expect(pinState(s, doc, a)).toBe("same");
    const again = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    expect(pinState(s, doc, again)).toBe("changed");
    expect(() => pin(s, doc, again, 1767300000)).toThrow();
    const after = pin(s, doc, again, 1767300000, true);
    expect(after.v).toBe(2);
    expect(after.c[a.userId].ok).toBe(true);
    expect(pinState(s, after, again)).toBe("same");
    expect(pinState(s, after, a)).toBe("changed");
  });

  test("a new user id under a pinned e-mail is changed, not new; comparing pins it in place of the old one", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const doc = pin(s, emptyContacts(), a, 100);
    // the server answers the lookup with another user id, the same e-mail and keys it made
    const swapped = verifyIdentity(s, person("2".repeat(32), "Anna@Example.org"));
    expect(pinState(s, doc, swapped)).toBe("changed");
    expect(() => pin(s, doc, swapped, 200)).toThrow(/safety number/);
    const after = pin(s, doc, swapped, 200, true);
    expect(Object.keys(after.c)).toEqual([swapped.userId]);
    expect(pinState(s, after, swapped)).toBe("same");
    expect(pinState(s, after, a)).toBe("changed");
    // someone else entirely is still new
    expect(pinState(s, doc, verifyIdentity(s, person("3".repeat(32), "bob@example.org")))).toBe("new");
  });

  test("mark as compared: only for the pinned key; pinning the same key again keeps it and the date", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    let doc = pin(s, emptyContacts(), a, 100);
    doc = markCompared(s, doc, a);
    expect(doc.c[a.userId]).toMatchObject({ ok: true, at: 100 });
    expect(pin(s, doc, a, 999).c[a.userId]).toMatchObject({ ok: true, at: 100 });
    expect(() => markCompared(s, doc, verifyIdentity(s, person("1".repeat(32), "anna@example.org")))).toThrow();
  });
});

describe("the document", () => {
  const doc = (): ContactsDoc => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    return pin(s, pin(s, emptyContacts(), a, 5), verifyIdentity(s, person("2".repeat(32), "bob@example.org")), 6);
  };

  test("round trip; bound to the account and its master key", () => {
    const m = s.randombytes_buf(32);
    const d = doc();
    const blob = encryptContacts(s, d, m, ME);
    expect(blob.length).toBe(1 + 24 + 1024 * Math.ceil((JSON.stringify(d).length + 1) / 1024) + 16);
    expect(decryptContacts(s, blob, m, ME, 0)).toEqual(d);
    expect(() => decryptContacts(s, blob, m, "b".repeat(32), 0)).toThrow();
    expect(() => decryptContacts(s, blob, s.randombytes_buf(32), ME, 0)).toThrow();
  });

  test("rollback: older than the newest this device saw is refused, the same or newer accepted", () => {
    const m = s.randombytes_buf(32);
    const d = doc(); // v 2
    const blob = encryptContacts(s, d, m, ME);
    expect(decryptContacts(s, blob, m, ME, 2).v).toBe(2);
    expect(() => decryptContacts(s, blob, m, ME, 3)).toThrow(ContactsRollback);
  });

  test("refuses malformed content even under the right key", () => {
    const m = s.randombytes_buf(32);
    expect(() => encryptContacts(s, { v: 0, c: {} }, m, ME)).toThrow();
    expect(() => encryptContacts(s, { v: 1, c: { "XY": { e: "a", k: "b", at: 1, ok: false } } }, m, ME)).toThrow();
    expect(() => encryptContacts(s, { v: 1, c: { ["1".repeat(32)]: { e: "a", k: "short", at: 1, ok: false } } }, m, ME)).toThrow();
    expect(() => encryptContacts(s, { v: 1.5, c: {} }, m, ME)).toThrow();
  });

  test("merge: union of pins; the newer document wins a conflict; compared kept for the same key; changed only when needed", () => {
    const anna = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const anna2 = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const bob = verifyIdentity(s, person("2".repeat(32), "bob@example.org"));
    const server = pin(s, pin(s, emptyContacts(), anna, 1), bob, 2); // v 2
    expect(mergeContacts(server, server)).toEqual({ doc: server, changed: false });
    expect(mergeContacts(server, null)).toEqual({ doc: server, changed: false });
    // the device pinned Carol but couldn't write it: kept, and the merge must be written with v one higher
    const carol = verifyIdentity(s, person("3".repeat(32), "carol@example.org"));
    const device = pin(s, server, carol, 3); // v 3
    const m = mergeContacts(server, device);
    expect(m.changed).toBe(true);
    expect(m.doc.v).toBe(4);
    expect(Object.keys(m.doc.c).sort()).toEqual(["1".repeat(32), "2".repeat(32), "3".repeat(32)]);
    // another device compared Anna's new key (newer document): that wins over this device's old pin
    const elsewhere = pin(s, pin(s, server, anna2, 9, true), bob, 9); // v 4
    const m2 = mergeContacts(elsewhere, server);
    expect(m2.changed).toBe(false);
    expect(pinState(s, m2.doc, anna2)).toBe("same");
    // compared on this device only, same key: kept
    const comparedHere = markCompared(s, server, bob);
    const m3 = mergeContacts(server, comparedHere);
    expect(m3.doc.c[bob.userId].ok).toBe(true);
    expect(m3.changed).toBe(true);
  });
});

describe("removed pins (d): a key the person verified away never comes back", () => {
  test("a pin under another user id with the same e-mail: an older copy merged in doesn't bring it back", () => {
    // the server answered the first lookup with its own user id and key for anna@ (F); later the real one (R) was
    // verified in person, which removes F
    const fake = verifyIdentity(s, person("2".repeat(32), "anna@example.org"));
    const real = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const before = pin(s, emptyContacts(), fake, 100); // another device still has this copy
    const after = pin(s, before, real, 200, true);
    expect(Object.keys(after.c)).toEqual([real.userId]);
    expect(after.d).toEqual({ [fake.userId]: { [b64(s, fake.sigPubkey)]: 200 } });
    // the old copy, merged either way round (and even when it is the newer one), keeps F out
    const stale = { ...before, v: after.v + 5 };
    for (const [x, y] of [[after, before], [before, after], [after, stale], [stale, after]] as const) {
      const m = mergeContacts(x, y).doc;
      expect(Object.keys(m.c)).toEqual([real.userId]);
      expect(pinState(s, m, fake)).toBe("changed");
      expect(pinState(s, m, real)).toBe("same");
    }
    // the server's copy without the removals (written back by an app before 2.17): the device's copy restores them
    const old = { v: after.v + 2, c: { ...before.c, ...after.c } };
    const m = mergeContacts(old, after);
    expect(m.changed).toBe(true);
    expect(Object.keys(m.doc.c)).toEqual([real.userId]);
    expect(m.doc.d).toEqual(after.d);
    // F presented again under its own user id with another e-mail: still not a silent new pin
    const fakeElse = { ...fake, email: "someone@example.org" };
    expect(pinState(s, m.doc, fakeElse)).toBe("changed");
  });

  test("the old key under the same user id: a stale newer copy doesn't win it back", () => {
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const a2 = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const before = pin(s, emptyContacts(), a, 100);
    const after = pin(s, before, a2, 300, true);
    expect(after.d).toEqual({ [a.userId]: { [b64(s, a.sigPubkey)]: 300 } });
    // another device kept writing its copy (roster marks), so its v is higher, but its pin is the removed one
    const stale = noteRosterSeqs(noteRosterSeqs(noteRosterSeqs(before, { ["9".repeat(32)]: 1 }), { ["9".repeat(32)]: 2 }), { ["9".repeat(32)]: 3 });
    expect(stale.v).toBeGreaterThan(after.v);
    const m = mergeContacts(stale, after).doc;
    expect(pinState(s, m, a2)).toBe("same");
    expect(pinState(s, m, a)).toBe("changed");
    expect(m.c[a.userId].ok).toBe(true);
    expect(rosterSeqOf(m, "9".repeat(32))).toBe(3);
  });

  test("verifying a removed key again pins it after the removal, and that pin survives merges", () => {
    const fake = verifyIdentity(s, person("2".repeat(32), "anna@example.org"));
    const real = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const before = pin(s, emptyContacts(), fake, 100);
    const after = pin(s, before, real, 200, true);
    // verified F again (same second as the removal): pinned with a later date than the removal
    const back = pin(s, after, fake, 200, true);
    expect(back.c[fake.userId].at).toBe(201);
    expect(pinState(s, back, fake)).toBe("same");
    const m = mergeContacts(back, before).doc;
    expect(pinState(s, m, fake)).toBe("same");
    expect(m.c[fake.userId].ok).toBe(true);
  });

  test("round trip; malformed removals refused; restart keeps them", () => {
    const m = s.randombytes_buf(32);
    const fake = verifyIdentity(s, person("2".repeat(32), "anna@example.org"));
    const real = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const d = pin(s, pin(s, emptyContacts(), fake, 100), real, 200, true);
    expect(decryptContacts(s, encryptContacts(s, d, m, ME), m, ME, 0)).toEqual(d);
    const k = b64(s, fake.sigPubkey);
    for (const bad of [{ XY: { [k]: 1 } }, { ["2".repeat(32)]: { short: 1 } }, { ["2".repeat(32)]: { [k]: -1 } }, { ["2".repeat(32)]: [] }, []]) {
      expect(() => encryptContacts(s, { ...d, d: bad }, m, ME)).toThrow();
    }
    const r = restartContacts(9, [d]);
    expect(r.d).toEqual(d.d);
    expect(r.v).toBe(10);
  });
});

describe("vector (tools/decrypt/testdata/sharing.json, contacts)", () => {
  test("byte-exact and opens", () => {
    const c = all.contacts;
    const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
    const master = s.from_hex(all.sign.master_key);
    expect(b64(s, encryptContacts(s, c.doc, master, c.user_id, seq(0x0b, 24)))).toBe(c.blob);
    expect(decryptContacts(s, unb64(s, c.blob), master, c.user_id, 7)).toEqual(c.doc);
    expect(() => decryptContacts(s, unb64(s, c.blob), master, c.user_id, 8)).toThrow(ContactsRollback);
    // the member's identity statement in the vectors verifies, and its key is the pinned one
    const m = all.share.member;
    const id = verifyIdentity(s, { user_id: m.user_id, email: m.email, sig_pubkey: m.sig_pubkey, identity_sig: m.identity_sig, pubkey: m.pubkey, kem_pubkey: m.kem_pubkey });
    expect(id).not.toBeNull();
    expect(pinState(s, c.doc, id)).toBe("same");
  });
});

describe("roster seqs in the document, the device marker, and when loading stops", () => {
  const SH = "b".repeat(32);
  test("roster seqs: kept through encryption, merged by the higher, only ever raised; checked strictly", () => {
    const m = s.randombytes_buf(32);
    const d = noteRosterSeqs({ v: 1, c: {} }, { [SH]: 3 });
    expect(d).toEqual({ v: 2, c: {}, r: { [SH]: 3 } });
    expect(noteRosterSeqs(d, { [SH]: 2 })).toBe(d);
    expect(decryptContacts(s, encryptContacts(s, d, m, ME), m, ME, 0)).toEqual(d);
    expect(rosterSeqOf(d, SH)).toBe(3);
    const merged = mergeContacts({ v: 5, c: {}, r: { [SH]: 2 } }, { v: 2, c: {}, r: { [SH]: 4 } });
    expect(merged.changed).toBe(true);
    expect(merged.doc.r).toEqual({ [SH]: 4 });
    for (const r of [{ x: 1 }, { [SH]: 0 }, { [SH]: 1.5 }, [1]]) {
      expect(() => encryptContacts(s, { v: 1, c: {}, r } as never, m, ME)).toThrow();
    }
  });

  test("the marker: sealed under the master key, its name too; another key can't open it", () => {
    const m = s.randombytes_buf(32), other = s.randombytes_buf(32);
    expect(seenName(s, m)).toMatch(/^[0-9a-f]{32}$/);
    expect(seenName(s, m)).not.toBe(seenName(s, other));
    const b = sealSeen(s, m, { u: ME, v: 4 });
    expect(openSeen(s, m, b)).toEqual({ u: ME, v: 4 });
    expect(() => openSeen(s, other, b)).toThrow();
  });

  test("a copy that doesn't open, a missing document after one was seen, another account id: each stops", () => {
    const doc: ContactsDoc = { v: 3, c: {} };
    const base = { seen: null, userId: ME, device: "none" as const, server: "none" as const };
    expect(contactsProblem(base)).toBeNull();
    expect(contactsFresh(base)).toBe(true);
    expect(contactsProblem({ ...base, server: "unreadable" })).toBe("unreadable");
    expect(contactsProblem({ ...base, device: "unreadable", server: doc })).toBe("unreadable");
    expect(contactsProblem({ ...base, seen: { u: ME, v: 3 } })).toBe("missing");
    expect(contactsProblem({ ...base, server: "older" })).toBe("missing");
    expect(contactsProblem({ ...base, seen: { u: ME, v: 3 }, server: "older", device: doc })).toBeNull();
    expect(contactsProblem({ ...base, seen: { u: ME, v: 3 }, server: doc })).toBeNull();
    expect(contactsProblem({ ...base, seen: { u: "c".repeat(32), v: 3 }, server: doc })).toBe("account");
    expect(sharesContradictFresh([{ state: "invited" }])).toBe(false);
    expect(sharesContradictFresh([{ state: "invited" }, { state: "joined" }])).toBe(true);
    expect(sharesContradictFresh([{ state: "owner" }])).toBe(true);
    expect(restartContacts(7)).toEqual({ v: 8, c: {} });
    expect(restartContacts(7, [null, undefined])).toEqual({ v: 8, c: {} });
    // what still opens is kept: the pins and the roster marks of both copies, merged, above every version seen
    const a = verifyIdentity(s, person("1".repeat(32), "anna@example.org"));
    const b = verifyIdentity(s, person("2".repeat(32), "ben@example.org"));
    const srvDoc: ContactsDoc = { ...pin(s, emptyContacts(), a, 100), r: { ["f".repeat(32)]: 4 } };
    const devDoc: ContactsDoc = { ...pin(s, pin(s, emptyContacts(), a, 100), b, 200), r: { ["f".repeat(32)]: 9, ["e".repeat(32)]: 2 } };
    const kept = restartContacts(7, [srvDoc, devDoc]);
    expect(kept.v).toBe(8);
    expect(Object.keys(kept.c).sort()).toEqual([a.userId, b.userId]);
    expect(kept.r).toEqual({ ["f".repeat(32)]: 9, ["e".repeat(32)]: 2 });
    expect(restartContacts(1, [null, { ...devDoc, v: 12 }]).v).toBe(13);
  });
});
