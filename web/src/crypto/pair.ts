import type { Sodium } from "./sodium";
import { CTX, subkey } from "./kdf";
import { normEmail } from "./account";
import { KEM_PK_LEN, openV3Ad, sealV3Ad, SEALED_LABEL, SEALED_V3_OVERHEAD, type Fixed, type KemPair } from "./sealed";

// Connecting a phone with a QR code (docs/CRYPTO.md section 5, "Connecting a phone"). The web, signed in and unlocked,
// shows `CIPHERFILM PAIR1 <origin> <pairing id> <secret>` as a QR code: the secret is 32 random bytes that never go to
// the server. Plain text, not an address: a phone's camera app hands no such text to an app (any app can register a
// custom scheme), so only the app's own scanner reads it. The phone answers with a one-time X-Wing key and its name, authenticated with a MAC keyed from the secret, so
// the server can't put in a key of its own; both screens show a code from the secret and that key, so a phone that got
// the QR code some other way (a photo of the screen) is told apart; the web seals the master key to the phone's key,
// bound to the secret again, so only the web can have made it. Shared with Android through @crypto/*.
//
//   join MAC  BLAKE2b-256(key = KDF(s, "PAIRJOIN", 1), "cipherfilm/pair/join/v1" 0 id 0 pk u16(len) name)
//   code      BLAKE2b-256(key = KDF(s, "PAIRCODE", 1), "cipherfilm/pair/code/v1" 0 id 0 pk), first 5 bytes as a
//             big-endian u40 mod 1 000 000, 6 digits
//   bind      BLAKE2b-256(key = KDF(s, "PAIRSEAL", 1), "cipherfilm/pair/seal/v1" 0 id 0 pk)
//   box       version 3 sealed blob to pk, ad = "sealed/pair" 0 id 0 bind,
//             plaintext = u8(2) master key(32) claim(32) user id(16 raw bytes) u8(n) e-mail(n bytes of UTF-8,
//             normalised) zeros(254 - n)                                                1497 bytes
//
// The e-mail is the account's, sealed with the rest, so the phone can ask "Sign in as <e-mail> on <host>?" before it
// claims the session, and checks the session it gets is that account (an attacker's own code names the attacker's).
// The claim is 32 random bytes the web makes: the server keeps only its SHA-256, and starts the phone's session for
// whoever shows the claim itself, which only the holder of the phone's one-time secret key can read.

export const PAIR_SECRET_LEN = 32;
export const PAIR_CLAIM_LEN = 32;
/** The server's pairing ids: 16 random bytes as hex (server/pair.go). */
export const PAIR_ID = /^[0-9a-f]{32}$/;
/** A device name is at most this many bytes of UTF-8 (server/pair.go pairNameMax). */
export const PAIR_NAME_MAX = 100;
/** How long a QR code is good for (server/pair.go pairTTL). */
export const PAIR_TTL_S = 120;

const LABEL = { join: "cipherfilm/pair/join/v1", code: "cipherfilm/pair/code/v1", seal: "cipherfilm/pair/seal/v1" } as const;
const BOX_VERSION = 2;
/** An e-mail is at most this many bytes (server/util.go normEmail). */
const EMAIL_MAX = 254;
const PLAIN_LEN = 1 + 32 + PAIR_CLAIM_LEN + 16 + 1 + EMAIL_MAX;
export const PAIR_BOX_LEN = SEALED_V3_OVERHEAD + PLAIN_LEN;

const utf8 = new TextEncoder();
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const zero = Uint8Array.of(0);

function check(secret: Uint8Array, id: string, pk: Uint8Array) {
  if (secret.length !== PAIR_SECRET_LEN) throw new Error("bad pairing secret");
  if (!PAIR_ID.test(id)) throw new Error("bad pairing id");
  if (pk.length !== KEM_PK_LEN) throw new Error("bad public key");
}

function mac(s: Sodium, secret: Uint8Array, ctx: string, msg: Uint8Array): Uint8Array {
  const key = subkey(s, secret, ctx, 1);
  try {
    return s.crypto_generichash(32, msg, key);
  } finally {
    s.memzero(key);
  }
}

/** A device name as it is sent and MACed: the bytes of its UTF-8. Null when it is empty, too long, or has control
 *  characters (the server refuses those rather than change them, which would break the MAC). */
export function nameBytes(name: string): Uint8Array | null {
  if (!name || /[\u0000-\u001f\u007f-\u009f]/.test(name) || name.trim() !== name) return null;
  const b = utf8.encode(name);
  return b.length <= PAIR_NAME_MAX ? b : null;
}

/** The phone's MAC over its join request: the pairing, its one-time X-Wing public key and its name. */
export function joinMac(s: Sodium, secret: Uint8Array, id: string, pk: Uint8Array, name: string): Uint8Array {
  check(secret, id, pk);
  const n = nameBytes(name);
  if (!n) throw new Error("bad device name");
  return mac(s, secret, CTX.pairJoin, concat(utf8.encode(LABEL.join), zero, utf8.encode(id), zero, pk, Uint8Array.of(n.length >> 8, n.length & 255), n));
}

/** The web: whether a join request came from someone who holds the QR code's secret (constant time). */
export function joinMacOk(s: Sodium, secret: Uint8Array, id: string, pk: Uint8Array, name: string, got: Uint8Array): boolean {
  try {
    const want = joinMac(s, secret, id, pk, name);
    return got.length === want.length && s.memcmp(got, want);
  } catch {
    return false;
  }
}

/** The 6-digit code both screens show for this pairing and phone key ("042917"). */
export function pairCode(s: Sodium, secret: Uint8Array, id: string, pk: Uint8Array): string {
  check(secret, id, pk);
  const h = mac(s, secret, CTX.pairCode, concat(utf8.encode(LABEL.code), zero, utf8.encode(id), zero, pk));
  const n = h[0] * 2 ** 32 + ((h[1] << 24) >>> 0) + (h[2] << 16) + (h[3] << 8) + h[4];
  return String(n % 1_000_000).padStart(6, "0");
}

/** The code as it is shown: two groups of three ("042 917"). */
export const codeGroups = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

function boxAd(s: Sodium, secret: Uint8Array, id: string, pk: Uint8Array): Uint8Array {
  const bind = mac(s, secret, CTX.pairSeal, concat(utf8.encode(LABEL.seal), zero, utf8.encode(id), zero, pk));
  return concat(utf8.encode(SEALED_LABEL.pair), zero, utf8.encode(id), zero, bind);
}

export interface Handover { masterKey: Uint8Array; claim: Uint8Array; userId: string; /** the account's e-mail, normalised */ email: string }

const ID16 = /^[0-9a-f]{32}$/;

/** An e-mail as it goes in the box: normalised, 3 to 254 bytes, no control characters. */
function emailBytes(email: string): Uint8Array | null {
  if (email !== normEmail(email) || /[\u0000-\u001f\u007f-\u009f]/.test(email)) return null;
  const b = utf8.encode(email);
  return b.length >= 3 && b.length <= EMAIL_MAX ? b : null;
}

/** The web: the master key, the claim, the user id and the account's e-mail sealed to the phone's one-time key, bound
 *  to the pairing and the QR code's secret. */
export function sealHandover(s: Sodium, secret: Uint8Array, id: string, pk: Uint8Array, h: Handover, fixed?: Fixed): Uint8Array {
  check(secret, id, pk);
  const e = emailBytes(h.email);
  if (h.masterKey.length !== 32 || h.claim.length !== PAIR_CLAIM_LEN || !ID16.test(h.userId) || !e) throw new Error("bad hand-over");
  const plain = concat(Uint8Array.of(BOX_VERSION), h.masterKey, h.claim, s.from_hex(h.userId), Uint8Array.of(e.length), e, new Uint8Array(EMAIL_MAX - e.length));
  try {
    return sealV3Ad(s, plain, pk, boxAd(s, secret, id, pk), fixed);
  } finally {
    s.memzero(plain);
  }
}

/** The phone: what the web sealed to its key, or null when it doesn't open with this pairing's secret and key (made by
 *  someone without the secret, such as the server, or for another pairing or key). The caller wipes the keys. */
export function openHandover(s: Sodium, secret: Uint8Array, id: string, kp: KemPair, box: Uint8Array): Handover | null {
  if (box.length !== PAIR_BOX_LEN) return null;
  let plain: Uint8Array;
  try {
    check(secret, id, kp.pk);
    plain = openV3Ad(s, box, kp.sk, boxAd(s, secret, id, kp.pk));
  } catch {
    return null;
  }
  try {
    if (plain.length !== PLAIN_LEN || plain[0] !== BOX_VERSION) return null;
    const n = plain[81];
    if (n < 3 || n > EMAIL_MAX || plain.subarray(82 + n).some((b) => b !== 0)) return null;
    const raw = plain.subarray(82, 82 + n);
    let email: string;
    try { email = s.to_string(raw); } catch { return null; }
    // valid UTF-8 only: it must give the same bytes back
    const again = emailBytes(email);
    if (!again || again.length !== n || again.some((b, i) => b !== raw[i])) return null;
    return { masterKey: plain.slice(1, 33), claim: plain.slice(33, 65), userId: s.to_hex(plain.subarray(65, 81)), email };
  } finally {
    s.memzero(plain);
  }
}

// ---- the QR code's address ----

export interface PairLink { origin: string; id: string; secret: Uint8Array }

const B64U = /^[A-Za-z0-9_-]{43}$/;

const PAIR_PREFIX = "CIPHERFILM PAIR1 ";

/** The QR code's text: the server's https origin, the pairing id and the secret, after a fixed prefix. Never an
 *  address (cipherfilm://pair?… up to 2.18): the system's camera app would offer that to any app that registered the
 *  scheme, and that app would get the secret. */
export function pairLink(s: Sodium, origin: string, id: string, secret: Uint8Array): string {
  const o = httpsOrigin(origin);
  if (!o || !PAIR_ID.test(id) || secret.length !== PAIR_SECRET_LEN) throw new Error("bad pairing");
  return `${PAIR_PREFIX}${o} ${id} ${s.to_base64(secret, s.base64_variants.URLSAFE_NO_PADDING)}`;
}

/** An https origin as the browser writes it ("https://photos.example.org" or with a port other than 443), or "" for
 *  anything else: another scheme, a path, a query, user info, an empty or odd host. */
export function httpsOrigin(v: string): string {
  const m = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)(?::(\d{1,5}))?\/?$/i.exec(v);
  if (!m) return "";
  const port = m[5] ? Number(m[5]) : 443;
  if (port < 1 || port > 65535) return "";
  return `https://${m[1].toLowerCase()}${port === 443 ? "" : `:${port}`}`;
}

/** The phone's own scanner: the QR code's text read back, or null for anything that isn't exactly one (another
 *  app's code, a server that isn't https, a short secret). Also reads the address that web versions up to 2.18 show
 *  (cipherfilm://pair?h=…&p=…&s=…, the test build's scheme too), scanned in the app. */
export function parsePairLink(s: Sodium, text: string): PairLink | null {
  const t = text.trim();
  const q: Record<string, string> = {};
  if (t.startsWith(PAIR_PREFIX)) {
    const parts = t.slice(PAIR_PREFIX.length).split(" ");
    if (parts.length !== 3) return null;
    [q.h, q.p, q.s] = parts;
  } else {
    const m = /^cipherfilm(?:-test)?:\/\/pair\/?\?([^#]*)$/.exec(t);
    if (!m) return null;
    for (const part of m[1].split("&")) {
      const i = part.indexOf("=");
      if (i < 1) return null;
      const k = part.slice(0, i);
      if (k in q) return null;
      try { q[k] = decodeURIComponent(part.slice(i + 1)); } catch { return null; }
    }
    if (Object.keys(q).length !== 3) return null;
  }
  const origin = httpsOrigin(q.h ?? "");
  if (!origin || !PAIR_ID.test(q.p ?? "") || !B64U.test(q.s ?? "")) return null;
  let secret: Uint8Array;
  try { secret = s.from_base64(q.s, s.base64_variants.URLSAFE_NO_PADDING); } catch { return null; }
  if (secret.length !== PAIR_SECRET_LEN) return null;
  return { origin, id: q.p, secret };
}
