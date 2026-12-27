import type { Sodium } from "./sodium";
import { b64, unb64 } from "./sodium";
import { FP_LEN, id16 } from "./sign";
import type { ContactsDoc, Identity, PinState } from "./contacts";

// Verifying the encryption with one person (docs/SHARING.md section 2.6): the 60-digit number two people compare,
// the QR code one scans from the other's screen, and the status shown above both. Shared by the web app and Android
// (@crypto/verify), so both sides make the same digits and the same code from the same keys.
//
//   number = H64("cipherfilm/pair/v2" || min(fpA, fpB) || max(fpA, fpB))         BLAKE2b, 64 bytes
//            its first 60 bytes as 12 groups of 5 digits, each a big-endian u40 mod 100000 (about 199 bits shown)
//   QR     = "cfverify:" || base64url(0x01 || id16(lo) || fp(lo) || id16(hi) || fp(hi))   lo, hi: by user id
//
// Both are about the pair, not about who shows them: the two people see the same number and the same QR code.

const NUMBER_LABEL = "cipherfilm/pair/v2";
export const NUMBER_GROUPS = 12;
export const QR_PREFIX = "cfverify:";
export const QR_VERSION = 1;
const QR_LEN = 1 + 2 * (16 + FP_LEN); // 97

const utf8 = new TextEncoder();

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** The number two people compare: 12 groups of 5 digits, the same on both sides (the fingerprints in either order). */
export function safetyNumber(s: Sodium, fpA: Uint8Array, fpB: Uint8Array): string[] {
  if (fpA.length !== FP_LEN || fpB.length !== FP_LEN) throw new Error("bad fingerprint");
  const [lo, hi] = compareBytes(fpA, fpB) <= 0 ? [fpA, fpB] : [fpB, fpA];
  const m = new Uint8Array(NUMBER_LABEL.length + 2 * FP_LEN);
  m.set(utf8.encode(NUMBER_LABEL), 0);
  m.set(lo, NUMBER_LABEL.length);
  m.set(hi, NUMBER_LABEL.length + FP_LEN);
  const h = s.crypto_generichash(64, m, null);
  const groups: string[] = [];
  for (let g = 0; g < NUMBER_GROUPS; g++) {
    let n = 0;
    for (let i = 0; i < 5; i++) n = n * 256 + h[g * 5 + i]; // below 2**40, exact in a double
    groups.push(String(n % 100000).padStart(5, "0"));
  }
  return groups;
}

/** One side of the pair: an account's user id and the fingerprint of its signing key. */
export interface Side { userId: string; fp: Uint8Array }

/** The text of the QR code for this pair: the same whichever of the two makes it. */
export function verifyCode(s: Sodium, a: Side, b: Side): string {
  if (a.fp.length !== FP_LEN || b.fp.length !== FP_LEN) throw new Error("bad fingerprint");
  if (a.userId === b.userId) throw new Error("not a pair");
  const [lo, hi] = a.userId < b.userId ? [a, b] : [b, a];
  const p = new Uint8Array(QR_LEN);
  p[0] = QR_VERSION;
  p.set(id16(lo.userId), 1);
  p.set(lo.fp, 17);
  p.set(id16(hi.userId), 17 + FP_LEN);
  p.set(hi.fp, 33 + FP_LEN);
  return QR_PREFIX + b64(s, p);
}

const hex = (u: Uint8Array) => Array.from(u, (x) => x.toString(16).padStart(2, "0")).join("");

/** A scanned text read as a verification code; null for anything else (another app's code, a damaged one). */
export function readVerifyCode(s: Sodium, text: string): [Side, Side] | null {
  if (typeof text !== "string" || !text.startsWith(QR_PREFIX)) return null;
  const body = text.slice(QR_PREFIX.length).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  let p: Uint8Array;
  try { p = unb64(s, body); } catch { return null; }
  if (p.length !== QR_LEN || p[0] !== QR_VERSION) return null;
  const lo = { userId: hex(p.subarray(1, 17)), fp: p.slice(17, 17 + FP_LEN) };
  const hi = { userId: hex(p.subarray(17 + FP_LEN, 33 + FP_LEN)), fp: p.slice(33 + FP_LEN) };
  if (!(lo.userId < hi.userId)) return null; // canonical order only: one text per pair
  return [lo, hi];
}

/**
 * What a scanned code says about this pair:
 *   match: the same two accounts with the same two keys as this device sees: verified;
 *   mismatch: the same two accounts, but a key differs (someone in between, or one of them has a new key);
 *   other: a verification code, but of other people (scanned the wrong screen);
 *   invalid: not a verification code at all.
 * Only "match" may change anything.
 */
export type ScanResult = "match" | "mismatch" | "other" | "invalid";

export function checkScan(s: Sodium, text: string, me: Side, them: Side): ScanResult {
  const got = readVerifyCode(s, text);
  if (!got) return "invalid";
  const [lo, hi] = me.userId < them.userId ? [me, them] : [them, me];
  if (got[0].userId !== lo.userId || got[1].userId !== hi.userId) return "other";
  // constant time is not needed (both are public), but the whole code is compared, never a prefix
  return s.memcmp(got[0].fp, lo.fp) && s.memcmp(got[1].fp, hi.fp) ? "match" : "mismatch";
}

/**
 * The status at the top of the verify screen. It claims only what the device checks:
 *   verified: the person said they compared the number or scanned the code, for the key pinned now (at: when, if
 *             known; an older app keeps the flag but not the date);
 *   unchanged: the key is the one pinned at first use (since: then) and its signed statement verifies;
 *   changed: not the pinned key (at: when this account first saw the other key, if known): verify again;
 *   unknown: the key can't be checked (its statement doesn't verify, or nothing is pinned yet).
 */
export type VerifyStatus =
  | { kind: "verified"; at: number | null }
  | { kind: "unchanged"; since: number }
  | { kind: "changed"; at: number | null }
  | { kind: "unknown" };

export function verifyStatus(doc: ContactsDoc | null, id: Identity | null, state: PinState | "bad" | null): VerifyStatus {
  if (!doc || !id || !state || state === "bad" || state === "new") return { kind: "unknown" };
  if (state === "changed") {
    const at = changedAt(doc, id);
    return { kind: "changed", at };
  }
  const c = doc.c[id.userId];
  if (!c) return { kind: "unknown" };
  if (c.ok) return { kind: "verified", at: c.oa ?? null };
  return { kind: "unchanged", since: c.at };
}

/** When this account first saw another key for this person than pinned (under the user id or the e-mail), if noted. */
function changedAt(doc: ContactsDoc, id: Identity): number | null {
  let at: number | null = null;
  for (const [uid, c] of Object.entries(doc.c)) {
    if ((uid === id.userId || c.e === id.email) && typeof c.x === "number") at = at === null ? c.x : Math.min(at, c.x);
  }
  return at;
}
