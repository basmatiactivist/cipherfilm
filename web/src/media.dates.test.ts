import { beforeAll, describe, expect, it, vi } from "vitest";
import { readMeta } from "./media";
import { jpeg, mp4, mvhd } from "./places/testFiles";

// the date an upload from the web gets (places/captureDate.ts): the file's own, else when the file was saved
const SAVED = Date.UTC(2023, 8, 14, 9, 30, 0);
const file = (b: Uint8Array, name: string, type: string, lastModified = SAVED) => new File([new Uint8Array(b)], name, { type, lastModified });

describe("the date of a web upload", () => {
  // exifr reads a File through FileReader, which node lacks: the browser's behaviour, from Blob.arrayBuffer
  beforeAll(() => {
    vi.stubGlobal("FileReader", class {
      result: ArrayBuffer | null = null; onload?: (e: unknown) => void; onloadend?: (e: unknown) => void; onerror?: (e: unknown) => void;
      readAsArrayBuffer(b: Blob) { b.arrayBuffer().then((r) => { this.result = r; this.onload?.({ target: this }); this.onloadend?.({ target: this }); }, (e) => this.onerror?.(e)); }
    });
  });
  it("a photo without any EXIF date (saved from an app) gets the day it was saved, not the upload", async () => {
    expect((await readMeta(file(jpeg(), "saved.jpg", "image/jpeg"))).capture_ts).toBe(SAVED);
  });
  it("a photo's EXIF dates in order, with their offsets", async () => {
    const m = await readMeta(file(jpeg({ DateTimeOriginal: "2024:05:01 14:03:09", OffsetTimeOriginal: "+02:00", DateTime: "2025:01:01 00:00:00" }), "a.jpg", "image/jpeg"));
    expect(m.capture_ts).toBe(Date.UTC(2024, 4, 1, 12, 3, 9));
    expect(m.lastModified).toBe(SAVED);
    const zero = await readMeta(file(jpeg({ DateTimeOriginal: "0000:00:00 00:00:00", CreateDate: "2022:03:04 05:06:07", OffsetTimeDigitized: "-04:00" }), "b.jpg", "image/jpeg"));
    expect(zero.capture_ts).toBe(Date.UTC(2022, 2, 4, 9, 6, 7));
    const dt = await readMeta(file(jpeg({ DateTime: "2021:07:08 09:10:11" }), "c.jpg", "image/jpeg"));
    expect(dt.capture_ts).toBe(new Date(2021, 6, 8, 9, 10, 11).getTime());
  });
  it("a video's creation time, and the saved date when it has none", async () => {
    const at = Date.UTC(2020, 1, 29, 12, 0, 0);
    expect((await readMeta(file(mp4({ mvhd: mvhd(at, 0) }), "v.mp4", "video/mp4"))).capture_ts).toBe(at);
    expect((await readMeta(file(mp4({ mvhd: mvhd(null, 0) }), "saved.mp4", "video/mp4"))).capture_ts).toBe(SAVED);
    expect((await readMeta(file(mp4({ mvhd: mvhd(Date.UTC(1904, 0, 1), 1) }), "w.mp4", "video/mp4"))).capture_ts).toBe(SAVED);
  });
  it("without a usable saved date either: the upload time", async () => {
    const before = Date.now();
    const m = await readMeta(file(jpeg(), "x.jpg", "image/jpeg", 0));
    expect(m.capture_ts).toBeGreaterThanOrEqual(before);
  });
});
