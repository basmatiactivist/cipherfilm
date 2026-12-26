import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSodium, unb64, type Sodium } from "./crypto/sodium";
import { kemKeyPair } from "./crypto/sealed";
import { kemPossessionMac } from "./crypto/sign";
import { mem, type Me } from "./state";
import { accountMe } from "./test-account";
import { forgetKemSync, syncKemPubkey } from "./kem";

// After an unlock the browser sets the account's X-Wing public key on the server when it's missing or another one,
// with the answer to the server's challenge sealed to the account's X25519 key (a stolen session alone can't).
let s: Sodium;
let puts: { path: string; body: any }[] = [];
let answer = 204;
let secret: Uint8Array | null = null;
const master = new Uint8Array(32).fill(9);
const me = (kem_pubkey?: string, session_id = "s1") => ({ ...accountMe(s, master, { id: "u1", email: "a@b.org", role: "user" }), session_id, kem_pubkey } as unknown as Me);

beforeEach(async () => {
  s = await getSodium();
  puts = [];
  answer = 204;
  secret = null;
  forgetKemSync();
  mem.masterKey = master;
  mem.me = me("");
  vi.stubGlobal("window", { dispatchEvent: () => true });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/me/kem-pubkey/challenge") {
      secret = s.randombytes_buf(32);
      const sealed = s.crypto_box_seal(secret, accountMe(s, master).publicKey);
      return new Response(JSON.stringify({ challenge: s.to_base64(sealed, s.base64_variants.URLSAFE_NO_PADDING) }), { status: 200 });
    }
    puts.push({ path, body: JSON.parse(init.body as string) });
    return new Response(answer === 204 ? null : JSON.stringify({ error: "x" }), { status: answer });
  });
});
afterEach(() => { vi.unstubAllGlobals(); mem.masterKey = null; mem.me = null; });

describe("the account's X-Wing public key", () => {
  it("is set when missing, with the answer to the challenge for this key, once per session, and kept locally", async () => {
    const kp = kemKeyPair(s, master);
    const pk = s.to_base64(kp.pk, s.base64_variants.URLSAFE_NO_PADDING);
    await syncKemPubkey(mem.me!, master);
    expect(puts.map((p) => [p.path, p.body.kem_pubkey])).toEqual([["/api/me/kem-pubkey", pk]]);
    expect(unb64(s, puts[0].body.possession)).toEqual(kemPossessionMac(s, secret!, "u1", kp.pk));
    expect(mem.me!.kem_pubkey).toBe(pk);
    mem.me = me("");
    await syncKemPubkey(mem.me, master); // an unlock again in the same session
    expect(puts).toHaveLength(1);
  });

  it("is left alone when the server has the right one, replaced (with the answer) when it has another", async () => {
    const pk = s.to_base64(kemKeyPair(s, master).pk, s.base64_variants.URLSAFE_NO_PADDING);
    await syncKemPubkey(me(pk), master);
    expect(puts).toHaveLength(0);
    await syncKemPubkey(me(pk.slice(0, -2) + "AA", "s2"), master);
    expect(puts).toHaveLength(1);
    expect(typeof puts[0].body.possession).toBe("string");
  });

  it("a failure is quiet, and tried again at the next unlock of the same session", async () => {
    answer = 403;
    await expect(syncKemPubkey(me(undefined), master)).resolves.toBeUndefined();
    expect(puts).toHaveLength(1);
    // without it the phone's background backup writes nothing: the next unlock tries again, not only the next session
    answer = 204;
    await syncKemPubkey(me(undefined), master);
    expect(puts).toHaveLength(2);
    await syncKemPubkey(me(undefined), master);
    expect(puts).toHaveLength(2); // done: once per session again
  });
});
