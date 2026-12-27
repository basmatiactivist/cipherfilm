// The partner catch-up's driver (docs/SHARING.md section 19): when a pass runs (partnerSync.ts), with what it needs
// from the app's stores. At unlock (sharesUpkeep.ts afterUnlockShares) once the library's list from the server is
// there, after live updates of the shares or the library (8 s after the last one, so a backup elsewhere makes one pass,
// not one per photo), right after the owner changed the settings, and for photos moved into the locked folder or the
// archive here (taken out at once when the share's rows are known). At most a few passes per trigger; what is left
// waits for the next one. Nothing runs without the master key (the background backup can't do it).
import { useSyncExternalStore } from "react";
import { getSodium } from "@crypto/sodium";
import { api, ApiError } from "./api";
import { onWipe, session } from "./session";
import { currentUnlock } from "./unlock";
import { libraryItems, libraryLoadedAt, lockedItems, onLibraryLoaded } from "./libraryStore";
import { matchable } from "./ownUploads";
import { motionPart } from "./motionParts";
import { loadPartnerSettings, settingsFor } from "./partnerSettings";
import { partnerPass, type PartnerLibItem, type PartnerShare } from "./partnerSync";
import { onPartnerSignals } from "./partnerPing";
import type { Share } from "./shares";
import { ownPartnerShare } from "./shareLists";
import { t } from "./i18n";

const MAX_PASSES = 5;
const QUIET_MS = 8000;

const asPass = (sh: Share): PartnerShare => ({ id: sh.id, epoch: sh.epoch, key: sh.key, keyDue: sh.keyDue, frozen: sh.frozen });

// ---- state for the screen ----

export interface CatchUpState { running: boolean; added: number; removed: number; error?: string; at: number }
let state: CatchUpState = { running: false, added: 0, removed: 0, at: 0 };
const subs = new Set<() => void>();
const set = (p: Partial<CatchUpState>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };
export const usePartnerCatchUp = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => state);

let gen = 0;
let running: Promise<void> | null = null;
let again = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let waitingForLibrary = false;
/** the share's rows after the last pass (ids only), to take a photo out at once when it moves into the locked folder */
let known: { share: string; rows: Set<string> } | null = null;

onWipe(() => {
  gen++;
  if (timer) clearTimeout(timer);
  timer = null; running = null; again = false; waitingForLibrary = false; known = null;
  state = { running: false, added: 0, removed: 0, at: 0 };
  subs.forEach((f) => f());
});

/** The photos showing one of the chosen people, or null while this phone can't tell (search/people.ts). */
async function personItems(people: string[]): Promise<Set<string> | null> {
  if (!people.length) return null;
  try {
    const { photosOfPeople } = await import("./search/people");
    return await photosOfPeople(people);
  } catch { return null; }
}

/** The whole library (the locked folder's photos marked), each with whether this phone can vouch for it. */
async function libraryNow(userId: string): Promise<PartnerLibItem[]> {
  const open = libraryItems(), locked = lockedItems();
  // the motion photos' linked videos too (the lists leave them out, motionParts.ts): each follows its photo
  const seen = new Set([...open, ...locked].map((i) => i.id));
  const parts: { item: (typeof open)[number]; of: string }[] = [];
  for (const it of open) {
    const v = it.kind === "image" ? motionPart(it) : undefined;
    if (v && !v.share && !seen.has(v.id)) { seen.add(v.id); parts.push({ item: v, of: it.id }); }
  }
  const all = [...open, ...locked, ...parts.map((x) => x.item)];
  const ok = new Set((await matchable(userId, all)).map((i) => i.id));
  const lockedIds = new Set(locked.map((i) => i.id));
  return [
    ...[...open, ...locked].map((item) => ({ item, ready: ok.has(item.id), locked: lockedIds.has(item.id) })),
    ...parts.map(({ item, of }) => ({ item, ready: ok.has(item.id), locked: false, motionOf: of })),
  ];
}

/** Runs the catch-up now (passes until the share is in step, at most a few). Never throws; the error is shown. */
export function runPartnerCatchUp(): Promise<void> {
  if (running) { again = true; return running; }
  const mine = gen;
  running = (async () => {
    let added = 0, removed = 0;
    try {
      const u = currentUnlock();
      // a plan from a list that may be incomplete (only the cached one so far) could take out what is still wanted
      if (!libraryLoadedAt()) { waitingForLibrary = true; return; }
      const { refreshShares } = await import("./sharesStore");
      const sh = ownPartnerShare(await refreshShares());
      if (!sh || sh.problem || !sh.key) { known = null; return; }
      set({ running: true, error: undefined });
      const s = await getSodium();
      const loaded = await loadPartnerSettings(u);
      const settings = settingsFor(loaded, sh.id);
      const people = settings?.people.length ? await personItems(settings.people) : null;
      const { rotate } = await import("./sharesUpkeep");
      const reload = async () => {
        const next = ownPartnerShare(await refreshShares());
        return next && !next.problem && next.key ? asPass(next) : null;
      };
      let share = asPass(sh);
      for (let pass = 0; pass < MAX_PASSES; pass++) {
        if (mine !== gen) return;
        const library = await libraryNow(u.me.user.id);
        const r = await partnerPass({ s, share, settings, library, personItems: people }, { check: () => u.check(), reload, rotate });
        added += r.added; removed += r.removed;
        share = r.share;
        known = { share: share.id, rows: r.rows };
        if (!r.more || (!r.added && !r.removed && !r.narrowed)) break;
      }
      if (added || removed) void refreshShares().catch(() => {});
      if (mine === gen) set({ added, removed, at: Date.now(), error: undefined });
    } catch (e) {
      if (mine === gen && session().masterKey) set({ error: e instanceof Error ? e.message : t("That didn't work.") });
    } finally {
      if (mine === gen) {
        running = null;
        set({ running: false });
        if (again) { again = false; schedule(1000); }
      }
    }
  })();
  return running;
}

function schedule(ms = QUIET_MS) {
  if (!session().masterKey) return;
  if (timer) clearTimeout(timer);
  const mine = gen;
  timer = setTimeout(() => { timer = null; if (mine === gen) void runPartnerCatchUp(); }, ms);
}

/** Photos moved into the locked folder or the archive here: out of the share now where its rows are known. */
async function itemsLeft(ids: string[]) {
  const k = known;
  if (k) {
    for (const id of ids) {
      if (!k.rows.has(id) || !/^[0-9a-f]{32}$/.test(id)) continue;
      try { await api("DELETE", `/api/shares/${k.share}/items/${id}`); k.rows.delete(id); }
      catch (e) { if (e instanceof ApiError && e.status === 404) k.rows.delete(id); }
    }
  }
  schedule();
}

onPartnerSignals({ ping: () => schedule(), left: (ids) => { void itemsLeft(ids); } });
// the library's list from the server arrived (after unlock): a pass that waited for it runs now
onLibraryLoaded(() => { if (waitingForLibrary) { waitingForLibrary = false; schedule(1500); } });
