import { describe, expect, it } from "vitest";
import { composeRow, ROW_TRIPS, tripCover, yearCards } from "./row";
import type { RecapItem } from "./recap";

const mem = (year: number) => ({ year });
const rev = (key: string, due: boolean) => ({ key, due });
const trip = (key: string) => ({ key });
const yr = (year: number) => ({ year });

describe("composeRow", () => {
  it("is empty when there is nothing (the row is hidden)", () => {
    expect(composeRow({ memories: [], reviews: [], trips: [], years: [] })).toEqual([]);
    expect(composeRow({ memories: [], reviews: [], trips: null, years: [] })).toEqual([]);
  });

  it("On this day first, then due reviews, trips, other reviews and years", () => {
    const row = composeRow({ memories: [mem(2025), mem(2023)], reviews: [rev("x", false), rev("y", true)], trips: [trip("t1")], years: [yr(2025), yr(2024)] });
    expect(row.map((e) => e.key)).toEqual(["m2025", "m2023", "ry", "tt1", "rx", "y2025", "y2024"]);
    expect(row.map((e) => e.kind)).toEqual(["memory", "memory", "review", "trip", "review", "year", "year"]);
  });

  it("keeps the given order inside each kind and every key unique", () => {
    const row = composeRow({ memories: [mem(2024)], reviews: [rev("a", true), rev("b", true)], trips: [trip("2"), trip("1")], years: [yr(2024)] });
    expect(row.map((e) => e.key)).toEqual(["m2024", "ra", "rb", "t2", "t1", "y2024"]);
    expect(new Set(row.map((e) => e.key)).size).toBe(row.length);
  });

  it("shows only the newest trips; none while they load", () => {
    const many = Array.from({ length: 10 }, (_, i) => trip(String(i)));
    expect(composeRow({ memories: [], reviews: [], trips: many, years: [] })).toHaveLength(ROW_TRIPS);
    expect(composeRow({ memories: [], reviews: [], trips: many, years: [], maxTrips: 2 }).map((e) => e.key)).toEqual(["t0", "t1"]);
    expect(composeRow({ memories: [mem(2020)], reviews: [], trips: null, years: [] }).map((e) => e.kind)).toEqual(["memory"]);
  });
});

let n = 0;
const it_ = (y: number, extra: Partial<RecapItem> = {}): RecapItem => ({ id: `i${n++}`, kind: "image", created_at: 0, has_thumb: true, meta: { name: `IMG_${n}.jpg`, capture_ts: new Date(y, 5, 1 + (n % 20), 12).getTime() }, ...extra });

describe("yearCards", () => {
  it("one card per year with something to show, a favorite as the cover", () => {
    const fav = it_(2024, { favorite: true });
    const items = [it_(2024), fav, it_(2024), it_(2023), it_(2023, { trashed_at: 1 }), it_(2023, { broken: true })];
    const cards = yearCards(items, [2024, 2023, 2022]);
    expect(cards.map((c) => [c.year, c.count])).toEqual([[2024, 3], [2023, 1]]);
    expect(cards[0].cover).toBe(fav);
  });

  it("never counts locked items", () => {
    expect(yearCards([it_(2021, { meta: { locked: true, capture_ts: new Date(2021, 1, 1).getTime() } as RecapItem["meta"] })], [2021])).toEqual([]);
  });
});

describe("tripCover", () => {
  it("a photo of the trip, else its first item, else none", () => {
    const a = it_(2024), v = it_(2024, { kind: "video" });
    expect(tripCover([v, a])).toBe(a);
    expect(tripCover([])).toBeUndefined();
  });
});
