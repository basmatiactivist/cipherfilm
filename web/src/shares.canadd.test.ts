import { describe, expect, it } from "vitest";
import { mayAdd } from "./shares";

// The same rule as the phone's (mobile/src/shares.ts openShare): an invitation not yet accepted and a shared library
// never offer adding, whatever the server's can_add says.
describe("who may add to a share", () => {
  it("only a joined or owned album with a signed role that adds", () => {
    expect(mayAdd({ can_add: true, state: "joined", kind: "album" }, true)).toBe(true);
    expect(mayAdd({ can_add: true, state: "owner", kind: "album" }, true)).toBe(true);
    expect(mayAdd({ can_add: true, state: "invited", kind: "album" }, true)).toBe(false);
    expect(mayAdd({ can_add: true, state: "owner", kind: "partner" }, true)).toBe(false);
    expect(mayAdd({ can_add: true, state: "joined", kind: "album" }, false)).toBe(false);
    expect(mayAdd({ can_add: false, state: "owner", kind: "album" }, true)).toBe(false);
  });
});
