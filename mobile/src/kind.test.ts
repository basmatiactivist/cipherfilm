import { describe, expect, it } from "vitest";
import { kindOf } from "./kind";

// The web app's rule (web/src/media.ts kindOf, the same table in web/src/kind.test.ts): an item gets one kind on both
describe("the kind of a file", () => {
  it("follows the mime type; the name only for the videos and HEIC photos that often come without one", () => {
    const table: [string, string, string][] = [
      ["", "a.mp4", "video"], ["", "a.MOV", "video"], ["", "a.m4v", "video"], ["", "a.heic", "image"], ["", "a.HEIF", "image"],
      ["", "a.3gp", "other"], ["", "a.webm", "other"], ["", "a.png", "other"], ["", "a.jpg", "other"], ["", "a.dng", "other"],
      ["video/3gpp", "a.3gp", "video"], ["image/png", "a.png", "image"], ["image/x-adobe-dng", "a.dng", "image"], ["application/octet-stream", "a.gif", "other"],
    ];
    for (const [mime, name, kind] of table) expect(kindOf({ mime, name }), `${mime} ${name}`).toBe(kind);
  });
});
