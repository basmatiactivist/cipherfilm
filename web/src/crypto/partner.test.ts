// @ts-nocheck (reads the vectors with Node APIs; only ever runs under vitest)
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { b64, getSodium, unb64, type Sodium } from "./sodium";
import {
  checkPartnerSettings, decryptPartnerSettings, encryptPartnerSettings, newPartnerSettings, PartnerRollback, partnerWants, planCatchUp,
  type PartnerCandidate, type PartnerRow,
} from "./partner";
import { checkRoster, decodeRoster, encodeRoster, hash32, ROLE, RosterError } from "./share";
import { fingerprint, signingKeys, sign, SIGN_LABEL } from "./sign";

const all = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/sharing.json", import.meta.url), "utf8"));
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const SHARE = "7a".repeat(16);
const ME = "a".repeat(32);
const DAY = 86_400_000;
const c = (id: string, over: Partial<PartnerCandidate> = {}): PartnerCandidate => ({ id, ready: true, trashed: false, locked: false, archived: false, capture: 10 * DAY, ...over });
const id = (n: number) => n.toString(16).padStart(32, "0");
const row = (i: string, over: Partial<PartnerRow> = {}): PartnerRow => ({ id: i, own: true, place: false, ...over });

describe("the settings document", () => {
  test("round trip, bound to the account, and older versions refused", () => {
    const master = s.randombytes_buf(32);
    const d = { ...newPartnerSettings(SHARE, 5 * DAY, ["0011223344556677"], true), v: 3 };
    const blob = encryptPartnerSettings(s, d, master, ME);
    expect(decryptPartnerSettings(s, blob, master, ME, 3)).toEqual(d);
    expect(() => decryptPartnerSettings(s, blob, master, ME, 4)).toThrow(PartnerRollback);
    expect(() => decryptPartnerSettings(s, blob, master, "b".repeat(32), 0)).toThrow();
    expect(() => decryptPartnerSettings(s, blob, s.randombytes_buf(32), ME, 0)).toThrow();
    const flipped = blob.slice(); flipped[40] ^= 1;
    expect(() => decryptPartnerSettings(s, flipped, master, ME, 0)).toThrow();
  });

  test("checked strictly", () => {
    const ok = { v: 1, s: SHARE, since: 0, people: [], places: false };
    expect(checkPartnerSettings(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, v: 0 }, { ...ok, s: "x" }, { ...ok, since: -1 }, { ...ok, since: 1.5 }, { ...ok, places: "no" }, { ...ok, people: "a" },
      { ...ok, people: ["a b"] }, { ...ok, people: ["a", "a"] }, { ...ok, people: Array.from({ length: 51 }, (_, i) => `p${i}`) },
      { ...ok, extra: 1 }, { v: 1, s: SHARE, since: 0, people: [] }, null, [], "x",
    ]) expect(() => checkPartnerSettings(bad)).toThrow();
  });

  test("vector (tools/decrypt/testdata/sharing.json, partner): byte-exact, and its roster is a view-only partner roster", () => {
    const p = all.partner;
    const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
    const master = s.from_hex(all.sign.master_key);
    expect(b64(s, encryptPartnerSettings(s, p.doc, master, p.user_id, seq(0x0c, 24)))).toBe(p.blob);
    expect(decryptPartnerSettings(s, unb64(s, p.blob), master, p.user_id, 2)).toEqual(p.doc);
    const r = decodeRoster(unb64(s, p.roster.payload));
    expect(r.kind).toBe("partner");
    expect(r.members.map((m) => m.role)).toEqual([ROLE.view]);
    expect(r.links).toEqual([]);
  });
});

describe("the roster of a partner share", () => {
  test("a member may only view, and there are no links", () => {
    const owner = signingKeys(s, s.randombytes_buf(32));
    const memberKeys = signingKeys(s, s.randombytes_buf(32));
    const member = "b".repeat(32);
    const grant = s.randombytes_buf(1213);
    const nameEnc = s.randombytes_buf(100);
    const base = { shareId: SHARE, ownerId: ME, kind: "partner" as const, seq: 2, epoch: 1, nameHash: hash32(s, nameEnc), links: [] };
    const check = (role: 1 | 2, links = []) => {
      const p = encodeRoster({ ...base, links, members: [{ userId: member, fp: fingerprint(s, memberKeys.pk), grantHash: hash32(s, grant), role }] });
      return checkRoster(s, {
        roster: p, sig: sign(s, owner, SIGN_LABEL.roster, p), shareId: SHARE, ownerId: ME, kind: "partner", epoch: 1, nameEnc, ownerSigPubkey: owner.pk,
        seenSeq: 0, self: { userId: member, fp: fingerprint(s, memberKeys.pk), grant }, memberFps: new Map(),
      });
    };
    expect(check(ROLE.view).role).toBe(ROLE.view);
    expect(() => check(ROLE.add)).toThrow(RosterError);
    expect(() => check(ROLE.view, [{ linkId: "c".repeat(32), keyHash: s.randombytes_buf(32), expiresAt: 0, hasPassword: false }])).toThrow(RosterError);
  });
});

describe("what belongs in the share", () => {
  const st = newPartnerSettings(SHARE);
  test("never the locked folder, the trash, the archive, unfinished or unreadable items", () => {
    expect(partnerWants(c(id(1)), st, null)).toBe(true);
    for (const over of [{ locked: true }, { trashed: true }, { archived: true }, { ready: false }]) expect(partnerWants(c(id(1), over), st, null)).toBe(false);
  });
  test("from the start date on", () => {
    const since = newPartnerSettings(SHARE, 10 * DAY);
    expect(partnerWants(c(id(1), { capture: 10 * DAY }), since, null)).toBe(true);
    expect(partnerWants(c(id(1), { capture: 10 * DAY - 1 }), since, null)).toBe(false);
    expect(partnerWants(c(id(1), { capture: NaN }), since, null)).toBe(false);
  });
  test("only the chosen people, and nothing while they aren't known here", () => {
    const people = newPartnerSettings(SHARE, 0, ["0011223344556677"]);
    expect(partnerWants(c(id(1)), people, new Set([id(1)]))).toBe(true);
    expect(partnerWants(c(id(2)), people, new Set([id(1)]))).toBe(false);
    expect(partnerWants(c(id(1)), people, null)).toBe(false);
  });
});

describe("the catch-up plan", () => {
  const st = newPartnerSettings(SHARE);
  test("a motion photo's video follows its photo in, right after it, and out again", () => {
    const vid = (n: number, of: number, over: Partial<PartnerCandidate> = {}) => c(id(n), { motionOf: id(of), goesAlong: true, capture: 1, ...over });
    const lib = [c(id(1), { capture: 5 }), vid(2, 1), c(id(3), { capture: 9 }), vid(4, 3, { goesAlong: false }), c(id(5), { capture: 1, archived: true }), vid(6, 5)];
    const p = planCatchUp(lib, [], st, null);
    // 4 may not go along (a place not included, or its photo's date or place changed); 6's photo isn't shared
    expect(p.add).toEqual([id(3), id(1), id(2)]);
    // rows of videos whose photo left, may no longer go along, or that name a photo not in the library: taken out
    const rows = [row(id(1)), row(id(2)), row(id(4)), row(id(6)), row(id(7))];
    const out = planCatchUp([...lib, vid(7, 99)], rows, st, null);
    expect(out.remove).toEqual([id(4), id(6), id(7)]);
    expect(out.add).toEqual([id(3)]);
    // the photo leaves (trash, locked folder, before the date): its video goes too
    const gone = planCatchUp([c(id(1), { trashed: true }), vid(2, 1)], [row(id(1)), row(id(2))], st, null);
    expect(gone.remove).toEqual([id(1), id(2)]);
  });
  test("a motion photo's video is judged by its photo for the date and the people", () => {
    const people = newPartnerSettings(SHARE, 10 * DAY, ["0011223344556677"]);
    const lib = [c(id(1), { capture: 10 * DAY }), c(id(2), { motionOf: id(1), goesAlong: true, capture: 0 })];
    expect(planCatchUp(lib, [], people, new Set([id(1)])).add).toEqual([id(1), id(2)]);
    expect(planCatchUp(lib, [], people, new Set([id(2)])).add).toEqual([]);
    // people chosen but not known here: nothing added, the video's row stays with its photo's
    expect(planCatchUp(lib, [row(id(1)), row(id(2))], people, null)).toEqual({ add: [], remove: [], narrow: [], more: false });
  });
  test("adds what's missing newest first, takes out what isn't wanted, and is bounded", () => {
    const lib = [c(id(1), { capture: 1 }), c(id(2), { capture: 3 }), c(id(3), { capture: 2 }), c(id(4), { locked: true }), c(id(5), { archived: true })];
    const rows = [row(id(1)), row(id(4)), row(id(5)), row(id(9)), row(id(3), { own: false })];
    const p = planCatchUp(lib, rows, st, null, { add: 1, remove: 10 });
    expect(p.add).toEqual([id(2)]); // 3 is a row, but not its own: taken out, and added again with its own key
    expect(p.remove).toEqual([id(3), id(4), id(5), id(9)]);
    expect(p.more).toBe(true);
    const again = planCatchUp(lib, rows, st, null);
    expect(again.add).toEqual([id(2), id(3)]);
    expect(again.more).toBe(false);
  });
  test("once in step, a run does nothing (idempotent)", () => {
    const lib = [c(id(1)), c(id(2))];
    const p = planCatchUp(lib, [row(id(1)), row(id(2))], st, null);
    expect(p).toEqual({ add: [], remove: [], narrow: [], more: false });
  });
  test("resumes where a bounded run stopped", () => {
    const lib = Array.from({ length: 5 }, (_, i) => c(id(i + 1), { capture: i }));
    let rows: PartnerRow[] = [];
    let runs = 0;
    for (;;) {
      const p = planCatchUp(lib, rows, st, null, { add: 2, remove: 2 });
      rows = [...rows, ...p.add.map((x) => row(x))];
      runs++;
      if (!p.more) break;
    }
    expect(runs).toBe(3);
    expect(rows.map((r) => r.id).sort()).toEqual(lib.map((x) => x.id).sort());
  });
  test("places off: rows that carry a place are written again without it", () => {
    expect(planCatchUp([c(id(1))], [row(id(1), { place: true })], st, null).narrow).toEqual([id(1)]);
    expect(planCatchUp([c(id(1))], [row(id(1), { place: true })], { ...st, places: true }, null).narrow).toEqual([]);
  });
  test("a narrower setting takes out what no longer fits; people unknown here add nothing but take out nothing wanted", () => {
    const lib = [c(id(1), { capture: 5 * DAY }), c(id(2), { capture: 20 * DAY })];
    const p = planCatchUp(lib, [row(id(1)), row(id(2))], newPartnerSettings(SHARE, 10 * DAY), null);
    expect(p.remove).toEqual([id(1)]);
    const people = newPartnerSettings(SHARE, 0, ["0011223344556677"]);
    const q = planCatchUp(lib, [row(id(1))], people, new Set([id(1), id(2)]));
    expect(q).toEqual({ add: [id(2)], remove: [], narrow: [], more: false });
    const unknown = planCatchUp([...lib, c(id(3), { locked: true })], [row(id(1)), row(id(3))], people, null);
    expect(unknown).toEqual({ add: [], remove: [id(3)], narrow: [], more: false });
  });
});
