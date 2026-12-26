import { describe, expect, it, vi } from "vitest";

// Every request says the app's version (X-CF-App), so the server can tell the account's devices whether an Android app
// too old to open version 3 item keys is still signed in (server/appversion.go). The server is a stand-in.
const st = vi.hoisted(() => ({ headers: [] as Record<string, string>[] }));
vi.mock("react-native", () => ({ Platform: { constants: { Model: "Test" } } }));
vi.mock("expo/fetch", () => ({ fetch: async (_u: string, init: { headers: Record<string, string> }) => { st.headers.push(init.headers); return new Response("{}"); } }));

const { api, cleanVersion, setAppVersionForTests } = await import("./api");

describe("the app's version with every request", () => {
  it("only something that reads as a version", () => {
    for (const v of ["2.16.0", "2.15.0-rc1", "10.0.12"]) expect(cleanVersion(v)).toBe(v);
    for (const v of ["", "2.16", "2.16.0\r\nX-Evil: 1", "2.16.0 beta", "unknown", undefined, 7]) expect(cleanVersion(v)).toBe("");
  });

  it("is sent when known, left out when not", async () => {
    setAppVersionForTests("2.16.0");
    await api("GET", "/api/me");
    await api("POST", "/api/items/x/rewrap", {});
    setAppVersionForTests("not a version");
    await api("GET", "/api/me");
    expect(st.headers.map((h) => h["X-CF-App"])).toEqual(["2.16.0", "2.16.0", undefined]);
  });
});
