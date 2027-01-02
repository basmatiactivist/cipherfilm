import { describe, expect, it } from "vitest";
import { isHexId, randomHex } from "./ids";
import { fromB64, fromB64u, toB64, toB64u } from "./b64";

describe("ids", () => {
  it("makes 32 hex characters from 16 random bytes, a new one each time", () => {
    const a = randomHex(16), b = randomHex(16);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(randomHex(8)).toHaveLength(16);
  });
  it("takes only 32 lowercase hex as an id", () => {
    expect(isHexId("0123456789abcdef0123456789abcdef")).toBe(true);
    for (const x of ["0123456789ABCDEF0123456789abcdef", "0123", "../0123456789abcdef0123456789ab", 7, null]) expect(isHexId(x)).toBe(false);
  });
});

describe("base64 without libsodium", () => {
  it("round-trips, with and without padding, in both alphabets", () => {
    const u = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    expect(toB64(u)).toBe("AAH6+/z9/v8=");
    expect(toB64u(u)).toBe("AAH6-_z9_v8");
    expect([...fromB64("AAH6+/z9/v8=")]).toEqual([...u]);
    expect([...fromB64u("AAH6-_z9_v8")]).toEqual([...u]);
    expect([...fromB64u("AAH6-_z9_v8=")]).toEqual([...u]);
    expect(toB64u(u.buffer)).toBe("AAH6-_z9_v8");
    expect(toB64u(u.subarray(2, 4))).toBe("-vs");
  });
});
