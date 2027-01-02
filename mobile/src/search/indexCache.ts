// The server's index entries, kept as they came (encrypted, sealed to the account) in the cache folder, one file per
// model family, so a start fetches only what changed since (engine.ts).
import { Directory, File, Paths } from "expo-file-system";
import { api } from "../api";
import { session } from "../session";
import { CLIP, family } from "./models";

// one per model family: the server keeps them apart (MobileCLIP's, left from before, are read for their faces only)
export const cacheFile = (fam: string) => {
  const id = session().me?.user.id;
  return id && /^[0-9A-Za-z_-]{1,64}$/.test(id) ? new File(new Directory(Paths.cache, "cf-ct"), id, `index-${fam}.json`) : null;
};
export interface Cache { since: number; entries: Record<string, string> }
export async function readCache(fam = family(CLIP)): Promise<Cache> {
  const f = cacheFile(fam);
  try {
    // only a cache: anything else in the file (cut short, "null", an older shape) starts over
    const c = f?.exists ? JSON.parse(await f.text()) : null;
    if (c && typeof c.since === "number" && c.entries && typeof c.entries === "object" && !Array.isArray(c.entries)) return c;
  } catch { /* start over */ }
  return { since: 0, entries: {} };
}
export async function writeCache(c: Cache, fam = family(CLIP)) {
  const f = cacheFile(fam);
  if (!f) return;
  try { f.parentDirectory.create({ intermediates: true, idempotent: true }); await f.write(JSON.stringify(c)); } catch { /* only a cache */ }
}

/** Adds what the server has for a family since the cache's last visit. When it has fewer entries than the cache, some
 *  were deleted there (MobileCLIP's go as the new ones are made): the cache starts over. True when the cache now holds all of the server's entries and nothing else (it started from none).
 *  A server that doesn't count yet is taken at its word. */
export async function fetchEntries(cache: Cache, fam: string): Promise<boolean> {
  if (cache.since === 0) cache.entries = {}; // from none: the server sends them all, and nothing stays that it lost
  for (let again = cache.since === 0; ; again = true) {
    let after = "", count: number | undefined;
    for (;;) {
      const q = (after ? `after=${encodeURIComponent(after)}` : `since=${cache.since}`) + `&model=${fam}`;
      const page = await api<{ entries: { item_id: string; data_enc: string; updated_at: number }[]; next: string; now: number; count?: number }>("GET", `/api/index?${q}`);
      if (!after) count = page.count;
      for (const e of page.entries) { cache.entries[e.item_id] = e.data_enc; cache.since = Math.max(cache.since, e.updated_at); }
      if (!page.next) break;
      after = page.next;
    }
    if (again || count === undefined || Object.keys(cache.entries).length <= count) return again;
    cache.since = 0; cache.entries = {};
  }
}
