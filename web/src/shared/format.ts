// Sizes, counts and errors in words, for both apps (web/src, mobile/src: @shared/format). The web writes numbers
// plainly ("1.5"); the app passes its language's way (mobile/src/i18n.ts localNum: "1,5" in German).

/** Writes n with exactly `digits` digits after the point. */
export type Num = (n: number, digits: number) => string;
export const plainNum: Num = (n, digits) => n.toFixed(digits);

/** A file's size: "1.5 GB", "12.3 MB", "640 KB" (at least 1 KB). */
export const fmtBytes = (n: number, num: Num = plainNum): string =>
  (n >= 1e9 ? `${num(n / 1e9, 1)} GB` : n >= 1e6 ? `${num(n / 1e6, 1)} MB` : `${num(Math.max(1, Math.round(n / 1e3)), 0)} KB`);

/** Storage used and limits: "1.5 GB", "12 MB", below that "less than 1 MB" (the app passes its translation) or "0 MB". */
export const fmtGB = (n: number, num: Num = plainNum, lessThanMB = "less than 1 MB"): string =>
  (n >= 1e9 ? `${num(n / 1e9, 1)} GB` : n >= 1e6 ? `${num(n / 1e6, 0)} MB` : n > 0 ? lessThanMB : "0 MB");

/** A download's size, whole megabytes: "120 MB". */
export const fmtMB = (n: number, num: Num = plainNum): string => `${num(Math.round(n / 1e6), 0)} MB`;

/** "1 photo", "3 photos" (English; the app has tn() for its languages). */
export const plural = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;

/** What a failed action shows on the web: the error's own message, else a plain fallback. */
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : "Something went wrong.");

/** The web's dates, in English like its words: "3 Jan 2027", "January", "January 2027". */
export const shortDate = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" });
export const monthName = new Intl.DateTimeFormat("en", { month: "long" });
export const monthYear = new Intl.DateTimeFormat("en", { month: "long", year: "numeric" });
