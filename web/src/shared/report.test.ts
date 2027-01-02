import { describe, expect, it } from "vitest";
import { ISSUE_FORM, reportUrl, summary } from "./report";

const query = (url: string) => new URL(url).searchParams;

describe("report link", () => {
  const d = { app: "Web" as const, appVersion: "2.3.0 (web)", device: "Firefox 140 · macOS", serverVersion: "2.3.0" };

  it("fills in the form's fields, escaped, and shows the same values", () => {
    const url = reportUrl(d);
    expect(url).toBe(ISSUE_FORM + "&app=Web&app_version=2.3.0%20%28web%29&device=Firefox%20140%20%C2%B7%20macOS&server_version=2.3.0");
    const q = query(url);
    expect([...q.keys()]).toEqual(["template", "app", "app_version", "device", "server_version"]);
    expect(q.get("device")).toBe("Firefox 140 · macOS");
    expect(summary(d)).toBe("Cipherfilm 2.3.0 (web) · Firefox 140 · macOS · Server 2.3.0");
  });

  it("escapes what would break the query, and drops control characters", () => {
    const q = query(reportUrl({ ...d, device: "a&b=c#d+e?\n" }));
    expect(q.get("device")).toBe("a&b=c#d+e?");
    expect([...q.keys()]).toHaveLength(5);
  });

  it("opens only the empty form without details", () => {
    expect(reportUrl()).toBe("https://github.com/basmatiactivist/cipherfilm/issues/new?template=bug_report.yml");
    expect([...query(reportUrl()).keys()]).toEqual(["template"]);
  });

  it("takes the server's version only as a plain release number", () => {
    for (const v of ["2.8.0", "2.8.0-rc.1", "dev"]) {
      expect(query(reportUrl({ ...d, serverVersion: v })).get("server_version")).toBe(v);
      expect(summary({ ...d, serverVersion: v })).toBe(`Cipherfilm 2.3.0 (web) · Firefox 140 · macOS · Server ${v}`);
    }
    const hidden = "2.8.0" + [..."u=a@b"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    for (const v of [hidden, "2.8.0\u200b", "2.8.0\u202e", "2.8.0\u2028x", "2.8.0 extra", "2.8.0-" + "a".repeat(21), "２.８.０", "v2.8.0", "2.8.0\n", " 2.8.0"]) {
      expect([...query(reportUrl({ ...d, serverVersion: v })).keys()]).not.toContain("server_version");
      expect(summary({ ...d, serverVersion: v })).toBe("Cipherfilm 2.3.0 (web) · Firefox 140 · macOS");
    }
  });

  it("leaves out an unknown server version", () => {
    const { serverVersion: _, ...rest } = d;
    expect([...query(reportUrl(rest)).keys()]).not.toContain("server_version");
    expect(summary(rest)).toBe("Cipherfilm 2.3.0 (web) · Firefox 140 · macOS");
  });

  it("carries nothing but the four fields, whatever else the caller has", () => {
    // a caller holding the session by mistake: the extra properties don't make it into the link
    const leaky = { ...d, email: "someone@example.org", server: "https://photos.example.org" } as typeof d;
    const url = reportUrl(leaky);
    expect(url).not.toMatch(/example|someone|photos/);
    expect([...query(url).keys()]).toEqual(["template", "app", "app_version", "device", "server_version"]);
  });
});
