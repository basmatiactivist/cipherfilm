// The shares as the screens show them (shares.ts), and each shared album's photos once opened (shareItems.ts): loaded
// after unlock when needed, again on a live update (the "shares" topic), dropped with their keys at every lock.
import { useSyncExternalStore } from "react";
import type { Item } from "./library";
import { onWipe } from "./session";
import { holdKey, loadShares, type Share } from "./shares";
import { loadShareItems } from "./shareItems";
import { sharingAllowed, serverShares } from "./sigkey";
import { linkParts, setShareParts } from "./motionParts";
import { session } from "./session";

interface State { shares: Share[] | null; error: string | null; loading: boolean }
let state: State = { shares: null, error: null, loading: false };
let items = new Map<string, Item[]>();
// every row of each opened album, a motion photo's linked video too (left out of `items`, kept for its photo:
// motionParts.ts); its keys go with the rest at every lock
let rows = new Map<string, Item[]>();
let itemErrors = new Map<string, string>();
let gen = 0;
const subs = new Set<() => void>();
let snapItems = { items, itemErrors };
const emit = () => { snapItems = { items, itemErrors }; subs.forEach((f) => f()); };
const set = (p: Partial<State>) => { state = { ...state, ...p }; emit(); };

const zero = (list: Item[]) => { for (const it of list) it.itemKey?.fill(0); };
onWipe(() => {
  gen++;
  for (const l of items.values()) zero(l);
  for (const l of rows.values()) zero(l);
  items = new Map(); rows = new Map(); itemErrors = new Map();
  state = { shares: null, error: null, loading: false };
  inflight = null;
  pending.clear();
  emit();
});

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useShares = () => useSyncExternalStore(subscribe, () => state);
export const useShareItems = () => useSyncExternalStore(subscribe, () => snapItems);
export const sharesNow = () => state.shares;
export const shareById = (id: string) => state.shares?.find((s) => s.id === id);
export const shareItemsNow = (id: string) => items.get(id) ?? null;

let inflight: Promise<Share[]> | null = null;
let again = false;

/** Loads the shares again (a change here, a live update). Shares whose epoch changed lose their opened photos. */
export function refreshShares(): Promise<Share[]> {
  if (!serverShares(session().me)) return Promise.resolve([]);
  if (inflight) { again = true; return inflight; }
  const mine = gen;
  set({ loading: true });
  inflight = (async () => {
    try {
      const list = await loadShares();
      if (mine !== gen) return [];
      for (const sh of list) if (sh.key) holdKey(sh.key);
      const before = new Map((state.shares ?? []).map((s) => [s.id, s]));
      set({ shares: list, error: null, loading: false });
      // the photos open with the share's key of the epoch: an album seen before is listed again
      for (const sh of list) {
        const b = before.get(sh.id);
        if (items.has(sh.id) && (!b || b.epoch !== sh.epoch || b.raw.rev !== sh.raw.rev || !sh.key)) void refreshShareItems(sh.id);
      }
      // a share that went (left, removed, stopped): its photos go from memory (a screen still showing one keeps its copy)
      for (const id of [...items.keys()]) if (!list.some((s) => s.id === id)) { items = new Map(items); items.delete(id); rows.delete(id); setShareParts(id, new Map()); }
      emit();
      return list;
    } catch (e) {
      if (mine === gen) set({ error: e instanceof Error ? e.message : String(e), loading: false });
      throw e;
    } finally {
      if (mine === gen) inflight = null;
      if (again && mine === gen) { again = false; void refreshShares().catch(() => {}); }
    }
  })();
  return inflight;
}

/** The shares, loaded once (the albums screen, the album picker). */
export function ensureShares(): Promise<Share[]> {
  if (!sharingAllowed(session().me) && !serverShares(session().me)) return Promise.resolve([]);
  return state.shares ? Promise.resolve(state.shares) : refreshShares();
}

const itemsInflight = new Map<string, Promise<Item[]>>();

/** One shared album's photos, listed and opened again. */
export function refreshShareItems(id: string): Promise<Item[]> {
  const running = itemsInflight.get(id);
  if (running) return running;
  const mine = gen;
  const p = (async () => {
    try {
      const sh = shareById(id) ?? (await refreshShares()).find((s) => s.id === id);
      if (!sh || !sh.key || sh.state === "invited") return [];
      const all = await loadShareItems(sh);
      if (mine !== gen) { zero(all); return []; }
      // a motion photo's video is linked only when both are in the album (docs/MOTION.md)
      const { shown: list, parts } = linkParts(all);
      setShareParts(id, parts);
      rows.set(id, all);
      items = new Map(items).set(id, list);
      itemErrors = new Map(itemErrors); itemErrors.delete(id);
      emit();
      return list;
    } catch (e) {
      if (mine === gen) { itemErrors = new Map(itemErrors).set(id, e instanceof Error ? e.message : String(e)); emit(); }
      throw e;
    } finally {
      itemsInflight.delete(id);
    }
  })();
  itemsInflight.set(id, p);
  return p;
}

/** A live update of the "shares" topic: what is open is read again. */
export function sharesChanged() {
  if (state.shares === null && items.size === 0) return;
  void refreshShares().catch(() => {});
}

// photos uploaded for a shared album ("From this phone"): offered there once they are in the library
const pending = new Map<string, string[]>();
export function setPendingAdd(shareId: string, ids: string[]) { pending.set(shareId, [...(pending.get(shareId) ?? []), ...ids]); emit(); }
export function takePendingAdd(shareId: string): string[] { const ids = pending.get(shareId) ?? []; pending.delete(shareId); return ids; }
export const hasPendingAdd = (shareId: string) => (pending.get(shareId)?.length ?? 0) > 0;
