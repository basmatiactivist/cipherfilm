import { describe, expect, it } from "vitest";

// Admin's sections, read from the source (the tests run without a DOM): the disk's free space is shown once, under
// Storage, not again under Server.
const files = import.meta.glob<string>(["./screens/admin.tsx", "./storageui.tsx"], { query: "?raw", import: "default", eager: true });
const screens = files["./screens/admin.tsx"];
const storageui = files["./storageui.tsx"];

describe("Admin", () => {
  it("shows the disk's free space only under Storage", () => {
    const server = screens.slice(screens.indexOf('{section === "server" && ('), screens.indexOf('{section === "activity" && ('));
    expect(server).toContain("Cipherfilm data");
    expect(server).not.toContain("Disk free");
    expect(server).not.toContain("disk_free_bytes");
    const storage = storageui.slice(storageui.indexOf("export function AdminStorage("));
    expect(storage).toContain("<dt>Disk free</dt>");
    expect(storage).toContain('class="meterbar big"');
  });
});
