import { describe, expect, it } from "vitest";
import { isNoticeLink, onNoticeOpen, openFromNotice, takeNoticeOpen } from "./noticeOpen";
import { redirectSystemPath } from "./app/+native-intent";

describe("a tap on a notice's notification", () => {
  it("goes to the start and leaves Devices to open once, after unlocking", () => {
    expect(isNoticeLink("cipherfilm://notice")).toBe(true);
    expect(isNoticeLink("cipherfilm://expo-sharing")).toBe(false);
    expect(isNoticeLink("not a url")).toBe(false);
    let told = 0;
    const off = onNoticeOpen(() => told++);
    expect(takeNoticeOpen()).toBe(false);
    expect(redirectSystemPath({ path: "cipherfilm://notice", initial: false })).toBe("/");
    expect(told).toBe(1);
    expect(takeNoticeOpen()).toBe(true);
    expect(takeNoticeOpen()).toBe(false);
    off();
    openFromNotice();
    expect(told).toBe(1);
    takeNoticeOpen();
    expect(redirectSystemPath({ path: "cipherfilm://expo-sharing?x=1", initial: true })).toBe("/share");
    expect(takeNoticeOpen()).toBe(false);
  });

  it("hands the passkey page's answer to the waiting sign-in, without opening a screen", () => {
    expect(redirectSystemPath({ path: "cipherfilm://passkey#e30", initial: false })).toBe("");
    expect(redirectSystemPath({ path: "cipherfilm://passkey#error=cancelled", initial: false })).toBe("");
  });

  it("sends the web's QR code, opened by the camera app, to the pairing screen without its secret in the route", async () => {
    const { takeAddress } = await import("./pair");
    const url = "cipherfilm://pair?h=https%3A%2F%2Fphotos.example.org&p=0123456789abcdef0123456789abcdef&s=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    expect(redirectSystemPath({ path: url, initial: true })).toBe("/pair");
    expect(takeAddress()).toBe(url);
  });
});
