import { describe, expect, it } from "vitest";

// Account's order, read from the source (no React Native renderer here): the groups in the order the web's Account
// has them, every setting still there, leaving and deleting last, and no second device list above the groups.
declare global { interface ImportMeta { glob(pattern: string[], o: { query: "?raw"; import: "default"; eager: true }): Record<string, string> } }
const files = import.meta.glob(["./app/account.tsx", "./StorageView.tsx"], { query: "?raw", import: "default", eager: true });
const account = files["./app/account.tsx"];
const view = files["./StorageView.tsx"];
const at = (s: string) => { const i = account.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };

describe("Account", () => {
  it("groups the settings under headings in a fixed order, the destructive one last", () => {
    const order = [
      "<StorageView a={storage} compact />",
      'List.Subheader>{t("Photos")}', 't("Backup")', 't("Search and people")', 't("Memories")', 't("Custom reviews")', 't("Map")',
      't("Duplicates and similar photos")', 't("Free up space")', 'title={t("Sharing")}',
      'List.Subheader>{t("Security")}', 't("Two-step sign-in")', 't("Sign in with passkey")', 'title={t("Change password")}', 'title={t("Devices")}', "<NoticeAlertsSwitch",
      "To make a new recovery key without changing your password, use Cipherfilm in the browser",
      'List.Subheader>{t("This phone")}', 't("Unlock with fingerprint or face")', 'title={t("Lock when you leave the app")}',
      't("Lock when the screen turns off")', 't("Shake to lock and close")', 't("Allow screenshots")', 't("Ask before Back closes the app")',
      'List.Subheader>{t("Help and about")}', 't("Report a problem")', 't("Suggest an idea")', 't("How Cipherfilm works")',
      't("Share Cipherfilm")', 't("Rate Cipherfilm")', 't("Privacy policy")', 't("App version")', 't("Server version")', 't("Credits")',
      'title={t("Lock now")}', 'title={t("Sign out")}', 'title={t("Delete account")}',
    ];
    const pos = order.map(at);
    expect(pos).toEqual([...pos].sort((a, b) => a - b));
    expect(at('t("Administration")')).toBeLessThan(at('List.Subheader>{t("Photos")}'));
  });

  it("shows devices only in Devices: the compact storage summary has no device list", () => {
    expect(view).toContain("foldDevices(compact ? [] : a.devices, open)");
    expect(account).not.toContain("lastUploadText");
    expect(account).not.toMatch(/\.devices\.map/);
  });
});
