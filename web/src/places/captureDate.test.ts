import { describe, expect, it } from "vitest";
import { captureDate, dateInMoov, exifCapture, parseExifDate, parseIsoDate, parseRetrieverDate, plausible, videoDate } from "./captureDate";
import { mp4, mvhd, quicktimeMeta, reader } from "./testFiles";

const NOW = Date.UTC(2026, 11, 27, 10, 0, 0);

describe("which date a photo or video gets", () => {
  it("takes the file's own date first", () => {
    expect(captureDate(Date.UTC(2020, 0, 1), { taken: Date.UTC(2021, 0, 1), modified: 5e12, added: 5e12 }, NOW)).toEqual({ ts: Date.UTC(2020, 0, 1), source: "file" });
  });
  it("then DATE_TAKEN, DATE_MODIFIED, DATE_ADDED, and only then the upload", () => {
    const taken = Date.UTC(2024, 5, 1), modified = Date.UTC(2024, 6, 1), added = Date.UTC(2024, 7, 1);
    expect(captureDate(undefined, { taken, modified, added }, NOW)).toEqual({ ts: taken, source: "taken" });
    expect(captureDate(undefined, { taken: null, modified, added }, NOW)).toEqual({ ts: modified, source: "modified" });
    expect(captureDate(undefined, { taken: 0, modified: 0, added }, NOW)).toEqual({ ts: added, source: "added" });
    expect(captureDate(undefined, { taken: 0, modified: 0, added: 0 }, NOW)).toEqual({ ts: NOW, source: "upload" });
    expect(captureDate(undefined, undefined, NOW)).toEqual({ ts: NOW, source: "upload" });
  });
  it("skips dates that can't be real: 0, the 1970 epoch in any zone, 1904, NaN, after the upload", () => {
    const modified = Date.UTC(2023, 1, 2);
    for (const bad of [0, -3_600_000, 3_600_000, Date.UTC(1904, 0, 1), NaN, Infinity, NOW + 3 * 86_400_000]) {
      expect(captureDate(undefined, { taken: bad, modified }, NOW).source).toBe("modified");
    }
    expect(captureDate(0, { modified }, NOW).source).toBe("modified");
    expect(captureDate(Date.UTC(1904, 0, 1), { modified }, NOW).source).toBe("modified");
    expect(plausible(Date.UTC(1950, 0, 1))).toBe(true);
  });
});

describe("EXIF dates", () => {
  it("reads DateTimeOriginal, then CreateDate, then DateTime, each with its own offset", () => {
    expect(exifCapture({ DateTimeOriginal: "2024:05:01 14:03:09", OffsetTimeOriginal: "+02:00", CreateDate: "2020:01:01 00:00:00", ModifyDate: "2019:01:01 00:00:00" })).toBe(Date.UTC(2024, 4, 1, 12, 3, 9));
    expect(exifCapture({ CreateDate: "2024:05:01 14:03:09", OffsetTimeDigitized: "-05:30", OffsetTimeOriginal: "+09:00", ModifyDate: "2019:01:01 00:00:00" })).toBe(Date.UTC(2024, 4, 1, 19, 33, 9));
    expect(exifCapture({ ModifyDate: "2024:05:01 14:03:09", OffsetTime: "Z" })).toBe(Date.UTC(2024, 4, 1, 14, 3, 9));
    expect(exifCapture({ ModifyDate: "2024:05:01 14:03:09" })).toBe(new Date(2024, 4, 1, 14, 3, 9).getTime());
  });
  it("passes over zero and broken dates to the next field", () => {
    expect(exifCapture({ DateTimeOriginal: "0000:00:00 00:00:00", CreateDate: "    :  :     :  :  ", ModifyDate: "2022:02:03 04:05:06", OffsetTime: "+01:00" })).toBe(Date.UTC(2022, 1, 3, 3, 5, 6));
    expect(exifCapture({ DateTimeOriginal: "2024:02:31 10:00:00" })).toBeUndefined();
    expect(exifCapture({ DateTimeOriginal: "1970:01:01 00:00:00" })).toBeUndefined();
    expect(exifCapture({})).toBeUndefined();
    expect(exifCapture(undefined)).toBeUndefined();
  });
  it("reads a date without leading zeros or with blanks in their place, as the earlier reader did", () => {
    expect(parseExifDate("2024:05:10 9:00:00")).toBe(new Date(2024, 4, 10, 9, 0, 0).getTime());
    expect(parseExifDate("2024:05:10  9:00:00")).toBe(new Date(2024, 4, 10, 9, 0, 0).getTime());
    expect(parseExifDate("2024:5:3 9:4:5", "+02:00")).toBe(Date.UTC(2024, 4, 3, 7, 4, 5));
    expect(exifCapture({ DateTimeOriginal: "2024:05:10 9:00:00" })).toBe(new Date(2024, 4, 10, 9, 0, 0).getTime());
    expect(parseExifDate("2024:05:10 123:00:00")).toBeUndefined();
  });
  it("ignores an offset that isn't one", () => {
    expect(parseExifDate("2024:05:01 14:03:09", "   :  ")).toBe(new Date(2024, 4, 1, 14, 3, 9).getTime());
    expect(parseExifDate("2024:05:01 14:03:09.5", "+01:00")).toBe(Date.UTC(2024, 4, 1, 13, 3, 9, 500));
  });
});

describe("video dates", () => {
  it("reads Android's retriever date and QuickTime's ISO date", () => {
    expect(parseRetrieverDate("20230501T123456.000Z")).toBe(Date.UTC(2023, 4, 1, 12, 34, 56));
    expect(parseRetrieverDate("19040101T000000.000Z")).toBeUndefined();
    expect(parseRetrieverDate("19700101T000000.000Z")).toBeUndefined();
    expect(parseIsoDate("2023-05-01T12:34:56+0200")).toBe(Date.UTC(2023, 4, 1, 10, 34, 56));
    expect(parseIsoDate("2023-05-01T12:34:56Z")).toBe(Date.UTC(2023, 4, 1, 12, 34, 56));
  });

  it("reads the mvhd creation time, version 0 and 1", async () => {
    const at = Date.UTC(2021, 6, 4, 18, 30, 0);
    expect(dateInMoov(mvhd(at, 0))).toBe(at); // the moov box's contents
    const b0 = mp4({ mvhd: mvhd(at, 0) });
    expect(await videoDate(b0.length, reader(b0))).toBe(at);
    const b1 = mp4({ mvhd: mvhd(at, 1), moovLast: true });
    expect(await videoDate(b1.length, reader(b1))).toBe(at);
  });

  it("has no date for a zero, 1904 or 1970 creation time, or none at all (a video saved from a social app)", async () => {
    for (const m of [mvhd(null, 0), mvhd(Date.UTC(1904, 0, 1), 0), mvhd(0, 0), mvhd(null, 1)]) {
      const b = mp4({ mvhd: m });
      expect(await videoDate(b.length, reader(b))).toBeUndefined();
    }
    const none = mp4({});
    expect(await videoDate(none.length, reader(none))).toBeUndefined();
    expect(await videoDate(10, async () => { throw new Error("gone"); })).toBeUndefined();
  });

  it("prefers QuickTime's creation date (with the zone) over mvhd", async () => {
    const b = mp4({ mvhd: mvhd(Date.UTC(2025, 0, 1), 0), meta: quicktimeMeta("2023-05-01T12:34:56+0200") });
    expect(await videoDate(b.length, reader(b))).toBe(Date.UTC(2023, 4, 1, 10, 34, 56));
    const zero = mp4({ mvhd: mvhd(Date.UTC(2025, 0, 1), 0), meta: quicktimeMeta("0000-00-00T00:00:00Z"), metaInUdta: true });
    expect(await videoDate(zero.length, reader(zero))).toBe(Date.UTC(2025, 0, 1));
  });
});
