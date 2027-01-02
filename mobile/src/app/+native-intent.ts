import { isNoticeLink, openFromNotice } from "../noticeOpen";
import { isPasskeyReturn, passkeyReturned } from "../passkeyHandoff";
import { isPairAddress } from "../pair";
import { isSsoReturn, ssoReturned } from "../ssoHandoff";

// Android opens the app with a link when someone shares photos to it: send that to the upload screen. A tap on a
// notice's notification: to the start, which unlocks first if needed; the root layout then opens Devices.
export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  try {
    // the /passkey page's answer (passkeyHandoff.ts): to the waiting sign-in, no navigation
    if (isPasskeyReturn(path)) { passkeyReturned(path); return ""; }
    // single sign-on's answer from the browser (ssoHandoff.ts): to the waiting sign-in, no navigation
    if (isSsoReturn(path)) { ssoReturned(path); return ""; }
    // an older web's QR code, read by the phone's camera app: to the scanner, without the address (its secret is
    // never used: another app may have got it too; the code is scanned in the app, pair.ts)
    if (isPairAddress(path)) return "/pair";
    if (new URL(path).hostname === "expo-sharing") return "/share";
    if (isNoticeLink(path)) { openFromNotice(); return "/"; }
    // "A review is ready" (reviewSchedule.ts): to the start too, which comes to Photos and its reviews after unlocking
    if (new URL(path).hostname === "reviews") return "/";
    return path;
  } catch {
    return "/";
  }
}
