// After a backup run, or an upload from this phone, the originals stay in the phone's gallery, where Cipherfilm doesn't
// protect them. The Photos and Backup screens then suggest Free up space (FreeSpaceCard.tsx): a card, not a dialog,
// at most once a week, and never again once the person says so. Kept on this phone only: how many were uploaded since
// Free up space was last opened (a count, no names), when the card was last put away, and "don't ask again". Whether
// a file is really safe to remove is decided by Free up space itself, on the server's list as it is then (freeSpace.ts).
import { File, Paths } from "expo-file-system";
import { useEffect, useState } from "react";
import { onSignOut } from "./session";
import { t } from "./i18n";

export const WEEK = 7 * 86400_000;

/** The one line why: on the card, and under a finished upload that can still remove its files from the phone. */
export const galleryWhy = () => t("Photos left in the phone's gallery aren't protected by Cipherfilm.");

export interface OfferState {
  /** whose uploads `pending` counts: another account on this phone starts again from nothing */
  userId?: string;
  /** uploaded (and confirmed by the server) since Free up space was last opened, and still on this phone */
  pending: number;
  /** of those, how many came after the card was last put away: only new ones bring it back */
  fresh: number;
  /** when the card was last put away ("Not now") or Free up space was opened */
  quietSince?: number;
  /** "Don't ask again": this phone's setting, kept across sign-outs */
  never?: boolean;
}

export const EMPTY: OfferState = { pending: 0, fresh: 0 };

const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** The state as read from the phone's file: anything malformed counts as nothing pending. */
export function readOffer(v: unknown): OfferState {
  const o = (v && typeof v === "object" ? v : {}) as Partial<OfferState>;
  return {
    userId: typeof o.userId === "string" ? o.userId : undefined,
    pending: count(o.pending),
    fresh: count(o.fresh),
    quietSince: typeof o.quietSince === "number" && Number.isFinite(o.quietSince) ? o.quietSince : undefined,
    never: o.never === true || undefined,
  };
}

/** `n` files of `userId` are now safely on the server and still on this phone. */
export function noteSafe(s: OfferState, userId: string, n: number): OfferState {
  const add = count(n);
  if (!add) return s;
  const base = s.userId === userId ? s : { ...s, userId, pending: 0, fresh: 0 };
  return { ...base, pending: base.pending + add, fresh: base.fresh + add };
}

/** `n` of them were moved to the phone's trash right away (the upload screen's Remove from phone). */
export function noteRemoved(s: OfferState, userId: string, n: number): OfferState {
  if (s.userId !== userId) return s;
  return { ...s, pending: Math.max(0, s.pending - count(n)), fresh: Math.max(0, s.fresh - count(n)) };
}

/** Whether the card shows now for `userId`: something pending, not turned off, and either never put away or put away
 *  more than a week ago with new uploads since. */
export function shouldOffer(s: OfferState, userId: string | undefined, now: number): boolean {
  if (!userId || s.never || s.userId !== userId || s.pending <= 0) return false;
  if (s.quietSince === undefined) return true;
  return now - s.quietSince >= WEEK && s.fresh > 0;
}

/** "Not now": away for a week, and then only if more were uploaded meanwhile. */
export const putAway = (s: OfferState, now: number): OfferState => ({ ...s, fresh: 0, quietSince: now });

/** Free up space was opened (from the card or Account): what it found is the person's to decide; counting starts again. */
export const opened = (s: OfferState, now: number): OfferState => ({ ...s, pending: 0, fresh: 0, quietSince: now });

/** "Don't ask again" (true), or the switch in Free up space turned back on (false). */
export const setNever = (s: OfferState, never: boolean): OfferState => ({ ...s, never: never || undefined });

// ---- the file, and the screens that follow it ----

const FILE = () => new File(Paths.document, "free-space-offer.json");
let cached: OfferState | null = null;
const subs = new Set<() => void>();

export async function loadOffer(): Promise<OfferState> {
  if (cached) return cached;
  try {
    const f = FILE();
    cached = f.exists ? readOffer(JSON.parse(await f.text())) : EMPTY;
  } catch {
    cached = EMPTY;
  }
  return cached;
}

let queue: Promise<unknown> = Promise.resolve();
/** Changes the state, one change at a time (a backup run and a share can finish together). Never throws: the
 *  suggestion is a nicety, it must not break a backup. */
export function updateOffer(f: (s: OfferState) => OfferState): Promise<void> {
  const next = queue.then(async () => {
    const before = await loadOffer();
    const after = f(before);
    if (after === before) return;
    cached = after;
    await FILE().write(JSON.stringify(after));
    subs.forEach((g) => g());
  }).catch(() => {});
  queue = next;
  return next;
}

export const onOfferChange = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** For the screens: the state (null until read), again after each change. */
export function useOffer(): OfferState | null {
  const [s, setS] = useState<OfferState | null>(cached);
  useEffect(() => {
    let live = true;
    const read = () => { loadOffer().then((v) => { if (live) setS(v); }, () => {}); };
    read();
    const off = onOfferChange(read);
    return () => { live = false; off(); };
  }, []);
  return s;
}

// a sign-out forgets what was counted for that account; "don't ask again" is this phone's and stays
onSignOut(() => updateOffer((s) => ({ ...EMPTY, never: s.never })));
