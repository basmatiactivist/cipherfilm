import { beforeEach, describe, expect, it, vi } from "vitest";

// Argon2 on the phone (kdf-async.ts): a native crypto_pwhash that fails (libsodium couldn't allocate the memory, so
// CfNativeModule.kt's check throws) reaches the sign-in screen as a plain sentence in the phone's language, and is
// still known as a memory failure, so a sign-in leaves its raise out on it (@crypto/account loginProofs).
const native = vi.hoisted(() => ({ fail: false }));
vi.mock("@crypto/sodium", async () => {
  const real = (await import("libsodium-wrappers-sumo")).default;
  await real.ready;
  return {
    getSodium: async () => ({ ...real, crypto_pwhash: (...a: unknown[]) => {
      if (native.fail) throw new Error("pwhash failed"); // as CodedException("ERR_SODIUM", "pwhash failed")
      return (real.crypto_pwhash as (...x: unknown[]) => Uint8Array)(...a);
    } }),
    b64: (s: typeof real, u: Uint8Array) => s.to_base64(u, s.base64_variants.URLSAFE_NO_PADDING),
    unb64: (s: typeof real, t: string) => s.from_base64(t, s.base64_variants.URLSAFE_NO_PADDING),
  };
});

const { deriveAsync, pwhashAsync, phoneKdfError } = await import("./kdf-async");
const { isKdfMemoryError, KdfMemoryError } = await import("@crypto/kdf");
const { setLang } = await import("../i18n");
const kdf = { alg: "argon2id13" as const, v: 1 as const, ops: 2, mem: 32 << 20, salt: "AAAAAAAAAAAAAAAAAAAAAA" };

describe("Argon2 short of memory on the phone", () => {
  beforeEach(() => { native.fail = false; setLang("en"); });

  it("derives as usual while the native call works", async () => {
    const { authKey, kek } = await deriveAsync("pw", kdf);
    expect(authKey.length).toBe(32);
    expect(kek.length).toBe(32);
  });

  it("says so in English and German, and stays a memory failure", async () => {
    native.fail = true;
    const e = await deriveAsync("pw", kdf).catch((x) => x);
    expect(e.message).toBe("This phone didn't have enough free memory to check the password. Close other apps and try again.");
    expect(isKdfMemoryError(e)).toBe(true);
    setLang("de");
    const d = await pwhashAsync("pw", new Uint8Array(16), 2, 32 << 20).catch((x) => x);
    expect(d.message).toBe("Diesem Handy fehlte freier Arbeitsspeicher, um das Passwort zu prüfen. Schließen Sie andere Apps und versuchen Sie es noch einmal.");
    expect(isKdfMemoryError(d)).toBe(true);
  });

  it("other failures pass unchanged", async () => {
    native.fail = true;
    await expect(deriveAsync("pw", { ...kdf, salt: "AAAA" })).rejects.toThrow("unsupported kdf params");
    const other = new Error("x");
    expect(phoneKdfError(other)).toBe(other);
    expect(isKdfMemoryError(phoneKdfError(new KdfMemoryError()))).toBe(true);
  });
});
