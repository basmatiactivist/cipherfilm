import { describe, expect, it } from "vitest";
import { errMsg, fmtBytes, fmtGB, fmtMB, plural, type Num } from "./format";

// The numbers as the phone writes them in German (i18n.ts localNum), to see that `num` is used for every number.
const de: Num = (n, d) => n.toLocaleString("de-DE", { minimumFractionDigits: d, maximumFractionDigits: d });

describe("sizes in words", () => {
  it("writes a file's size in GB, MB or at least 1 KB", () => {
    expect([2.34e9, 12.34e6, 640_400, 20, 0].map((n) => fmtBytes(n))).toEqual(["2.3 GB", "12.3 MB", "640 KB", "1 KB", "1 KB"]);
    expect(fmtBytes(2.34e9, de)).toBe("2,3 GB");
    expect(fmtBytes(999, de)).toBe("1 KB");
  });
  it("writes storage in GB with one digit, whole MB, or less than 1 MB", () => {
    expect([1.25e10, 999.6e6, 12.4e6, 5, 0].map((n) => fmtGB(n))).toEqual(["12.5 GB", "1000 MB", "12 MB", "less than 1 MB", "0 MB"]);
    expect(fmtGB(1.25e10, de, "weniger als 1 MB")).toBe("12,5 GB");
    expect(fmtGB(5, de, "weniger als 1 MB")).toBe("weniger als 1 MB");
  });
  it("writes a download in whole MB", () => {
    expect(fmtMB(1_234_567_890)).toBe("1235 MB");
    expect(fmtMB(1_234_567_890, de)).toBe("1.235 MB");
    expect(fmtMB(100)).toBe("0 MB");
  });
});

describe("counts and errors", () => {
  it("adds an s unless told the plural", () => {
    expect([plural(1, "photo"), plural(2, "photo"), plural(0, "person", "people")]).toEqual(["1 photo", "2 photos", "0 people"]);
  });
  it("shows an error's message, else a plain fallback", () => {
    expect(errMsg(new Error("No."))).toBe("No.");
    expect(errMsg("x")).toBe("Something went wrong.");
  });
});
