import { beforeAll, describe, expect, it } from "vitest";
import { getSodium, type Sodium } from "./sodium";
import { RosterError } from "./share";
import { mayAdd, verifyShare } from "./shareOpen";
import type { RawShare } from "../shared/shareTypes";

// The plain facts both apps check before the roster (the roster's own checks: share.test.ts), and who may add.
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const ME = "a".repeat(32);
const raw = (o: Partial<RawShare>): RawShare => ({
  id: "b".repeat(32), kind: "album", owner: { user_id: ME, email: "", sig_pubkey: "", identity_sig: "", pubkey: "", kem_pubkey: "" }, state: "owner", role: "view",
  can_add: true, epoch: 1, next_epoch: null, seq: 1, rev: 1, name_enc: "", key: "", roster: "", roster_sig: "", members: [], item_count: 0, created_at: 0, ...o,
});
const ctx = { self: { userId: ME, fp: new Uint8Array(32) }, ownerSigPubkey: new Uint8Array(32), memberFps: new Map(), seenSeq: 0, master: new Uint8Array(32), kemSk: () => new Uint8Array(32) };
const reason = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof RosterError ? e.reason : "other"; } return "none"; };

describe("opening a share", () => {
  it("refuses a kind it doesn't know, before anything else", () => {
    expect(reason(() => verifyShare(s, raw({ kind: "library" as never }), ctx))).toBe("format");
  });
  it("refuses a share the server says this account owns under another owner id", () => {
    expect(reason(() => verifyShare(s, raw({ owner: { ...raw({}).owner, user_id: "c".repeat(32) } }), ctx))).toBe("mismatch");
  });
  it("checks the roster's signature with the owner's key", () => {
    expect(reason(() => verifyShare(s, raw({}), ctx))).toBe("signature");
  });
});

describe("who adds photos", () => {
  it("the server and the signed role both allow it, joined or owner, never to a shared library", () => {
    expect(mayAdd({ can_add: true, state: "joined", kind: "album" }, true)).toBe(true);
    expect(mayAdd({ can_add: true, state: "owner", kind: "selection" }, true)).toBe(true);
    for (const [r, signed] of [[{ can_add: false, state: "joined", kind: "album" }, true], [{ can_add: true, state: "joined", kind: "album" }, false],
      [{ can_add: true, state: "invited", kind: "album" }, true], [{ can_add: true, state: "owner", kind: "partner" }, true]] as const) expect(mayAdd(r, signed)).toBe(false);
  });
});
