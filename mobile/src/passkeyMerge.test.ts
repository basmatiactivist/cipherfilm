import { describe, expect, it, vi } from "vitest";

vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: {} }));
vi.mock("./api", () => ({ api: async () => ({}), server: () => "https://photos.example.org" }));
vi.mock("./i18n", () => ({ t: (s: string) => s }));
const { mergePasskeys, passkeyUse } = await import("./passkeys");

const k = (id: string, cred: string | undefined, created: number, used = 0) => ({ id, cred_id: cred, name: id, rp_id: "photos.example.org", here: true, created_at: created, last_used_at: used });

describe("one list of the account's passkeys", () => {
  it("shows a passkey in both lists (same credential id) once, used for both", () => {
    const l = mergePasskeys([k("s1", "C", 20, 30)], [k("t1", "C", 10, 50), k("t2", "D", 5)]);
    expect(l.map((x) => x.key)).toEqual(["t:t2", "s:s1"]);
    expect(l[1].signin?.id).toBe("s1");
    expect(l[1].step?.id).toBe("t1");
    expect(l[1].created_at).toBe(10);
    expect(l[1].last_used_at).toBe(50);
    expect(passkeyUse(l[1])).toBe("Signs in, and is a second step");
    expect(passkeyUse(l[0])).toBe("Second step after the password");
  });
  it("matches nothing without credential ids (an older server): each passkey keeps its one use", () => {
    const l = mergePasskeys([k("s1", undefined, 1)], [k("t1", undefined, 2)]);
    expect(l).toHaveLength(2);
    expect(passkeyUse(l[0])).toBe("Signs in without the password");
    expect(l.every((x) => !(x.signin && x.step))).toBe(true);
  });
});
