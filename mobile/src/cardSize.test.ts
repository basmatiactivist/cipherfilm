import { describe, expect, it } from "vitest";
import { CARD_MAX, CARD_MIN, cardSize } from "./cardSize";

describe("cardSize", () => {
  it("is about 40% of a phone's width, 3:4 portrait", () => {
    expect(cardSize(400)).toEqual({ width: 160, height: 213 });
    expect(cardSize(360).width).toBe(144);
  });

  it("stays between the limits on small phones and tablets", () => {
    expect(cardSize(200).width).toBe(CARD_MIN);
    expect(cardSize(1200).width).toBe(CARD_MAX);
    expect(cardSize(1200).height).toBe(Math.round((CARD_MAX * 4) / 3));
  });
});
