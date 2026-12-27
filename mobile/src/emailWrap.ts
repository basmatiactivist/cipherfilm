// An e-mail address inside running text on Android: the line breaker may split it at its punctuation ("friend@example"
// on one line, ".org" on the next). shownEmail glues the address together (word joiners around its punctuation), with
// one place to break if it doesn't fit on a line at all: right after the "@". Only for what is drawn: what is read out
// keeps the plain address (pass it as the accessibility label).
const JOIN = "\u2060"; // word joiner: no break here
const BREAK = "\u200b"; // zero-width space: a break is allowed here

const glue = (s: string) => s.replace(/[!-/:-@[-`{-~]/g, (c) => `${JOIN}${c}${JOIN}`);

export function shownEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return glue(email);
  return `${glue(email.slice(0, at))}${JOIN}@${BREAK}${glue(email.slice(at + 1))}`;
}

/** The plain text again, for accessibility labels and tests. */
export const plainText = (s: string) => s.replace(/[\u2060\u200b]/g, "");
