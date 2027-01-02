import { beforeAll, describe, expect, it } from "vitest";
import { getSodium, type Sodium } from "../crypto/sodium";
import { newShareKey } from "../crypto/share";
import type { Item } from "../items";
import { planAdd } from "../shares";
import { shareRowFor } from "./linkowner";

// A photo or video uploaded without a file type is shown as "other" (media.ts kindOf), but its file can still hold a
// place: with places off it goes without its original (a video asks), in an album and in a link alike.
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const hex = (n: number) => n.toString(16).padStart(32, "0");
const item = (n: number, mime: string, name: string, extra: object = {}): Item =>
  ({ id: hex(n), kind: "other", size: 10, segment_count: 1, created_at: 1, has_thumb: false, has_preview: false, itemKey: new Uint8Array(32).fill(1),
    meta: { name, mime, size: 10, lastModified: 0, capture_ts: 1, ...extra } } as unknown as Item);

describe("files without a file type, places off", () => {
  const list = [item(1, "application/octet-stream", "IMG_1.jpg"), item(2, "application/octet-stream", "a.png"), item(3, "", "a.dng"),
    item(4, "", "clip.webm"), item(5, "application/octet-stream", "b.jpg", { gps_read: true }), item(6, "application/pdf", "doc.pdf")];

  it("an album: photos withheld, the video asked about, a file read for a place and a PDF with their original", () => {
    const p = planAdd(list, false, "leave");
    expect(p.add.map((a) => [a.it.id, a.orig])).toEqual([[hex(1), 0], [hex(2), 0], [hex(3), 0], [hex(5), 1], [hex(6), 1]]);
    expect(p.leftOut.map((i) => i.id)).toEqual([hex(4)]);
    expect(planAdd(list, true, "leave").add.every((a) => a.orig === 1)).toBe(true);
  });

  it("a link: the same", () => {
    const key = newShareKey(s);
    expect(list.map((it) => shareRowFor(s, it, key, hex(99), 1, false).orig)).toEqual([0, 0, 0, 0, 1, 1]);
  });
});
