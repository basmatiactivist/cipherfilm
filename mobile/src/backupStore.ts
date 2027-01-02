// Backup's settings and status as kept on the phone (the app's private files), and what the Backup screen listens to:
// changes of either, and how far the run going on now is (only in memory). The run itself is backup.ts.
import { Directory, File, Paths } from "expo-file-system";
import type { LiveProgress } from "./backupProgress";
import { emitter } from "./emitter";

export interface Folder { name: string; after: number }
export interface Config {
  enabled: boolean;
  server: string; userId: string; email: string;
  /** the account's public key, checked against its private key when backup was turned on */
  pubkey: string;
  /** the account's X-Wing public key, computed from the master key (never taken from the server), pinned only where
   *  this server knows version 3 (its bundle has kem_pubkey): new item keys are sealed to it with version 3
   *  (docs/CRYPTO.md section 3); absent (an older server, or backup turned on by an older version and not unlocked
   *  since), backup pauses until the next unlock pins it (never version 2) */
  kemPubkey?: string;
  wifiOnly: boolean; chargingOnly: boolean;
  /** with mobile data allowed: none while roaming. Absent (a config saved before the setting existed) means on. */
  noRoaming?: boolean;
  /** when a folder is added: also its photos already on the phone, or only new ones */
  includeExisting: boolean;
  /** chosen folders by Android's bucket id, each with the last MediaStore id done */
  folders: Record<string, Folder>;
}
export interface Status {
  running: boolean;
  lastRun?: number; lastDone?: number; uploaded: number;
  /** what keeps it from running right now, in plain words, and when that was */
  problem?: string;
  problemAt?: number;
  current?: string;
  /** the media ids a run was working on; still set at the next run means that run died on them (the app was killed or
   *  hung). One id (a string) from versions that went one file at a time. */
  attempt?: string[] | string;
  /** the file the last run stopped on that way, shown on the Backup screen until a run gets through */
  stalled?: string;
  skipped: { name: string; reason: string }[];
  failures: Record<string, number>;
  /** files too big for a run without the foreground service (the Google Play build's automatic runs): skipped there,
   *  uploaded by the next "Back up now" */
  needsYou?: { id: number; bucket: string; name: string }[];
  /** files uploaded and finalized but not yet confirmed by an account check (they are counted in batches): a run that
   *  dies before the check leaves them here, and the next one confirms them instead of uploading them again */
  unconfirmed?: { userId: string; print: string }[];
}

export const DIR = () => new Directory(Paths.document, "backup");
const CONFIG = () => new File(DIR(), "config.json");
export const STATUS = () => new File(DIR(), "status.json");
export const KNOWN = () => new File(DIR(), "known.json");

export async function readJson<T>(f: File, fallback: T): Promise<T> {
  try {
    if (!f.exists) return fallback;
    const v = JSON.parse(await f.text());
    // objects get the defaults for fields added later; lists come back as they are
    return fallback && typeof fallback === "object" && !Array.isArray(fallback) ? { ...fallback, ...v } : v;
  } catch {
    return fallback;
  }
}
export async function writeJson(f: File, v: unknown) {
  DIR().create({ intermediates: true, idempotent: true });
  await f.write(JSON.stringify(v));
}

let running = false;
export const loadConfig = () => readJson<Config | null>(CONFIG(), null);
// "running" from this process: a run that Android ended mid-way left true in the file
export const loadStatus = async () => ({ ...(await readJson<Status>(STATUS(), { running: false, uploaded: 0, skipped: [], failures: {} })), running });
/** Whether a run goes on in this process now (backup.ts runBackup sets it, before its first await). */
export const runningHere = () => running;
export const setRunning = (v: boolean) => { running = v; };
export const saveConfig = (c: Config) => writeJson(CONFIG(), c);

// ---- what changes the screen listens to ----
const subs = emitter();
export const onBackupChange = subs.subscribe;
export const changed = () => subs.emit();

// ---- how far the run going on now is (for the Backup screen: only in memory, never written) ----
let live: LiveProgress | null = null;
const progressSubs = emitter();
/** While a run uploads: n of m, what is left and how fast; null otherwise. */
export const backupProgress = () => live;
export const onBackupProgress = progressSubs.subscribe;
export const setLive = (p: LiveProgress | null) => { live = p; progressSubs.emit(); };
