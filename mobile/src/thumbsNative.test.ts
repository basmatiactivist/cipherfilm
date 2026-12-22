import { describe, expect, it } from "vitest";

// The grid's thumbnails are decoded natively (Thumbs.kt). ImageDecoder's default makes each one a hardware bitmap, a
// graphics buffer of its own that goes only when the garbage collector gets to it: a long scroll kept hundreds alive,
// the GPU stalled for seconds per frame and the grid flickered without showing its pictures (2.13.0). There is no
// Kotlin test setup, so this checks the source: every decode there asks for ordinary memory.
const THUMBS = new URL("../modules/cf-native/android/src/main/java/app/cipherfilm/cfnative/Thumbs.kt", import.meta.url);

describe("native thumbnails", () => {
  it("are decoded into ordinary memory, never as hardware bitmaps", async () => {
    // @ts-ignore: runs in Node (vitest), where the app's types have no node:fs
    const { readFileSync } = await import("node:fs");
    const kt: string = readFileSync(THUMBS, "utf8");
    const decodes = kt.split("ImageDecoder.decodeBitmap(").slice(1);
    expect(decodes.length).toBeGreaterThan(0);
    for (const d of decodes) {
      const block = d.slice(0, d.indexOf("\n  }")); // the decoder's settings, up to the end of the function
      expect(block).toContain("allocator = ImageDecoder.ALLOCATOR_SOFTWARE");
    }
    expect(kt).not.toMatch(/ALLOCATOR_(HARDWARE|DEFAULT)/);
  });
});
