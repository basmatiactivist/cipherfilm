// Wrong passwords typed on this phone where only the phone checks them (unlocking the library, the locked folder's
// password, Account's password prompts): no request is made, so the server's sign-in limits don't apply. The phone
// slows them down itself, as Android's own screen lock does: 5 tries, then a wait of 30 seconds that doubles with each
// further wrong one, up to an hour. Pure rules here; session.ts keeps the count in the keystore, so a restart of the
// app doesn't reset it, counts a try before checking it (stopping the app during the check doesn't undo it) and
// clears it after a right password, a fingerprint unlock or a sign-in.

/** wrong passwords in a row, and when the last try was counted (ms since the epoch) */
export interface Guesses { n: number; at: number }

export const FREE = 5;
export const FIRST_WAIT = 30_000;
export const MAX_WAIT = 3_600_000;

export const none: Guesses = { n: 0, at: 0 };

/** How long to wait before the next try may be checked (0: now). A clock set back counts from now, never earlier. */
export function waitMs(g: Guesses, now: number): number {
  if (g.n < FREE) return 0;
  const wait = Math.min(MAX_WAIT, FIRST_WAIT * 2 ** Math.min(g.n - FREE, 20));
  const since = Math.max(0, now - g.at);
  return Math.max(0, wait - since);
}

/** The count with one more try (counted before it is checked). */
export const counted = (g: Guesses, now: number): Guesses => ({ n: Math.min(g.n + 1, 1000), at: now });

/** The stored count; anything unreadable counts as used up (only this app writes it): the next try waits. */
export function readGuesses(v: string | null): Guesses {
  if (v === null) return none;
  try {
    const g = JSON.parse(v) as Partial<Guesses>;
    if (Number.isSafeInteger(g.n) && g.n! >= 0 && Number.isFinite(g.at)) return { n: g.n!, at: g.at! };
  } catch { /* below */ }
  return { n: FREE, at: Date.now() };
}
