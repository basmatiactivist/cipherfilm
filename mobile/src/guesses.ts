// Wrong passwords typed on this phone where only the phone checks them (unlocking the library, the locked folder's
// password, Account's password prompts): no request is made, so the server's sign-in limits don't apply. The phone
// slows them down itself, as Android's own screen lock does: 5 tries, then a wait of 30 seconds that doubles with each
// further wrong one, up to an hour. Pure rules here; session.ts keeps the count in the keystore, so a restart of the
// app doesn't reset it, counts a try before checking it (stopping the app during the check doesn't undo it) and
// clears it after a right password, a fingerprint unlock or a sign-in.
//
// The wait is counted on two clocks: the wall clock and the phone's time since it started (SystemClock.elapsedRealtime,
// which setting the clock doesn't move). It has passed only when both say so, so setting the clock forward skips
// nothing. After a restart of the phone (or that clock going back) no time counts as passed since the stored try: the
// wait starts again from then, it is never skipped.

/** wrong passwords in a row, and when the last try was counted: `at` in ms since the epoch, `mono` in ms since the
 *  phone started (missing in counts stored before, or when the phone's clock can't be read) */
export interface Guesses { n: number; at: number; mono?: number }

export const FREE = 5;
export const FIRST_WAIT = 30_000;
export const MAX_WAIT = 3_600_000;

export const none: Guesses = { n: 0, at: 0 };

/**
 * The count as it stands now, on the two clocks (`mono`: the phone's time since it started, null if it can't be read).
 * A wall clock set back, a phone restarted since (its clock is below the stored one), or a count stored without the
 * phone's clock: the stored point moves to now on both clocks, so the wait counts from now, never from earlier.
 */
export function anchored(g: Guesses, now: number, mono: number | null): Guesses {
  if (g.n === 0) return g;
  const back = g.at > now;
  const restarted = mono !== null && (g.mono === undefined || mono < g.mono);
  if (!back && !restarted) return g;
  return mono === null ? { n: g.n, at: now } : { n: g.n, at: now, mono };
}

/** How long to wait before the next try may be checked (0: now): the time passed is the lesser the two clocks show
 *  (the count anchored first). */
export function waitMs(g: Guesses, now: number, mono: number | null = null): number {
  if (g.n < FREE) return 0;
  const wait = Math.min(MAX_WAIT, FIRST_WAIT * 2 ** Math.min(g.n - FREE, 20));
  let since = Math.max(0, now - g.at);
  if (mono !== null) since = Math.min(since, g.mono === undefined ? 0 : Math.max(0, mono - g.mono));
  return Math.max(0, wait - since);
}

/** The count with one more try (counted before it is checked). */
export const counted = (g: Guesses, now: number, mono: number | null = null): Guesses =>
  mono === null ? { n: Math.min(g.n + 1, 1000), at: now } : { n: Math.min(g.n + 1, 1000), at: now, mono };

/** The stored count; anything unreadable counts as used up (only this app writes it): the next try waits. */
export function readGuesses(v: string | null): Guesses {
  if (v === null) return none;
  try {
    const g = JSON.parse(v) as Partial<Guesses>;
    if (Number.isSafeInteger(g.n) && g.n! >= 0 && Number.isFinite(g.at)) {
      if (g.mono === undefined) return { n: g.n!, at: g.at! };
      if (Number.isFinite(g.mono) && g.mono! >= 0) return { n: g.n!, at: g.at!, mono: g.mono! };
    }
  } catch { /* below */ }
  return { n: FREE, at: Date.now() };
}
