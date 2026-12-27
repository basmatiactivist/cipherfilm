import { describe, expect, it } from "vitest";
import { anyLost, dropPassed, expired, keyDue, lostAccess, markedDue, parseDueMarks } from "./rotationDue";

// The rule both apps use for an album's new key (docs/SHARING.md section 3.8): the owner's device decides, from its
// own notes and the roster it signed, never from the server's needs_rotation alone.
const A = "a".repeat(32), B = "b".repeat(32), L1 = "1".repeat(32), L2 = "2".repeat(32), S = "c".repeat(32);
const roster = (links: { linkId: string; expiresAt: number }[] = [{ linkId: L1, expiresAt: 0 }]) => ({
  members: [{ userId: A }, { userId: B }], links,
}) as never;
const share = (over: Partial<Parameters<typeof keyDue>[1]> = {}) => ({ id: S, kind: "album", epoch: 3, hint: false, roster: roster(), listedMembers: [A, B], listedLinks: [L1], ...over });

describe("rotationDue", () => {
  it("an expiry of 0 never passes; one at or before now has", () => {
    expect([expired(0, 100), expired(100, 100), expired(101, 100)]).toEqual([false, true, false]);
  });

  it("lostAccess: signed members and links the server no longer lists, and signed links past their expiry", () => {
    const l = lostAccess(roster([{ linkId: L1, expiresAt: 50 }, { linkId: L2, expiresAt: 0 }]), { members: [A], links: [L1] }, 100);
    expect(l).toEqual({ members: [B], links: [L2], expired: [L1] });
    expect(anyLost(lostAccess(roster(), { members: [A, B, "x"], links: [L1, "y"] }, 100))).toBe(false); // extra listings aren't lost access
  });

  it("nothing lost, no note, no hint: not due", () => {
    expect(keyDue({}, share(), 100)).toEqual({ due: false, marks: {}, changed: false });
  });

  it("the server's hint alone still counts", () => {
    expect(keyDue({}, share({ hint: true }), 100).due).toBe(true);
  });

  it("an unlisted signed member makes it due and is noted at this epoch", () => {
    const d = keyDue({}, share({ listedMembers: [A] }), 100);
    expect(d).toEqual({ due: true, marks: { [S]: 3 }, changed: true });
    // the next roster no longer names them: the note keeps it due
    expect(keyDue(d.marks, share({ roster: { members: [{ userId: A }], links: [{ linkId: L1, expiresAt: 0 }] } as never, listedMembers: [A] }), 100).due).toBe(true);
  });

  it("an unlisted or expired signed link makes it due", () => {
    expect(keyDue({}, share({ listedLinks: [] }), 100).due).toBe(true);
    expect(keyDue({}, share({ roster: roster([{ linkId: L1, expiresAt: 99 }]) }), 100).due).toBe(true);
  });

  it("a note holds until the epoch is above it, then goes", () => {
    expect(keyDue({ [S]: 3 }, share(), 100).due).toBe(true);
    expect(keyDue({ [S]: 3 }, share(), 100).changed).toBe(false);
    expect(keyDue({ [S]: 3 }, share({ epoch: 4 }), 100)).toEqual({ due: false, marks: {}, changed: true });
    expect([markedDue({ [S]: 3 }, S, 3), markedDue({ [S]: 3 }, S, 4), markedDue({}, S, 1)]).toEqual([true, false, false]);
  });

  it("dropPassed: only the shares passed in drop their notes, and only once their epoch is above", () => {
    const m = { [S]: 3, [A]: 5 };
    expect(dropPassed(m, [])).toEqual({ marks: m, changed: false });
    expect(dropPassed(m, [{ id: S, epoch: 3 }, { id: A, epoch: 2 }])).toEqual({ marks: m, changed: false });
    expect(dropPassed(m, [{ id: S, epoch: 4 }])).toEqual({ marks: { [A]: 5 }, changed: true });
    expect(m).toEqual({ [S]: 3, [A]: 5 }); // never in place
  });

  it("a partner share (a shared library): a member who lost access makes it due, as for an album", () => {
    expect(keyDue({}, share({ kind: "partner", listedMembers: [A] }), 100)).toEqual({ due: true, marks: { [S]: 3 }, changed: true });
    expect(keyDue({}, share({ kind: "partner" }), 100).due).toBe(false);
  });

  it("a selection: only the server's hint (it never grows, and has no members)", () => {
    expect(keyDue({ [S]: 3 }, share({ kind: "selection", listedLinks: [] }), 100)).toEqual({ due: false, marks: { [S]: 3 }, changed: false });
  });

  it("stored notes: only well-formed entries are read", () => {
    expect(parseDueMarks(JSON.stringify({ [S]: 2, bad: 3, [A]: -1, [B]: 1.5 }))).toEqual({ [S]: 2 });
    expect(parseDueMarks("not json")).toEqual({});
    expect(parseDueMarks(null)).toEqual({});
  });
});
