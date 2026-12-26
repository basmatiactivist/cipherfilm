import { describe, expect, it } from "vitest";
import { progressText, waitingText } from "./notifyText";
import { setLang } from "./i18n";

// The progress notification's words: how far and how fast, never a file name (notifyText.ts).
describe("the progress notification's text", () => {
  it("says how far overall and how fast", () => {
    setLang("en");
    expect(progressText(0)).toBe("0 % done");
    expect(progressText(0.424)).toBe("42 % done");
    expect(progressText(0.5, 2_400_000)).toBe("50 % done · 2.4 MB/s");
    expect(progressText(1.7)).toBe("100 % done");
    expect(progressText(-1)).toBe("0 % done"); // indeterminate
    expect(progressText(Number.NaN)).toBe("0 % done");
    expect(waitingText()).toBe("Waiting for the server…");
  });

  it("is German on a German phone", () => {
    setLang("de");
    expect(progressText(0.25, 850_000)).toBe("25 % fertig · 850 KB/s");
    expect(waitingText()).toBe("Warten auf den Server…");
    setLang("en");
  });
});
