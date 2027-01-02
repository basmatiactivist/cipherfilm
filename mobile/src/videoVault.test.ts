import { describe, expect, it } from "vitest";
import { getSodium } from "@crypto/sodium";
import { CHUNK, SEG_PLAIN, segmentCount } from "@crypto/file";
import { CTX } from "@crypto/kdf";

// The native player decrypts videos itself (VideoVault.kt, Segments.decrypt), apart from the shared crypto code: its
// layout constants are checked here against the shared file format (web/src/crypto/file.ts) and the test vectors the
// web client and the Go decrypt tool read (tools/decrypt/testdata/vectors.json), so the two can't drift apart silently.
async function read(): Promise<{ kt: string; vectors: { files: { size: number; count: number; segment0: string }[] } }> {
  // @ts-ignore: runs in Node (vitest), where the app's types have no node:fs
  const { readFileSync } = await import("node:fs");
  const kt = readFileSync(new URL("../modules/cf-native/android/src/main/java/app/cipherfilm/cfnative/VideoVault.kt", import.meta.url), "utf8");
  const vectors = JSON.parse(readFileSync(new URL("../../tools/decrypt/testdata/vectors.json", import.meta.url), "utf8"));
  return { kt, vectors };
}

/** `private const val NAME = 4 * 1024 * 1024` in Segments, worked out. */
function constant(kt: string, name: string): number {
  const m = kt.match(new RegExp(String.raw`const val ${name} = ([\d *]+)\n`));
  if (!m) throw new Error(`no ${name} in VideoVault.kt`);
  return m[1].split("*").reduce((a, f) => a * Number(f.trim()), 1);
}

describe("the native video decryption's layout", () => {
  it("has the shared format's segment and chunk sizes, header, tag bytes and final tag", async () => {
    const { kt } = await read();
    // libsodium's own constants (the app's Sodium type lists only what the app calls)
    const s = (await getSodium()) as unknown as Record<string, number>;
    expect(constant(kt, "SEG")).toBe(SEG_PLAIN);
    expect(constant(kt, "CHUNK")).toBe(CHUNK);
    expect(constant(kt, "HEADER")).toBe(s.crypto_secretstream_xchacha20poly1305_HEADERBYTES);
    expect(constant(kt, "ABYTES")).toBe(s.crypto_secretstream_xchacha20poly1305_ABYTES);
    expect(constant(kt, "TAG_FINAL")).toBe(s.crypto_secretstream_xchacha20poly1305_TAG_FINAL);
  });

  it("derives the segment keys and binds the chunks as the shared code does", async () => {
    const { kt } = await read();
    expect(kt).toContain(`"${CTX.itemSeg}".toByteArray(Charsets.US_ASCII)`);
    // "seg\0" + item id, then segment index, count (32-bit) and total size (64-bit), big-endian (file.ts adFor)
    expect(kt).toContain(String.raw`"seg\u0000$id".toByteArray(Charsets.UTF_8)`);
    expect(kt).toMatch(/\.put\(prefix\)\.putInt\(i\)\.putInt\(count\)\.putLong\(total\)/);
  });

  it("expects the test vectors' segment count and first segment's length", async () => {
    const { kt, vectors } = await read();
    const [SEG, CHUNK_KT, HEADER, ABYTES] = ["SEG", "CHUNK", "HEADER", "ABYTES"].map((n) => constant(kt, n));
    // the same arithmetic as Segments.decrypt and cipherLen, with its constants
    const cipherLen = (p: number) => HEADER + p + Math.max(1, Math.floor((p + CHUNK_KT - 1) / CHUNK_KT)) * ABYTES;
    const count = (total: number) => Math.max(1, Math.floor((total + SEG - 1) / SEG));
    const want = (total: number, i: number) => (total === 0 ? 0 : Math.min(SEG, total - i * SEG));
    expect(kt).toContain("HEADER + p + maxOf(1, (p + CHUNK - 1) / CHUNK) * ABYTES");
    expect(kt).toContain("maxOf(1L, (total + SEG - 1) / SEG)");
    const s = await getSodium();
    expect(vectors.files.length).toBeGreaterThan(2);
    for (const f of vectors.files) {
      expect(count(f.size)).toBe(f.count);
      expect(count(f.size)).toBe(segmentCount(f.size));
      expect(cipherLen(want(f.size, 0))).toBe(s.from_base64(f.segment0, s.base64_variants.URLSAFE_NO_PADDING).length);
    }
  });
});
