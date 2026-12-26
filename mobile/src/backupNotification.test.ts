import { describe, expect, it } from "vitest";

// Every notification the app posts is built in the native module (BackupNative.kt: backup, uploads and the search
// model's download; Notices.kt: account notices and reviews). None may show anything on the lock screen: secret
// (not private, which shows the full text when the phone's setting shows all notification content), on the
// notification and on its channel, with a neutral public version where Android redacts.
const DIR = "../modules/cf-native/android/src/main/java/app/cipherfilm/cfnative/";
async function sources(): Promise<Record<string, string>> {
  // @ts-ignore: runs in Node (vitest), where the app's types have no node:fs
  const { readFileSync, readdirSync } = await import("node:fs");
  const dir = new URL(DIR, import.meta.url);
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir) as string[]) if (f.endsWith(".kt")) out[f] = readFileSync(new URL(f, dir), "utf8");
  return out;
}
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

describe("notifications on the lock screen", () => {
  it("are all secret, on the notification and on its channel, never private or public", async () => {
    const all = await sources();
    const posting = Object.entries(all).filter(([, kt]) => /NotificationCompat\.Builder\(|\bNotificationChannel\(/.test(kt));
    expect(posting.map(([f]) => f).sort()).toEqual(["BackupNative.kt", "Notices.kt"]); // a new one gets checked here too
    for (const [f, kt] of posting) {
      expect(kt, f).not.toMatch(/VISIBILITY_PRIVATE|VISIBILITY_PUBLIC/);
      // each channel made with lockscreenVisibility secret
      expect(count(kt, /\bNotificationChannel\(/g), f).toBe(count(kt, /lockscreenVisibility = NotificationCompat\.VISIBILITY_SECRET/g));
      // each notification (not its public version) secret, with a public version
      const shown = count(kt, /\.setVisibility\(NotificationCompat\.VISIBILITY_SECRET\)/g);
      expect(shown, f).toBeGreaterThan(0);
      expect(count(kt, /\.setPublicVersion\(public\)/g), f).toBe(shown);
    }
  });

  it("have public versions with a neutral title only, never the private words", async () => {
    const all = await sources();
    for (const f of ["BackupNative.kt", "Notices.kt"]) {
      for (const m of all[f].matchAll(/val public = (.*)/g)) {
        expect(m[1], f).not.toContain("setContentText");
        expect(m[1], f).not.toMatch(/setContentTitle\((title|text)\)/);
      }
    }
    // the backup's: "Cipherfilm", not "Backing up 3 of 120"
    expect(all["BackupNative.kt"]).toContain('const val PUBLIC_TITLE = "Cipherfilm"');
    expect(all["BackupNative.kt"]).toContain("setContentTitle(PUBLIC_TITLE)");
  });
});
