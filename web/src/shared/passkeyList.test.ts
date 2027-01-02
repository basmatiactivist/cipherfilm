import { describe, expect, it } from "vitest";
import { mergePasskeys, passkeyUses, type Passkey, type SigninPasskey } from "./passkeyList";

// Account › Passkeys: one list of the two the server keeps (sign-in passkeys, second steps), one passkey for both shown
// once with both uses.
const k = (id: string, cred: string | undefined, created: number, extra: Partial<Passkey> = {}): Passkey =>
  ({ id, ...(cred ? { cred_id: cred } : {}), name: "Key " + id, rp_id: "photos.example", here: true, created_at: created, last_used_at: 0, ...extra });

describe("mergePasskeys", () => {
  it("shows a passkey in both lists once, with both uses", () => {
    const signin: SigninPasskey[] = [k("s1", "C1", 10, { last_used_at: 50 }), k("s2", "C2", 30)];
    const steps: Passkey[] = [k("t1", "C1", 11, { last_used_at: 70 }), k("t2", "C3", 20)];
    const l = mergePasskeys(signin, steps);
    expect(l.map((x) => [x.key, x.signin?.id, x.step?.id])).toEqual([["s:s1", "s1", "t1"], ["t:t2", undefined, "t2"], ["s:s2", "s2", undefined]]);
    expect(l[0].created_at).toBe(10);
    expect(l[0].last_used_at).toBe(70);
    expect(l.map(passkeyUses)).toEqual(["both", "step", "signin"]);
  });

  it("matches nothing without the credential id (a server before 2.18), never by name", () => {
    const l = mergePasskeys([k("s1", undefined, 10)], [{ ...k("t1", undefined, 10), name: "Key s1" }]);
    expect(l).toHaveLength(2);
    expect(l.every((x) => !(x.signin && x.step))).toBe(true);
  });

  it("doesn't match another account's or a different passkey's id", () => {
    expect(mergePasskeys([k("s1", "C1", 1)], [k("t1", "C2", 1)])).toHaveLength(2);
    expect(mergePasskeys([], [])).toEqual([]);
  });
});
