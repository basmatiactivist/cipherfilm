import { describe, expect, it, vi } from "vitest";

// Verify encryption is a private screen: a link to it (cipherfilm://verify) while locked or signed out is closed by the
// root layout, and the person it was opened for is forgotten at every lock and sign-out.
const { wipers } = vi.hoisted(() => ({ wipers: [] as ((how: "locked" | "ended") => void)[] }));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("./session", () => ({ onWipe: (f: (how: "locked" | "ended") => void) => { wipers.push(f); } }));

import { openVerify, verifyTarget } from "./verifyTarget";
import { mustLeave, routeNames } from "./privateRoutes";

describe("Verify encryption at lock and sign-out", () => {
  it("is closed while locked or signed out, also when it is the only screen (opened by a link)", () => {
    expect(mustLeave("locked", routeNames({ routes: [{ name: "verify" }] }))).toBe(true);
    expect(mustLeave("signedOut", ["verify"])).toBe(true);
    expect(mustLeave("unlocked", ["verify"])).toBe(false);
  });

  it("forgets the person it was opened for at a lock and at sign-out", () => {
    for (const how of ["locked", "ended"] as const) {
      openVerify({ person: { identity: null, pin: "bad", compared: false }, email: "p@example.test" });
      expect(verifyTarget()?.email).toBe("p@example.test");
      for (const f of wipers) f(how);
      expect(verifyTarget()).toBeNull();
    }
  });
});
