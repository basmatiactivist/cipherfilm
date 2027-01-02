// The storage and backup overview (server/storage.go) as both apps read it (web/src/storage.ts,
// mobile/src/storage.ts: @shared/storage): only sizes, counts, device labels and times, nothing about what a photo
// shows. The wording is each app's own.

export interface StorageSplit { photos: number; videos: number; other: number; thumbs: number; index: number }
export interface StorageDevice {
  id: string; device: string; last_seen: number;
  /** the server gave only the day the device was last used (another person's device in Administration): last_seen is
   *  that day's midnight, UTC */
  last_seen_day_only?: boolean;
  /** 0: none recorded yet (the server notes it only since the overview came) */
  last_upload_at: number;
  /** a phone app that backs up on its own */
  auto_backup: boolean;
  /** the phone is in use, but hasn't uploaded for more than 7 days */
  backup_stale: boolean;
  current?: boolean;
}
export interface AccountStorage {
  id: string; email: string; role: string; status: string; quota_bytes: number; unlimited: boolean; used_bytes: number;
  item_count: number; split: StorageSplit; devices: StorageDevice[];
}
export interface ServerStorage {
  accounts: AccountStorage[]; used_bytes: number; item_count: number; stale_devices: number;
  disk_free_bytes: number; disk_total_bytes: number;
}

/** Whole days since a time (0 = less than a day ago). */
export const daysSince = (sec: number, now = Date.now() / 1000): number => Math.max(0, Math.floor((now - sec) / 86400));

/** Devices shown before "Show all": this phone, any whose backup seems stuck, then the most recent uploaders. */
export const DEVICES_SHOWN = 3;
/** The devices to show folded (DEVICES_SHOWN at most, the important ones first) and how many are left out. */
export function foldDevices<D extends Pick<StorageDevice, "last_seen" | "last_upload_at" | "backup_stale" | "current">>(devices: readonly D[], open: boolean): { shown: D[]; hidden: number } {
  if (open || devices.length <= DEVICES_SHOWN) return { shown: [...devices], hidden: 0 };
  const rank = (d: D) => (d.current ? 0 : d.backup_stale ? 1 : d.last_upload_at > 0 ? 2 : 3);
  const order = [...devices].sort((a, b) => rank(a) - rank(b) || b.last_upload_at - a.last_upload_at || b.last_seen - a.last_seen);
  const shown = order.slice(0, Math.max(DEVICES_SHOWN, order.filter((d) => rank(d) <= 1).length));
  return { shown: devices.filter((d) => shown.includes(d)), hidden: devices.length - shown.length };
}
