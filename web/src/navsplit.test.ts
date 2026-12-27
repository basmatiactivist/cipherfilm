import { describe, expect, it } from "vitest";
import { currentInMore, splitNav } from "./navsplit";

const e = (key: string, rank: number) => ({ key, rank });
// the library's sections in the sidebar's order, ranked by how often people open them
const lib = [e("timeline", 1), e("favorites", 4), e("albums", 2), e("people", 5), e("map", 3), e("archive", 6), e("locked", 7), e("trash", 8)];

describe("the phone's bottom bar", () => {
  it("shows Timeline, Favorites, Albums and Map, in the sidebar's order; the rest under More", () => {
    const { bar, more } = splitNav(lib);
    expect(bar.map((x) => x.key)).toEqual(["timeline", "favorites", "albums", "map"]);
    expect(more.map((x) => x.key)).toEqual(["people", "archive", "locked", "trash"]);
  });
  it("without the map, People moves up", () => {
    const { bar } = splitNav(lib.filter((x) => x.key !== "map"));
    expect(bar.map((x) => x.key)).toEqual(["timeline", "favorites", "albums", "people"]);
  });
  it("five or fewer all fit, with no More", () => {
    const few = lib.slice(0, 5);
    expect(splitNav(few)).toEqual({ bar: few, more: [] });
  });
  it("the admin bar: Users, Reports, Server and Activity; Storage, Defaults and Back under More", () => {
    const admin = [e("users", 1), e("reports", 2), e("storage", 5), e("defaults", 6), e("server", 4), e("activity", 3), e("back", 7)];
    const { bar, more } = splitNav(admin);
    expect(bar.map((x) => x.key)).toEqual(["users", "reports", "server", "activity"]);
    expect(more.map((x) => x.key)).toEqual(["storage", "defaults", "back"]);
  });
  it("More is current when the page shown is one of its places, and not otherwise", () => {
    const at = (key: string) => lib.map((x) => ({ ...x, current: x.key === key }));
    expect(currentInMore(splitNav(at("trash")).more)?.key).toBe("trash");
    expect(currentInMore(splitNav(at("albums")).more)).toBeUndefined();
  });
});
