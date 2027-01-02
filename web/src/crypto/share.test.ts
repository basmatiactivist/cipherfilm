// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Shared albums' crypto (docs/SHARING.md sections 2.4 to 2.7): round trips, every failure path, and the committed
// vectors (tools/decrypt/testdata/sharing.json, "share"), byte for byte. The Go tools, the server and Android check
// the same file.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { b64, getSodium, Sodium, unb64 } from "./sodium";
import { kemKeyPair } from "./sealed";
import { fingerprint, sign, signingKeys, SIGN_LABEL, ED_SIG_LEN } from "./sign";
import {
  buildRoster, checkRoster, decodeRoster, decryptShareName, decryptSharedMeta, encodeRoster, encryptShareName, encryptSharedMeta,
  GRANT_LEN, editedInFile, fileHasPlace, placeKind, sharedRewrite, hash32, newShareKey, openGrant, openOwnShareKey, origFor, ROLE, RosterError, sealGrant, sharedMetaOf, unwrapShareItemKey,
  wrapOwnShareKey, wrapShareItemKey, type Roster,
} from "./share";

const all = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/sharing.json", import.meta.url), "utf8"));
const v = all.share;
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const id = (c: string) => c.repeat(32);
const SHARE = id("a"), OWNER = id("0"), ALICE = id("1"), BOB = id("2"), ITEM = id("c");

test("the sharing labels differ from each other and from every older one", async () => {
  const { LABEL } = await import("./wrap");
  const { SEALED_LABEL } = await import("./sealed");
  const { LINK_LABEL } = await import("./link");
  const { CONTACTS_LABEL } = await import("./contacts");
  const { SHARE_LABEL } = await import("./share");
  const all = [...Object.values(LABEL), ...Object.values(SEALED_LABEL), ...Object.values(SHARE_LABEL), ...Object.values(LINK_LABEL), CONTACTS_LABEL, "album/name", "thumb", "preview"];
  expect(new Set(all).size).toBe(all.length);
});

describe("share key and wraps", () => {
  test("owner copy: round trip; another share, epoch or master key fails", () => {
    const k = newShareKey(s), m = s.randombytes_buf(32);
    const w = wrapOwnShareKey(s, k, m, SHARE, 1);
    expect(w.length).toBe(73);
    expect(hex(openOwnShareKey(s, w, m, SHARE, 1))).toBe(hex(k));
    expect(() => openOwnShareKey(s, w, m, SHARE, 2)).toThrow();
    expect(() => openOwnShareKey(s, w, m, id("b"), 1)).toThrow();
    expect(() => openOwnShareKey(s, w, s.randombytes_buf(32), SHARE, 1)).toThrow();
  });

  test("item key wrap is bound to share, epoch and item", () => {
    const k = newShareKey(s), ik = s.randombytes_buf(32);
    const w = wrapShareItemKey(s, ik, k, SHARE, 4, ITEM);
    expect(w.length).toBe(73);
    expect(hex(unwrapShareItemKey(s, w, k, SHARE, 4, ITEM))).toBe(hex(ik));
    expect(() => unwrapShareItemKey(s, w, k, SHARE, 3, ITEM)).toThrow(); // an older epoch's wrap isn't current
    expect(() => unwrapShareItemKey(s, w, k, SHARE, 4, id("d"))).toThrow();
    expect(() => unwrapShareItemKey(s, w, k, id("b"), 4, ITEM)).toThrow();
    expect(() => unwrapShareItemKey(s, w, newShareKey(s), SHARE, 4, ITEM)).toThrow();
  });

  test("bad ids, epochs and key sizes are refused before anything is made", () => {
    const k = newShareKey(s), m = s.randombytes_buf(32);
    expect(() => wrapOwnShareKey(s, k, m, "A".repeat(32), 1)).toThrow();
    expect(() => wrapOwnShareKey(s, k, m, SHARE, 0)).toThrow();
    expect(() => wrapOwnShareKey(s, k, m, SHARE, 2 ** 31)).toThrow();
    expect(decryptShareName(s, encryptShareName(s, "x", k, SHARE, 2 ** 31 - 1), k, SHARE, 2 ** 31 - 1)).toBe("x");
    expect(() => wrapOwnShareKey(s, k, m, SHARE, 1.5)).toThrow();
    expect(() => wrapOwnShareKey(s, k.subarray(1), m, SHARE, 1)).toThrow();
    expect(() => wrapShareItemKey(s, k, k, SHARE, 1, "x")).toThrow();
  });

  test("share name: round trip, bound to share and epoch, padded", () => {
    const k = newShareKey(s);
    const n = encryptShareName(s, "Ferien 🏖", k, SHARE, 2);
    expect(n.length).toBe(1 + 24 + 64 + 16);
    expect(decryptShareName(s, n, k, SHARE, 2)).toBe("Ferien 🏖");
    expect(() => decryptShareName(s, n, k, SHARE, 3)).toThrow();
    expect(() => decryptShareName(s, n, k, id("b"), 2)).toThrow();
  });
});

describe("grant", () => {
  const master = () => s.randombytes_buf(32);
  test("opens only for its recipient, share and epoch", () => {
    const bobKem = kemKeyPair(s, master());
    const k = newShareKey(s);
    const g = sealGrant(s, k, bobKem.pk, SHARE, BOB, 5);
    expect(g.length).toBe(GRANT_LEN);
    expect(g.length).toBe(1213);
    expect(hex(openGrant(s, g, bobKem.sk, SHARE, BOB, 5))).toBe(hex(k));
    expect(() => openGrant(s, g, bobKem.sk, SHARE, ALICE, 5)).toThrow(); // made for another person
    expect(() => openGrant(s, g, bobKem.sk, SHARE, BOB, 4)).toThrow(); // another epoch
    expect(() => openGrant(s, g, bobKem.sk, id("b"), BOB, 5)).toThrow(); // another share
    expect(() => openGrant(s, g, kemKeyPair(s, master()).sk, SHARE, BOB, 5)).toThrow(); // another key
    const bad = g.slice();
    bad[600] ^= 1;
    expect(() => openGrant(s, bad, bobKem.sk, SHARE, BOB, 5)).toThrow();
    expect(() => openGrant(s, g.subarray(0, 1212), bobKem.sk, SHARE, BOB, 5)).toThrow();
  });
});

describe("shared metadata", () => {
  const meta = { name: "a.jpg", mime: "image/jpeg", size: 9, lastModified: 1, capture_ts: 2, width: 3, height: 4, make: "M", model: "X",
    gps: { lat: 1, lon: 2 }, orig: { capture_ts: 0 }, sha256: "ab", archived: true, locked: true, mv: 3, edit: { r: 90 }, faces: [1], someday: 1 };

  test("allow-list: the place only with places; never orig, make, model, sha256, archived, locked or unknown fields", () => {
    expect(sharedMetaOf(meta, false)).toEqual({ name: "a.jpg", mime: "image/jpeg", size: 9, lastModified: 1, capture_ts: 2, width: 3, height: 4, mv: 3, edit: { r: 90 } });
    expect(sharedMetaOf(meta, true)).toEqual({ name: "a.jpg", mime: "image/jpeg", size: 9, lastModified: 1, capture_ts: 2, width: 3, height: 4, mv: 3, edit: { r: 90 }, gps: { lat: 1, lon: 2 } });
    expect(sharedMetaOf({ ...meta, gps: { lat: "1", lon: 2, alt: 3 } }, true).gps).toBeUndefined();
    expect(sharedMetaOf({ ...meta, gps: { lat: 1, lon: 2, alt: 3 } }, true).gps).toEqual({ lat: 1, lon: 2 });
  });

  test("a photo or video without a file type (shown as other) still counts as one that may hold a place", () => {
    const untyped: [string, string, 0 | 1 | "ask"][] = [
      ["application/octet-stream", "IMG_1.jpg", 0], ["application/octet-stream", "a.PNG", 0], ["application/octet-stream", "a.dng", 0],
      ["", "a.webp", 0], ["", "a.gif", 0], ["", "a.tif", 0], ["", "clip.webm", "ask"], ["", "clip.3gp", "ask"], ["video/x-matroska", "a.mkv", "ask"],
      ["image/x-raw", "a.raw", 0], ["", "IMG_1", 0] /* no type, no extension: unsure, held back */,
      ["application/pdf", "a.pdf", 1], ["", "notes.txt", 1], ["application/zip", "a.zip", 1], ["application/octet-stream", "a.bin", 1],
    ];
    for (const [mime, name, want] of untyped) {
      expect(origFor({ mime, name }, false, "other"), `${mime} ${name}`).toBe(want);
      expect(origFor({ mime, name, gps_read: true }, false, "other"), `${mime} ${name} read`).toBe(1);
      expect(origFor({ mime, name }, true, "other"), `${mime} ${name} places on`).toBe(1);
    }
    // the shown kind, when it says photo or video, stays what counts
    expect(placeKind({ mime: "", name: "a.pdf" }, "image")).toBe("image");
    expect(origFor({}, false, "other")).toBe(0);
    // a rewrite after a date change takes the original away from such a file too
    expect(sharedRewrite({ mime: "", name: "a.jpg", orig: { capture_ts: 1 } }, null, null, true, "other").lowerOrig).toBe(true);
    expect(sharedRewrite({ mime: "", name: "a.jpg" }, null, null, true, "other").lowerOrig).toBe(true);
    expect(sharedRewrite({ mime: "application/pdf", name: "a.pdf" }, null, null, true, "other").lowerOrig).toBe(false);
  });

  test("the original: kept with places or without a place; an image with one gets 0, a video asks", () => {
    expect(origFor({ gps: { lat: 1, lon: 2 } }, true, "image")).toBe(1);
    expect(origFor({ gps_read: true }, false, "image")).toBe(1);
    expect(origFor({ gps_read: true }, false, "video")).toBe(1);
    expect(origFor({ mime: "application/pdf", name: "a.pdf" }, false, "other")).toBe(1);
    expect(origFor({ gps: { lat: 1, lon: 2 } }, false, "image")).toBe(0);
    expect(origFor({ gps: { lat: 1, lon: 2 } }, false, "other")).toBe(0);
    expect(origFor({ gps: { lat: 1, lon: 2 } }, false, "video")).toBe("ask");
  });

  test("a place removed (kept in the values before the edit) still counts: the original file holds it", () => {
    expect(fileHasPlace({ orig: { gps: { lat: 1, lon: 2 } } })).toBe(true);
    expect(fileHasPlace({ orig: { gps: null } })).toBe(false);
    expect(fileHasPlace({ orig: { name: "x" } })).toBe(false);
    expect(fileHasPlace(undefined)).toBe(false);
    expect(origFor({ orig: { gps: { lat: 1, lon: 2 } } }, false, "image")).toBe(0);
    expect(origFor({ orig: { gps: { lat: 1, lon: 2 } } }, false, "video")).toBe(0);
    expect(origFor({ orig: { gps: { lat: 1, lon: 2 } } }, true, "image")).toBe(0);
    expect(origFor({ orig: { gps: { lat: 1, lon: 2 } } }, true, "video")).toBe(0);
  });

  test("a place moved keeps the original back, places included or not (the file holds the old one)", () => {
    const moved = { gps: { lat: 5, lon: 6 }, orig: { gps: { lat: 1, lon: 2 } } };
    expect(origFor(moved, true, "image")).toBe(0);
    expect(origFor(moved, true, "video")).toBe(0);
    expect(origFor(moved, false, "image")).toBe(0);
    // a place added where the file had none: the file holds nothing
    expect(origFor({ gps: { lat: 5, lon: 6 }, orig: { gps: null } }, true, "image")).toBe(1);
  });

  test("a changed date keeps the original back: the file holds the date from before", () => {
    expect(editedInFile({ orig: { capture_ts: 5 } })).toBe(true);
    expect(editedInFile({ orig: { gps: null } })).toBe(false);
    expect(origFor({ orig: { capture_ts: 5 } }, true, "image")).toBe(0);
    expect(origFor({ orig: { capture_ts: 5 } }, false, "image")).toBe(0);
    expect(origFor({ orig: { capture_ts: 5 }, gps_read: true }, true, "video")).toBe(0);
  });

  test("a video whose file was never read for a place asks without places", () => {
    expect(origFor({}, false, "video")).toBe("ask");
    expect(origFor({}, true, "video")).toBe(1);
    expect(origFor({ gps_read: true }, false, "video")).toBe(1);
  });

  test("an image whose file wasn't read for a place (WebP, PNG, a failed read, an older upload) goes without its original without places", () => {
    expect(origFor({}, false, "image")).toBe(0);
    expect(origFor({ gps_read: "yes" }, false, "image")).toBe(0); // only true counts
    expect(origFor({}, true, "image")).toBe(1);
    expect(origFor({ gps_read: true }, false, "image")).toBe(1);
  });

  test("round trip under the item key, bound to share and item; decrypting drops fields outside the list again", () => {
    const ik = s.randombytes_buf(32);
    const blob = encryptSharedMeta(s, sharedMetaOf(meta, false), ik, SHARE, ITEM);
    expect(decryptSharedMeta(s, blob, ik, SHARE, ITEM)).toEqual(sharedMetaOf(meta, false));
    expect(() => decryptSharedMeta(s, blob, ik, id("b"), ITEM)).toThrow();
    expect(() => decryptSharedMeta(s, blob, ik, SHARE, id("d"))).toThrow();
    expect(() => decryptSharedMeta(s, blob, s.randombytes_buf(32), SHARE, ITEM)).toThrow();
    const sneaky = encryptSharedMeta(s, { ...sharedMetaOf(meta, true), make: "M", orig: 1 } as any, ik, SHARE, ITEM);
    expect(decryptSharedMeta(s, sneaky, ik, SHARE, ITEM)).toEqual(sharedMetaOf(meta, true));
  });
});

describe("roster", () => {
  const people = () => {
    const owner = signingKeys(s, s.randombytes_buf(32));
    const alice = signingKeys(s, s.randombytes_buf(32));
    const bob = signingKeys(s, s.randombytes_buf(32));
    return { owner, alice, bob };
  };
  const base = (p, over: Partial<Roster> = {}) => {
    const nameEnc = s.randombytes_buf(105);
    const aliceGrant = s.randombytes_buf(GRANT_LEN), bobGrant = s.randombytes_buf(GRANT_LEN);
    const r = buildRoster(s, {
      shareId: SHARE, ownerId: OWNER, kind: "album", seq: 7, epoch: 2, nameEnc,
      members: [
        { userId: BOB, sigPubkey: p.bob.pk, grant: bobGrant, role: ROLE.view },
        { userId: ALICE, sigPubkey: p.alice.pk, grant: aliceGrant, role: ROLE.add },
      ],
      links: [{ linkId: id("9"), wrappedKey: s.randombytes_buf(73), expiresAt: 2 ** 40, hasPassword: true }],
    });
    const roster = { ...r, ...over };
    const bytes = encodeRoster(roster);
    const fps = new Map([[ALICE, fingerprint(s, p.alice.pk)], [BOB, fingerprint(s, p.bob.pk)]]);
    return {
      roster, bytes, nameEnc, aliceGrant, bobGrant,
      input: (who = "alice", extra = {}) => ({
        roster: bytes, sig: sign(s, p.owner, SIGN_LABEL.roster, bytes), shareId: SHARE, ownerId: OWNER, kind: "album" as const, epoch: 2, nameEnc,
        ownerSigPubkey: p.owner.pk, seenSeq: 7, memberFps: fps,
        self: who === "owner" ? { userId: OWNER, fp: fingerprint(s, p.owner.pk) }
          : who === "bob" ? { userId: BOB, fp: fingerprint(s, p.bob.pk), grant: bobGrant }
          : { userId: ALICE, fp: fingerprint(s, p.alice.pk), grant: aliceGrant },
        ...extra,
      }),
    };
  };

  test("encode and decode are inverse; members and links come out sorted", () => {
    const p = people();
    const { roster, bytes } = base(p);
    expect(bytes.length).toBe(16 + 16 + 1 + 8 + 4 + 32 + 2 + 2 * 81 + 2 + 57);
    const d = decodeRoster(bytes);
    expect(d.members.map((m) => m.userId)).toEqual([ALICE, BOB]);
    expect(d.members.map((m) => m.role)).toEqual([ROLE.add, ROLE.view]);
    expect(d.links[0].expiresAt).toBe(2 ** 40);
    expect(d.links[0].hasPassword).toBe(true);
    expect(hex(encodeRoster(d))).toBe(hex(bytes));
    expect(d.seq).toBe(roster.seq);
  });

  test("decode refuses: trailing or missing bytes, unknown kind or role, unsorted or doubled ids, the owner as member", () => {
    const p = people();
    const { bytes } = base(p);
    expect(() => decodeRoster(new Uint8Array([...bytes, 0]))).toThrow();
    expect(() => decodeRoster(bytes.subarray(0, bytes.length - 1))).toThrow();
    const at = (i: number, val: number) => { const b = bytes.slice(); b[i] = val; return b; };
    expect(() => decodeRoster(at(32, 4))).toThrow(); // kind
    expect(() => decodeRoster(at(32, 0))).toThrow();
    const roleAt = 16 + 16 + 1 + 8 + 4 + 32 + 2 + 80;
    expect(() => decodeRoster(at(roleAt, 0))).toThrow();
    expect(() => decodeRoster(at(roleAt, 3))).toThrow();
    expect(() => decodeRoster(at(16 + 16 + 1 + 8 + 4 + 32 + 2 + 2 * 81 + 2 + 56, 2))).toThrow(); // has_password
    // the second member's id made equal to the first's: not strictly sorted
    const dup = bytes.slice();
    dup.set(dup.subarray(79, 95), 79 + 81);
    expect(() => decodeRoster(dup)).toThrow();
    expect(() => encodeRoster({ ...decodeRoster(bytes), members: [...decodeRoster(bytes).members, { ...decodeRoster(bytes).members[0] }] })).toThrow();
    expect(() => encodeRoster({ ...decodeRoster(bytes), members: [{ ...decodeRoster(bytes).members[0], userId: OWNER }] })).toThrow();
    expect(() => encodeRoster({ ...decodeRoster(bytes), members: [{ ...decodeRoster(bytes).members[0], role: 3 }] })).toThrow();
    expect(() => decodeRoster(new Uint8Array(64 * 1024 + 1))).toThrow();
  });

  test("a member's check passes and returns what to show, with their own role", () => {
    const p = people();
    const b = base(p);
    const view = checkRoster(s, b.input());
    expect(view.role).toBe(ROLE.add);
    expect(view.members.map((m) => [m.userId, m.status])).toEqual([[ALICE, "ok"], [BOB, "ok"]]);
    expect(view.links.length).toBe(1);
    expect(checkRoster(s, b.input("bob")).role).toBe(ROLE.view);
    expect(checkRoster(s, b.input("owner")).role).toBe("owner");
    expect(checkRoster(s, b.input("alice", { seenSeq: 0 })).roster.seq).toBe(7);
  });

  const reason = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof RosterError ? e.reason : String(e); } return "passed"; };

  test("refused: another signer, a tampered roster, a flipped signature, rollback, another share, kind or epoch", () => {
    const p = people();
    const b = base(p);
    expect(reason(() => checkRoster(s, b.input("alice", { ownerSigPubkey: p.alice.pk })))).toBe("signature");
    const tampered = b.bytes.slice();
    tampered[tampered.length - 1] ^= 1;
    expect(reason(() => checkRoster(s, b.input("alice", { roster: tampered })))).toBe("signature");
    const sig = sign(s, p.owner, SIGN_LABEL.roster, b.bytes);
    sig[2000] ^= 1;
    expect(reason(() => checkRoster(s, b.input("alice", { sig })))).toBe("signature");
    expect(reason(() => checkRoster(s, b.input("alice", { sig: sign(s, p.owner, SIGN_LABEL.identity, b.bytes) })))).toBe("signature");
    expect(reason(() => checkRoster(s, b.input("alice", { seenSeq: 8 })))).toBe("rollback");
    expect(reason(() => checkRoster(s, b.input("alice", { shareId: id("b") })))).toBe("mismatch");
    expect(reason(() => checkRoster(s, b.input("alice", { ownerId: id("3") })))).toBe("mismatch");
    expect(reason(() => checkRoster(s, b.input("alice", { kind: "selection" })))).toBe("mismatch");
    expect(reason(() => checkRoster(s, b.input("alice", { epoch: 3 })))).toBe("mismatch");
    expect(reason(() => checkRoster(s, b.input("alice", { nameEnc: s.randombytes_buf(105) })))).toBe("name");
  });

  test("refused: not a member, another fingerprint for me, a grant the owner didn't send me", () => {
    const p = people();
    const b = base(p);
    const carol = signingKeys(s, s.randombytes_buf(32));
    expect(reason(() => checkRoster(s, b.input("alice", { self: { userId: id("4"), fp: fingerprint(s, carol.pk), grant: b.aliceGrant } })))).toBe("not_member");
    expect(reason(() => checkRoster(s, b.input("alice", { self: { userId: ALICE, fp: fingerprint(s, carol.pk), grant: b.aliceGrant } })))).toBe("not_member");
    expect(reason(() => checkRoster(s, b.input("alice", { self: { userId: ALICE, fp: fingerprint(s, p.alice.pk), grant: b.bobGrant } })))).toBe("grant");
    expect(reason(() => checkRoster(s, b.input("alice", { self: { userId: ALICE, fp: fingerprint(s, p.alice.pk) } })))).toBe("grant");
  });

  test("a member the server no longer lists shows as left; one with another key as unverified", () => {
    const p = people();
    const b = base(p);
    const fps = new Map([[ALICE, fingerprint(s, p.alice.pk)]]);
    expect(checkRoster(s, b.input("alice", { memberFps: fps })).members.find((m) => m.userId === BOB).status).toBe("left");
    fps.set(BOB, fingerprint(s, signingKeys(s, s.randombytes_buf(32)).pk));
    expect(checkRoster(s, b.input("alice", { memberFps: fps })).members.find((m) => m.userId === BOB).status).toBe("unverified");
    // someone the server lists but the owner didn't sign in: not a member, reported apart
    fps.set(id("5"), fingerprint(s, signingKeys(s, s.randombytes_buf(32)).pk));
    const view = checkRoster(s, b.input("alice", { memberFps: fps }));
    expect(view.unsigned).toEqual([id("5")]);
    expect(view.members.map((m) => m.userId)).toEqual([ALICE, BOB]);
  });

  test("the role is signed: a view-only member's role can't be turned into add without breaking the signature", () => {
    const p = people();
    const b = base(p);
    const roleAt = 16 + 16 + 1 + 8 + 4 + 32 + 2 + 81 + 80; // Bob's role (second entry)
    const forged = b.bytes.slice();
    expect(forged[roleAt]).toBe(ROLE.view);
    forged[roleAt] = ROLE.add;
    expect(reason(() => checkRoster(s, b.input("bob", { roster: forged })))).toBe("signature");
  });
});

describe("vectors (tools/decrypt/testdata/sharing.json, share)", () => {
  const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
  const nonce = (n: number) => seq(n, 24);
  const owner = () => s.from_hex(all.sign.master_key);
  const K = () => s.from_hex(v.share_key);

  test("grant: byte-exact with the fixed encapsulation, opens for the member only", () => {
    const m = kemKeyPair(s, s.from_hex(v.member.master_key));
    expect(b64(s, m.pk)).toBe(v.member.kem_pubkey);
    const g = sealGrant(s, K(), m.pk, v.share_id, v.member.user_id, v.epoch, { encSeed: s.from_hex(v.grant.enc_seed), nonce: s.from_hex(v.grant.nonce) });
    expect(b64(s, g)).toBe(v.grant.blob);
    expect(hex(hash32(s, g))).toBe(v.grant.hash);
    expect(hex(openGrant(s, g, m.sk, v.share_id, v.member.user_id, v.epoch))).toBe(v.share_key);
    expect(() => openGrant(s, g, m.sk, v.share_id, v.owner_id, v.epoch)).toThrow();
    expect(() => openGrant(s, g, m.sk, v.share_id, v.member.user_id, v.epoch + 1)).toThrow();
  });

  test("owner copy, item key wrap, name and shared metadata are byte-exact and open", () => {
    expect(b64(s, wrapOwnShareKey(s, K(), owner(), v.share_id, v.epoch, nonce(0x04)))).toBe(v.owner_copy);
    expect(hex(openOwnShareKey(s, unb64(s, v.owner_copy), owner(), v.share_id, v.epoch))).toBe(v.share_key);
    const ik = s.from_hex(v.item.item_key);
    expect(b64(s, wrapShareItemKey(s, ik, K(), v.share_id, v.epoch, v.item.id, nonce(0x05)))).toBe(v.item.key_wrap);
    expect(hex(unwrapShareItemKey(s, unb64(s, v.item.key_wrap), K(), v.share_id, v.epoch, v.item.id))).toBe(v.item.item_key);
    expect(b64(s, encryptShareName(s, v.name.name, K(), v.share_id, v.epoch, nonce(0x03)))).toBe(v.name.blob);
    expect(decryptShareName(s, unb64(s, v.name.blob), K(), v.share_id, v.epoch)).toBe(v.name.name);
    expect(sharedMetaOf(v.meta.input, false)).toEqual(v.meta.shared);
    expect(sharedMetaOf(v.meta.input, true)).toEqual(v.meta.shared_with_places);
    expect(b64(s, encryptSharedMeta(s, v.meta.shared, ik, v.share_id, v.item.id, nonce(0x08)))).toBe(v.meta.blob);
    expect(decryptSharedMeta(s, unb64(s, v.meta.blob), ik, v.share_id, v.item.id)).toEqual(v.meta.shared);
  });

  test("the roster: decodes, re-encodes byte-exact, its signature verifies, and the member's check passes", () => {
    const bytes = unb64(s, v.roster.payload);
    const r = decodeRoster(bytes);
    expect(hex(encodeRoster(r))).toBe(hex(bytes));
    expect(r.seq).toBe(v.roster.seq);
    expect(hex(r.nameHash)).toBe(v.name.hash);
    const me = r.members.find((m) => m.userId === v.member.user_id);
    expect(hex(me.fp)).toBe(v.member.fp);
    expect(hex(me.grantHash)).toBe(v.grant.hash);
    expect(me.role).toBe(ROLE.add);
    const ownerKeys = signingKeys(s, owner());
    const sig = unb64(s, v.roster.sig);
    expect(hex(sign(s, ownerKeys, SIGN_LABEL.roster, bytes).subarray(0, 1 + ED_SIG_LEN))).toBe(hex(sig.subarray(0, 1 + ED_SIG_LEN)));
    const view = checkRoster(s, {
      roster: bytes, sig, shareId: v.share_id, ownerId: v.owner_id, kind: "album", epoch: v.epoch, nameEnc: unb64(s, v.name.blob),
      ownerSigPubkey: unb64(s, all.sign.sig_pubkey), seenSeq: 5, memberFps: new Map([[v.member.user_id, s.from_hex(v.member.fp)]]),
      self: { userId: v.member.user_id, fp: s.from_hex(v.member.fp), grant: unb64(s, v.grant.blob) },
    });
    expect(view.role).toBe(ROLE.add);
    expect(view.members.map((m) => m.status)).toEqual(["ok", "left"]);
    expect(view.links.map((l) => l.hasPassword)).toEqual([false, true]);
    expect(hex(view.links[1].keyHash)).toBe(hex(hash32(s, unb64(s, all.link.password.wrapped_key))));
  });
});
