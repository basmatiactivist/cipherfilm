// What a live update (live.ts) loads again: only the lists the ping names, and only those this phone has loaded.
// The phone's own uploads ping it too; while they run, the list waits until they are done (as after a share).
import { api } from "./api";
import { coalesce, type Topic } from "@shared/live";
import { watchLive } from "./live";
import { libraryItems, libraryLoaded, refreshLibrary } from "./libraryStore";
import { albumsLoaded, refreshAlbums } from "./albumsStore";
import { onUploadsIdle, uploadsRunning } from "./upload";
import { peopleChanged } from "./search/people";
import { reviewsChanged } from "./reviews";
import { startSearch, thisPhoneIndexes } from "./search/engine";
import { refreshNotices } from "./noticesStore";
import { sharesChanged } from "./sharesStore";
import { contactsChanged } from "./contacts";
import { commentsChanged } from "./comments";
import { partnerPing } from "./partnerPing";

const trashViews = new Set<() => void>();
/** The trash screen, while it is open: called when the trash changed on another device. */
export const onTrashChanged = (f: () => void) => { trashViews.add(f); return () => { trashViews.delete(f); }; };

// the search index: entries another device made, at most every 30 s (an indexing phone writes one per photo)
const INDEX_EVERY = 30_000;
let indexAt = 0;
let missed = false; // a ping for the library while uploads ran

export async function sync(what: Set<Topic>) {
  const jobs: Promise<unknown>[] = [];
  if (what.has("items")) {
    if (uploadsRunning() > 0) missed = true;
    else if (libraryLoaded()) jobs.push(refreshLibrary({ quiet: true }));
  }
  if (what.has("albums") && albumsLoaded()) jobs.push(refreshAlbums({ quiet: true }));
  if (what.has("trash")) trashViews.forEach((f) => f());
  if (what.has("people")) peopleChanged();
  if (what.has("reviews")) reviewsChanged();
  if (what.has("notices")) jobs.push(refreshNotices().catch(() => {}));
  // shared albums: what is open is listed again (sharesStore.ts); the contacts read again when next needed
  if (what.has("shares")) sharesChanged();
  if (what.has("contacts")) contactsChanged();
  // comments and hearts of the shared albums opened (a new key brings the old epoch's comment key along)
  if (what.has("comments") || what.has("shares")) commentsChanged();
  // the owner's partner share follows the library and its settings (partnerCatchUp.ts, a little later)
  if (what.has("shares") || what.has("items")) partnerPing();
  // the phone that indexes made those entries itself; a library refresh pulls them as well (libraryStore.ts)
  if (what.has("index") && !what.has("items") && !thisPhoneIndexes() && Date.now() - indexAt > INDEX_EVERY && libraryItems().length) {
    indexAt = Date.now();
    startSearch(libraryItems()).catch(() => {});
  }
  await Promise.all(jobs);
}

let started = false;
/** Starts live updates (once, from the root layout); they run while the app is on screen and unlocked. */
export function startLiveSync() {
  if (started) return;
  started = true;
  const c = coalesce(sync, { gap: 2000 });
  onUploadsIdle(() => { if (missed) { missed = false; c.ping(["items"]); } });
  watchLive({ onChange: (what) => c.ping(what), probe: () => api("GET", "/api/me/usage") });
}
