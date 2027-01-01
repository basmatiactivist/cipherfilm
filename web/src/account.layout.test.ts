import { describe, expect, it } from "vitest";

// Account's order, read from the source (the tests run without a DOM): grouped as Android's Account, every panel still
// there, deleting the account last, and the person's own devices listed once (under Devices, not again under Storage).
const files = import.meta.glob<string>(["./screens/account.tsx", "./storageui.tsx"], { query: "?raw", import: "default", eager: true });
const screens = files["./screens/account.tsx"];
const storageui = files["./storageui.tsx"];
const account = screens.slice(screens.indexOf("export function Account("), screens.indexOf("function MapPanel("));

describe("Account", () => {
  it("groups the panels under headings in a fixed order, deleting the account last", () => {
    const order = [
      'class="panel profile"', "<StoragePanel />",
      '<h2 class="sethead">Photos</h2>', "<SearchPanel />", "<MemoriesPanel />", "<MapPanel />",
      '<h2 class="sethead">Security</h2>', "<TwoFactorPanel", "<PasskeysPanel", "<SsoPanel />", "<RecoveryKeyPanel", "<ChangePassword", "<ReloadPanel />", "<DevicesPanel",
      '<h2 class="sethead">About</h2>', "<VersionLine", "Place names: GeoNames", "<DeleteAccount />",
    ];
    const pos = order.map((s) => { const i = account.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; });
    expect(pos).toEqual([...pos].sort((a, b) => a - b));
  });

  it("lists the person's own devices only under Devices, with their last upload", () => {
    const mine = storageui.slice(storageui.indexOf("export function MyStorage("), storageui.indexOf("export function AdminStorage("));
    expect(mine).not.toContain("BackupDevices");
    expect(mine).toContain("Details under Devices.");
    const devices = screens.slice(screens.indexOf("function DevicesPanel("), screens.indexOf("function BrowserAlerts("));
    expect(devices).toContain('"/api/me/storage"');
    expect(devices).toContain("uploadLine(up)");
    expect(devices).toContain("staleText(up)");
    // the admin overview of every account keeps its device lists
    expect(storageui.slice(storageui.indexOf("export function AdminStorage("))).toContain("<BackupDevices acc={a} />");
  });
});
