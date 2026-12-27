import { describe, expect, it, vi } from "vitest";

// The suggestion to free up space after a backup (freeSpaceOffer.ts): shown when backed-up files are still on the
// phone, put away for a week by "Not now" (then only back with new uploads), never again after "Don't ask again".
const files = vi.hoisted(() => new Map<string, string>());
const signOuts = vi.hoisted(() => [] as (() => unknown)[]);
vi.mock("expo-file-system", () => {
  class File {
    uri: string;
    constructor(parent: unknown, name: string) { this.uri = `${typeof parent === "string" ? parent : (parent as { uri: string }).uri}/${name}`; }
    get exists() { return files.has(this.uri); }
    async text() { return files.get(this.uri)!; }
    async write(v: string) { files.set(this.uri, v); }
  }
  return { File, Paths: { document: "/doc" } };
});
vi.mock("./session", () => ({ onSignOut: (f: () => unknown) => { signOuts.push(f); } }));

const o = await import("./freeSpaceOffer");
const { EMPTY, WEEK, noteSafe, noteRemoved, shouldOffer, putAway, opened, setNever, readOffer } = o;
const DAY = 86400_000;
const T = 1_800_000_000_000;

describe("the free-up-space suggestion", () => {
  it("shows once backed-up files are on the phone, for that account only", () => {
    expect(shouldOffer(EMPTY, "u1", T)).toBe(false);
    const s = noteSafe(EMPTY, "u1", 3);
    expect(s.pending).toBe(3);
    expect(shouldOffer(s, "u1", T)).toBe(true);
    expect(shouldOffer(s, "u2", T)).toBe(false);
    expect(shouldOffer(s, undefined, T)).toBe(false);
    // more add up; nothing (or nonsense) changes nothing
    expect(noteSafe(s, "u1", 2).pending).toBe(5);
    expect(noteSafe(s, "u1", 0)).toBe(s);
    expect(noteSafe(s, "u1", Number.NaN)).toBe(s);
    // another account on this phone starts from nothing
    expect(noteSafe(s, "u2", 1)).toMatchObject({ userId: "u2", pending: 1 });
  });

  it("goes away with the files removed right after the upload", () => {
    const s = noteSafe(EMPTY, "u1", 2);
    expect(shouldOffer(noteRemoved(s, "u1", 2), "u1", T)).toBe(false);
    expect(noteRemoved(s, "u1", 5).pending).toBe(0);
    expect(noteRemoved(s, "u2", 2)).toBe(s);
  });

  it("is put away for a week by Not now, then back only with new uploads", () => {
    const away = putAway(noteSafe(EMPTY, "u1", 4), T);
    expect(shouldOffer(away, "u1", T + DAY)).toBe(false);
    expect(shouldOffer(away, "u1", T + WEEK + DAY)).toBe(false); // nothing new: stays away
    const more = noteSafe(away, "u1", 1);
    expect(shouldOffer(more, "u1", T + 3 * DAY)).toBe(false); // new, but within the week
    expect(shouldOffer(more, "u1", T + WEEK)).toBe(true);
    expect(more.pending).toBe(5); // the card counts all still waiting since Free up space was last opened
  });

  it("counts from nothing once Free up space was opened, and waits a week", () => {
    const s = opened(noteSafe(EMPTY, "u1", 4), T);
    expect(s.pending).toBe(0);
    expect(shouldOffer(noteSafe(s, "u1", 2), "u1", T + DAY)).toBe(false);
    expect(shouldOffer(noteSafe(s, "u1", 2), "u1", T + WEEK)).toBe(true);
  });

  it("never shows after Don't ask again, until turned on again", () => {
    const off = setNever(noteSafe(EMPTY, "u1", 4), true);
    expect(shouldOffer(off, "u1", T)).toBe(false);
    expect(shouldOffer(noteSafe(off, "u1", 10), "u1", T + 10 * WEEK)).toBe(false);
    expect(shouldOffer(setNever(off, false), "u1", T)).toBe(true);
  });

  it("reads a malformed file as nothing pending", () => {
    expect(readOffer(null)).toEqual({ pending: 0, fresh: 0, userId: undefined, quietSince: undefined, never: undefined });
    expect(readOffer({ userId: 5, pending: -3, fresh: "x", never: "yes" })).toMatchObject({ userId: undefined, pending: 0, fresh: 0, never: undefined });
    expect(readOffer({ userId: "u1", pending: 2.7, fresh: 1, quietSince: T, never: true })).toEqual({ userId: "u1", pending: 2, fresh: 1, quietSince: T, never: true });
  });

  it("is kept on the phone as counts only, and a sign-out forgets them but keeps Don't ask again", async () => {
    await o.updateOffer((s) => noteSafe(s, "u1", 3));
    await o.updateOffer((s) => setNever(s, true));
    const saved = files.get("/doc/free-space-offer.json")!;
    expect(JSON.parse(saved)).toEqual({ userId: "u1", pending: 3, fresh: 3, never: true });
    // a failing change doesn't throw (a backup must never break over it)
    await expect(o.updateOffer(() => { throw new Error("x"); })).resolves.toBeUndefined();
    for (const f of signOuts) await f();
    expect(JSON.parse(files.get("/doc/free-space-offer.json")!)).toEqual({ pending: 0, fresh: 0, never: true });
  });
});
