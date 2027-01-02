/** The storage and backup overview (server/storage.go): what an account takes, of what kind, and when each of its
 *  devices last uploaded. Only sizes, counts, device labels and times: nothing about what a photo shows. */
import { api } from "./api";
import { daysSince, type AccountStorage, type StorageDevice, type StorageSplit } from "./shared/storage";

export { DEVICES_SHOWN, foldDevices, type AccountStorage, type ServerStorage, type StorageDevice, type StorageSplit } from "./shared/storage";

const SPLIT_LABELS: [keyof StorageSplit, string][] = [
  ["photos", "Photos"], ["videos", "Videos"], ["other", "Other files"], ["thumbs", "Thumbnails and previews"], ["index", "Search and settings"],
];

/** The non-empty parts of an account's storage, in a fixed order, with their percentage of
 *  the whole (rounded; a part that is there shows at least 1 %). */
export function splitParts(split: StorageSplit): { key: keyof StorageSplit; label: string; bytes: number; pct: number }[] {
  const total = SPLIT_LABELS.reduce((n, [k]) => n + Math.max(0, split[k] || 0), 0);
  if (total <= 0) return [];
  return SPLIT_LABELS.filter(([k]) => (split[k] || 0) > 0).map(([key, label]) => ({
    key, label, bytes: split[key], pct: Math.max(1, Math.round((split[key] / total) * 100)),
  }));
}

/** How full an account is, 0–100, or null when it has no limit. */
export function quotaPct(a: Pick<AccountStorage, "unlimited" | "quota_bytes" | "used_bytes">): number | null {
  if (a.unlimited || a.quota_bytes <= 0) return null;
  return Math.min(100, Math.round((a.used_bytes / a.quota_bytes) * 100));
}

/** "Last upload today", "… 3 days ago", or that none is recorded. */
export function lastUploadText(d: Pick<StorageDevice, "last_upload_at">, now = Date.now() / 1000): string {
  if (!d.last_upload_at) return "No upload recorded yet";
  const n = daysSince(d.last_upload_at, now);
  return n === 0 ? "Last upload today" : n === 1 ? "Last upload yesterday" : `Last upload ${n} days ago`;
}

/** The hint for a phone whose automatic backup seems to have stopped; "" when it doesn't. */
export function staleText(d: StorageDevice, now = Date.now() / 1000): string {
  if (!d.backup_stale) return "";
  return `No uploads for ${daysSince(d.last_upload_at, now)} days although this phone is in use. Automatic backup may be off or stuck: open the app on it and check Backup.`;
}

/** Account › Devices: each device's backup by its id (the ids of /api/me/sessions). */
export const backupById = (a: Pick<AccountStorage, "devices"> | null): Map<string, StorageDevice> =>
  new Map((a?.devices ?? []).map((d) => [d.id, d] as const));

/** A device's upload line in Devices: when it last uploaded; "" for a device that never backs up and never uploaded
 *  (most browsers), so the list doesn't fill with "No upload recorded yet". */
export function uploadLine(d: Pick<StorageDevice, "last_upload_at" | "auto_backup"> | undefined, now = Date.now() / 1000): string {
  if (!d || (!d.last_upload_at && !d.auto_backup)) return "";
  return lastUploadText(d, now);
}

export const staleCount = (accounts: AccountStorage[]) => accounts.reduce((n, a) => n + a.devices.filter((d) => d.backup_stale).length, 0);
/** The account's used space and quota (the library's storage line). */
export const loadUsage = () => api<{ used_bytes: number; quota_bytes: number; unlimited: boolean }>("GET", "/api/me/usage");
