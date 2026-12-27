import { useSyncExternalStore } from "react";
import { forgetLists, loadCachedLibrary, loadLibrary, prefetchThumbs, pruneCache, type Item } from "./library";
import { onWipe, session } from "./session";
import { rememberLibrary } from "./backup";
import { libraryChanged, warmSearch } from "./search/engine";
import { api } from "./api";
import { t } from "./i18n";
import { splitLocked } from "@edit/folders";
import { forgetParts, linkParts, motionPart, setLibraryParts } from "./motionParts";

// One copy of the decrypted list for the library and the viewer; brought up to date after uploads and live updates
// (only what changed: library.ts). Split right after decrypting (@edit/folders splitLocked): `items`, what every screen
// reads, never holds a locked item; those are kept apart in `locked`, which only the locked folder takes, after its
// check (lockedFolder.ts). Archived items stay in `items`: the main grid and On this day leave them out (mainGrid).
let items: Item[] | null = null;
let locked: Item[] = [];
let whole: Item[] | null = null; // the list as library.ts gave it (the same array back: nothing changed)
const lockedSubs = new Set<() => void>();
let error: string | undefined;
let loading = false; // shown: the pull-to-refresh spinner
let busy = false; // a load runs (also a quiet one, which shows no spinner)
let again = false; // asked for while one ran: that one may have fetched the list before the change, so once more after it
let loadedAt = 0; // when the server's list last arrived (not the cached one)
const subs = new Set<() => void>();
let snap: { items: Item[] | null; error?: string; loading: boolean; loadedAt: number } = { items, error, loading, loadedAt };
const emit = () => { snap = { items, error, loading, loadedAt }; subs.forEach((f) => f()); };

export const useLibrary = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => snap);
export const libraryItems = () => (items && owner === session().me?.user.id && session().masterKey ? items : []);

/** The locked items, for the locked folder only (lockedFolder.ts, after its check); every other screen reads `items`. */
export const lockedItems = () => (owner === session().me?.user.id && session().masterKey ? locked : []);
/** A shared album's photos as this account's screens show them: without its own locked items (and stale ones, as
 *  splitLocked), which show only in the locked folder (docs/EDITING.md). Moving one in doesn't take it out of the
 *  share, so members still see it; this phone just doesn't show it outside the folder. */
export function withoutLocked<T extends { id: string }>(list: T[]): T[];
export function withoutLocked<T extends { id: string }>(list: T[] | null): T[] | null;
export function withoutLocked<T extends { id: string }>(list: T[] | null): T[] | null {
  const hidden = lockedItems();
  if (!list || !hidden.length) return list;
  const ids = new Set(hidden.map((i) => i.id));
  return list.filter((i) => !ids.has(i.id));
}
/** Called when the locked items changed (a load, a lock): the open locked folder follows. */
export const onLockedChange = (f: () => void) => { lockedSubs.add(f); return () => { lockedSubs.delete(f); }; };

/** Called with the whole list after a new one from the server, once the grid is on screen (this phone's last upload
 *  time: lastUploadSend.ts). */
const loadedSubs = new Set<(userId: string, list: Item[]) => void>();
export const onLibraryLoaded = (f: (userId: string, list: Item[]) => void) => { loadedSubs.add(f); };

/** Takes a decrypted list: the open part for every screen, the locked part apart. A motion photo's linked video is
 *  left out of both and kept for its photo (motionParts.ts, docs/MOTION.md); `whole` keeps it. */
function adoptList(list: Item[]) {
  const { shown, parts } = linkParts(list);
  setLibraryParts(parts);
  const split = splitLocked(shown);
  whole = list;
  items = split.open;
  const was = locked;
  locked = split.locked;
  if (was.length || locked.length) lockedSubs.forEach((f) => f());
}

let owner = ""; // the account the list was decrypted for
// bumped whenever the list is forgotten (every lock): a load still running then ends quietly, shows nothing, and
// doesn't keep the next one (after unlocking) from starting
let gen = 0;

/** Loads the server's list; quiet: for live updates (live.ts), without the spinner and without an error banner (the
 *  list on screen stays as it is if the load fails). */
/** The follow-ups of a new list (thumbnails ahead, cache pruning, backup bookkeeping, search) each go over the whole
 *  library. After a load the person asked for they run at once; after live updates once the changes have been quiet
 *  for 5 seconds, and at least every 30 (a backup elsewhere sends a change per photo). */
let followTimer: ReturnType<typeof setTimeout> | null = null;
let followSince = 0;
function afterChange(quiet: boolean, run: () => void) {
  if (followTimer) clearTimeout(followTimer);
  followTimer = null;
  if (!quiet) { followSince = 0; run(); return; }
  if (!followSince) followSince = Date.now();
  const wait = Math.max(0, Math.min(5000, followSince + 30_000 - Date.now()));
  followTimer = setTimeout(() => { followTimer = null; followSince = 0; run(); }, wait);
}

export async function refreshLibrary(opts?: { quiet?: boolean }) {
  const quiet = opts?.quiet === true;
  if (busy) { again = true; if (!quiet && !loading) { loading = true; emit(); } return; }
  const mine = gen;
  busy = true;
  if (!quiet) { loading = true; error = undefined; emit(); }
  const forUser = session().me?.user.id ?? "";
  const current = () => mine === gen && session().me?.user.id === forUser && !!session().masterKey;
  try {
    // the list from the last visit first, so the grid is there at once; the server's list replaces it
    if (!items || owner !== forUser) {
      warmSearch().catch(() => {}); // search from its copy on the phone meanwhile (search/engine.ts)
      const cached = await loadCachedLibrary();
      if (cached && current() && (!items || owner !== forUser)) { owner = forUser; adoptList(cached); emit(); }
      // (not shown: its item keys are shared with the decrypted list, library.ts, and go with it at the next lock)
    }
    const list = await loadLibrary();
    // the session may have locked or changed while the list was loading: then it is not shown, and its keys go (with
    // the lists that share them)
    if (!current()) { list.forEach((i) => i.itemKey?.fill(0)); forgetLists(); return; }
    const same = list === whole; // a live update that found nothing new: nothing to redo
    owner = forUser;
    if (!same) adoptList(list);
    error = undefined;
    loadedAt = Date.now();
    if (same) return;
    afterChange(quiet, () => {
      if (!current()) return;
      const now = items ?? list; // the newest list when a later change replaced it meanwhile (the open part)
      const all = whole ?? list;
      prefetchThumbs(all); // the whole list: which thumbnails are fetched ahead must not depend on the folder (library.ts)
      // the cached pictures of locked items go too: none are kept for them (library.ts)
      // (with the linked videos of what is shown: their thumbnails are fetched ahead like any other)
      setTimeout(() => current() && pruneCache(new Set(now.flatMap((i) => { const v = motionPart(i); return v ? [i.id, v.id] : [i.id]; }))), 2000);
      // the rest waits until the grid is on screen and scrolling: both read the whole list on the JS thread
      setTimeout(() => {
        if (!current()) return;
        rememberLibrary(forUser, all).catch(() => {}); // the backup skips what is already here, locked items too
        libraryChanged(now).catch(() => {}); // search: the index for what is new (a run going on takes it along)
        for (const f of loadedSubs) { try { f(forUser, all); } catch { /* the others still run */ } }
      }, 1500);
    });
  } catch (e) {
    if (current() && !quiet) error = e instanceof Error ? e.message : t("Couldn't load your photos.");
  } finally {
    if (mine === gen) {
      busy = false; loading = false; emit();
      if (again) { again = false; refreshLibrary({ quiet: true }); }
    }
  }
}

/** When the server's list last arrived for the account now unlocked (0: only the cached one so far, or none): the
 *  partner catch-up (partnerCatchUp.ts) never plans from a list that may be incomplete. */
export const libraryLoadedAt = () => (owner === session().me?.user.id && session().masterKey ? loadedAt : 0);

/** Whether a list is loaded (or loading) for the account: only then does a live update load it again. */
export const libraryLoaded = () => busy || (items !== null && owner === session().me?.user.id);

export function forgetLibrary() {
  items?.forEach((i) => i.itemKey?.fill(0)); // the unwrapped item keys leave memory with the list
  locked.forEach((i) => i.itemKey?.fill(0));
  whole?.forEach((i) => i.itemKey?.fill(0)); // with the linked videos left out of both
  forgetLists(); // which shares them with the lists kept current by live updates (library.ts)
  setLibraryParts(new Map()); // the linked videos noted for their photos (their keys are in the lists above)
  if (followTimer) clearTimeout(followTimer);
  followTimer = null; followSince = 0;
  const hadLocked = locked.length > 0;
  items = null; locked = []; whole = null; owner = ""; error = undefined; loadedAt = 0; loading = false; busy = false; again = false; gen++; emit();
  if (hadLocked) lockedSubs.forEach((f) => f());
}

// a lock, sign-out or account change takes the decrypted list along
onWipe(() => { forgetLibrary(); forgetParts(); }); // the trash's and the shared albums' linked videos too

/** Marks items as favorites (or not) on the server and in the list on screen. */
export async function setFavorite(ids: string[], favorite: boolean) {
  for (let i = 0; i < ids.length; i += 500) await api("POST", "/api/items/favorite", { item_ids: ids.slice(i, i + 500), favorite });
  const set = new Set(ids);
  if (items) { items = items.map((i) => (set.has(i.id) ? { ...i, favorite } : i)); emit(); }
}
