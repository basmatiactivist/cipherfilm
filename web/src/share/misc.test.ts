import { describe, expect, it } from "vitest";
import { noticeAction, noticeText, usable } from "../notices";
import { LIBRARY, shareSource, SW_BASE, srcOf } from "../source";
import { previewName } from "../downloads";
import { ALL } from "../shared/live";

describe("sharing notices (§6.3)", () => {
  const raw = (kind: string, actor?: unknown) => ({ notices: [{ id: 1, kind, device: "", at: 1_700_000_000, ...(actor === undefined ? {} : { actor }) }] });
  it("are shown with the other person, and open Albums", () => {
    const [n] = usable(raw("share_invited", "a@example.org"));
    expect(n.actor).toBe("a@example.org");
    expect(noticeText(n)).toMatch(/^a@example.org invited you to a shared album/);
    expect(noticeAction(n)).toEqual({ open: "albums", label: "Open invitation" });
    for (const k of ["share_joined", "share_left", "share_removed"]) {
      const [x] = usable(raw(k, "b@example.org"));
      expect(noticeText(x)).toContain("b@example.org");
      expect(noticeAction(x).open).toBe("albums");
    }
  });
  it("without an actor say someone; a bad actor is dropped", () => {
    const [n] = usable(raw("share_left", 5));
    expect(n.actor).toBeUndefined();
    expect(noticeText(n)).toMatch(/^Someone left/);
  });
  it("the live updates know the sharing lists", () => {
    expect(ALL).toContain("shares");
    expect(ALL).toContain("contacts");
  });
});

describe("where a photo's files are (source.ts)", () => {
  const id = "0123456789abcdef0123456789abcdef";
  it("the library's or a share's", () => {
    expect(srcOf({})).toBe(LIBRARY);
    const s = shareSource(id);
    expect(s.files).toBe(`/api/shares/${id}/items`);
    expect(s.thumbs).toBe(`/api/shares/${id}/thumbs`);
    expect(s.key).not.toBe(LIBRARY.key); // cached apart from the library's
    expect(() => shareSource("../x")).toThrow();
  });
  it("the Service Worker fetches segments only from these", () => {
    expect(SW_BASE.test("/api/items")).toBe(true);
    expect(SW_BASE.test(`/api/shares/${id}/items`)).toBe(true);
    for (const bad of ["/api/shares/x/items", `/api/shares/${id}/items/../../admin`, "https://elsewhere.example/api/items", "/api/items?x", `//evil/api/shares/${id}/items`]) expect(SW_BASE.test(bad)).toBe(false);
  });
  it("a photo shared without its original downloads as a JPEG", () => {
    expect(previewName("IMG_1.HEIC")).toBe("IMG_1.jpg");
    expect(previewName("trip")).toBe("trip.jpg");
    expect(previewName(".jpg")).toBe("photo.jpg");
  });
});
