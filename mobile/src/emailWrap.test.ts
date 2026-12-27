import { describe, expect, it } from "vitest";
import { plainText, shownEmail } from "./emailWrap";

const J = "\u2060";

describe("shownEmail", () => {
  it("glues the address around its punctuation, with a break allowed only after the @", () => {
    const s = shownEmail("first.last-name@mail.example.org");
    expect(plainText(s)).toBe("first.last-name@mail.example.org");
    expect(s).toBe(`first${J}.${J}last${J}-${J}name${J}@\u200bmail${J}.${J}example${J}.${J}org`);
    expect(s.split("\u200b")).toHaveLength(2);
  });

  it("leaves letters alone, also outside ASCII, and copes with no @", () => {
    expect(shownEmail("jö@bücher")).toBe(`jö${J}@\u200bbücher`);
    expect(shownEmail("nobody")).toBe("nobody");
    expect(shownEmail("")).toBe("");
  });
});
