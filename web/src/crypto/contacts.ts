import type { Sodium } from "./sodium";
import { b64, unb64 } from "./sodium";
import { CTX, subkey } from "./kdf";
import { open, seal } from "./wrap";
import { normEmail } from "./account";
import { KEM_PK_LEN } from "./sealed";
import { fingerprint, id16, identityPayload, SIG_PUBKEY_LEN, SIGN_LABEL, verify } from "./sign";

// Contacts: the people whose signing keys this account pinned (docs/SHARING.md section 2.6). One document per
// account, under a subkey of the master key, bound to the user id:
//   wrap(pad(JSON, 1024), KDF(master, "CONTACTS", 0), "blob/contacts", user_id)
//   {"v": 7, "c": {"<user_id>": {"e": "<e-mail>", "k": "<b64 sig_pubkey>", "at": <unix s>, "ok": <compared>,
//                                "oa": <unix s compared, optional>, "x": <unix s another key first seen, optional>}},
//    "r": {"<share_id>": <highest roster seq seen>}}
// v goes up by one at every write; a device refuses a document older than the newest it saw (rollback), and keeps its
// own copy of the pins, so a server withholding the document gets no fresh first use either. "r" (optional) carries
// the highest roster seq the account's devices saw per share, so a new device or one after sign-out refuses an older
// roster too. A small sealed marker that stays on the device over sign-outs (seen*) says this account had a document
// of version v here: a document then missing, older or unreadable stops sharing (ContactsBlocked) instead of starting
// over empty.
// Shared by the web app and Android (@crypto/contacts).

export const CONTACTS_LABEL = "blob/contacts";
const PAD = 1024;

export interface Contact {
  /** e-mail (normalised) */
  e: string;
  /** the pinned sig_pubkey, base64url */
  k: string;
  /** when it was pinned, unix seconds */
  at: number;
  /** the person said they compared the safety number or scanned the code (Verify encryption) */
  ok: boolean;
  /** when they did, unix seconds (absent: not compared, or by an app before 2.17, which keeps "ok" but not this) */
  oa?: number;
  /** when this account first saw another key for this person than the pinned one, unix seconds (absent: never, or
   *  only by an app before 2.17); only shown while the key differs, gone with the pin once the new key is verified */
  x?: number;
}

export interface ContactsDoc {
  v: number;
  c: Record<string, Contact>;
  /** the highest roster seq seen per share id (section 2.7 point 2), kept with the account; absent: none */
  r?: Record<string, number>;
}

export const emptyContacts = (): ContactsDoc => ({ v: 0, c: {} });

const ID_RE = /^[0-9a-f]{32}$/;

function validContact(x: unknown): x is Contact {
  if (!x || typeof x !== "object") return false;
  const c = x as Record<string, unknown>;
  if (typeof c.e !== "string" || c.e.length === 0 || typeof c.k !== "string" || typeof c.ok !== "boolean") return false;
  if (typeof c.at !== "number" || !Number.isSafeInteger(c.at) || c.at < 0) return false;
  for (const f of ["oa", "x"] as const) if (c[f] !== undefined && (typeof c[f] !== "number" || !Number.isSafeInteger(c[f]) || (c[f] as number) < 0)) return false;
  return /^[A-Za-z0-9_-]+$/.test(c.k) && Math.floor((c.k.length * 3) / 4) === SIG_PUBKEY_LEN;
}

/** A contact with only the known fields (the optional dates only when set). */
function cleanContact(x: Contact): Contact {
  const out: Contact = { e: x.e, k: x.k, at: x.at, ok: x.ok };
  if (x.ok && x.oa !== undefined) out.oa = x.oa;
  if (x.x !== undefined) out.x = x.x;
  return out;
}

function checkDoc(d: unknown): ContactsDoc {
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("bad contacts");
  const { v, c, r } = d as Record<string, unknown>;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || !c || typeof c !== "object" || Array.isArray(c)) throw new Error("bad contacts");
  const out: ContactsDoc = { v, c: {} };
  for (const [id, x] of Object.entries(c as Record<string, unknown>)) {
    if (!ID_RE.test(id) || !validContact(x)) throw new Error("bad contacts");
    out.c[id] = cleanContact(x);
  }
  if (r !== undefined) {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("bad contacts");
    const marks: Record<string, number> = {};
    for (const [id, n] of Object.entries(r as Record<string, unknown>)) {
      if (!ID_RE.test(id) || typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error("bad contacts");
      marks[id] = n;
    }
    if (Object.keys(marks).length) out.r = marks;
  }
  return out;
}

function docKey(s: Sodium, masterKey: Uint8Array): Uint8Array {
  return subkey(s, masterKey, CTX.contacts, 0);
}

export function encryptContacts(s: Sodium, doc: ContactsDoc, masterKey: Uint8Array, userId: string, nonce?: Uint8Array): Uint8Array {
  id16(userId);
  const d = checkDoc(doc);
  if (d.v < 1) throw new Error("bad contacts version");
  const k = docKey(s, masterKey);
  try {
    return seal(s, s.pad(s.from_string(JSON.stringify(d)), PAD), k, CONTACTS_LABEL, userId, nonce);
  } finally {
    s.memzero(k);
  }
}

/** Thrown for a document older than one this device saw: the server rolled it back. */
export class ContactsRollback extends Error {
  constructor(public readonly v: number, public readonly seen: number) { super("the contacts document is older than one this device saw"); }
}

/** Opens the document; refuses one whose v is below seenV, the highest this device saw. */
export function decryptContacts(s: Sodium, blob: Uint8Array, masterKey: Uint8Array, userId: string, seenV: number): ContactsDoc {
  id16(userId);
  const k = docKey(s, masterKey);
  let d: ContactsDoc;
  try {
    d = checkDoc(JSON.parse(s.to_string(s.unpad(open(s, blob, k, CONTACTS_LABEL, userId), PAD))));
  } finally {
    s.memzero(k);
  }
  if (d.v < 1) throw new Error("bad contacts version");
  if (d.v < seenV) throw new ContactsRollback(d.v, seenV);
  return d;
}

/**
 * The server's document merged with this device's own copy. Both are authentic (only the account can write them),
 * but either may be behind: pins only one of them has are kept, and where both pin a person, the newer document wins
 * (a changed key is pinned only after comparing, which writes a newer one); "compared" stays set if either has it for
 * the same key. changed: the result differs from the server's copy and must be written (with v one higher).
 */
export function mergeContacts(server: ContactsDoc | null, device: ContactsDoc | null): { doc: ContactsDoc; changed: boolean } {
  const a = server ?? emptyContacts();
  const b = device ?? emptyContacts();
  const [newer, older] = a.v >= b.v ? [a, b] : [b, a];
  const c: Record<string, Contact> = {};
  for (const [id, x] of Object.entries(older.c)) c[id] = { ...x };
  for (const [id, x] of Object.entries(newer.c)) {
    const o = c[id];
    c[id] = o && o.k === x.k ? mergeSame(x, o) : { ...x };
  }
  const r = maxMarks(a.r, b.r);
  const changed = !sameDoc(c, a.c) || !sameMarks(r, a.r);
  const doc: ContactsDoc = { v: changed ? Math.max(a.v, b.v) + 1 : a.v, c };
  if (r) doc.r = r;
  return { doc, changed };
}

/** One person pinned with the same key in both copies: compared if either says so (with the earlier known date),
 *  another key first seen at the earlier noted time. */
function mergeSame(n: Contact, o: Contact): Contact {
  const out: Contact = { ...n, ok: n.ok || o.ok };
  const oa = [n.ok ? n.oa : undefined, o.ok ? o.oa : undefined].filter((v): v is number => v !== undefined);
  if (out.ok && oa.length) out.oa = Math.min(...oa); else delete out.oa;
  const x = [n.x, o.x].filter((v): v is number => v !== undefined);
  if (x.length) out.x = Math.min(...x); else delete out.x;
  return out;
}

/** Each share's higher roster seq of the two (the marks only ever go up). */
function maxMarks(x: Record<string, number> | undefined, y: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!x && !y) return undefined;
  const out: Record<string, number> = { ...x };
  for (const [id, n] of Object.entries(y ?? {})) out[id] = Math.max(out[id] ?? 0, n);
  return Object.keys(out).length ? out : undefined;
}

function sameMarks(x: Record<string, number> | undefined, y: Record<string, number> | undefined): boolean {
  const kx = Object.keys(x ?? {}), ky = Object.keys(y ?? {});
  return kx.length === ky.length && kx.every((id) => y![id] === x![id]);
}

/** The document with these roster seqs noted (v one higher), or the same document when none is higher than noted. */
export function noteRosterSeqs(doc: ContactsDoc, seqs: Record<string, number>): ContactsDoc {
  const up = Object.entries(seqs).filter(([id, n]) => ID_RE.test(id) && Number.isSafeInteger(n) && n >= 1 && n > (doc.r?.[id] ?? 0));
  if (!up.length) return doc;
  const r = { ...doc.r };
  for (const [id, n] of up) r[id] = n;
  return { ...doc, v: doc.v + 1, r };
}

/** The highest roster seq the account noted for a share (0: none). */
export const rosterSeqOf = (doc: ContactsDoc | null | undefined, shareId: string): number => doc?.r?.[shareId] ?? 0;

// ---- the marker that stays on a device over sign-outs ----

const SEEN_LABEL = "contacts/seen";

/** The marker's storage name for this account: from its master key, so nothing but the account can tell whose it is. */
export function seenName(s: Sodium, masterKey: Uint8Array): string {
  const k = docKey(s, masterKey);
  try {
    return s.to_hex(s.crypto_generichash(16, s.from_string("cipherfilm/contacts-seen/v1"), k));
  } finally {
    s.memzero(k);
  }
}

/** What the marker says: this account (user id) had a contacts document of version v on this device. */
export interface Seen { u: string; v: number }

export function sealSeen(s: Sodium, masterKey: Uint8Array, m: Seen): Uint8Array {
  id16(m.u);
  if (!Number.isSafeInteger(m.v) || m.v < 1) throw new Error("bad marker");
  const k = docKey(s, masterKey);
  try {
    return seal(s, s.from_string(JSON.stringify({ u: m.u, v: m.v })), k, SEEN_LABEL, "");
  } finally {
    s.memzero(k);
  }
}

/** Opens the marker; throws for one that isn't this account's or isn't well formed. */
export function openSeen(s: Sodium, masterKey: Uint8Array, blob: Uint8Array): Seen {
  const k = docKey(s, masterKey);
  try {
    const m = JSON.parse(s.to_string(open(s, blob, k, SEEN_LABEL, ""))) as Record<string, unknown>;
    if (typeof m.u !== "string" || !ID_RE.test(m.u) || typeof m.v !== "number" || !Number.isSafeInteger(m.v) || m.v < 1) throw new Error("bad marker");
    return { u: m.u, v: m.v };
  } finally {
    s.memzero(k);
  }
}

/** Why sharing stops until the person decides (shown under Account › Sharing):
 *  unreadable: a copy of the document (the server's or this device's) doesn't open;
 *  missing: none comes, or only an older one than seen, though this device or the account's shares say one exists;
 *  account: the server reports another user id for this account than this device knows. */
export type ContactsProblem = "unreadable" | "missing" | "account";

export class ContactsBlocked extends Error {
  constructor(public readonly problem: ContactsProblem) {
    super(problem === "account"
      ? "Sharing is stopped: the server reports your account differently than this device knows it. Contact your administrator."
      : "Sharing is stopped: your list of trusted sharing keys is missing or can't be read. See Account › Sharing.");
  }
}

/** What a device found while loading the document. */
export interface ContactsSources {
  /** the marker kept on this device (null: none) */
  seen: Seen | null;
  /** the user id the server reports */
  userId: string;
  /** this device's copy: none, one that doesn't open, or the document */
  device: "none" | "unreadable" | ContactsDoc;
  /** the server's copy: none (404), one that doesn't open, one older than seen, or the document */
  server: "none" | "unreadable" | "older" | ContactsDoc;
}

/**
 * The one rule both apps load the document by: null when the pins can be used (merged from what is there), else why
 * not. A copy that exists but doesn't open never counts as "no pins" (the server, or another account id, would get a
 * fresh first use); no document while the marker says this account had one here is "missing"; a marker of another
 * user id is "account". "fresh" (no document anywhere, no marker) is no problem by itself: the caller checks the
 * account's shares (contactsFresh).
 */
export function contactsProblem(src: ContactsSources): ContactsProblem | null {
  if (src.seen && src.seen.u !== src.userId) return "account";
  if (src.device === "unreadable" || src.server === "unreadable") return "unreadable";
  const have = typeof src.server === "object" || typeof src.device === "object";
  if (!have && (src.seen || src.server === "older")) return "missing";
  return null;
}

/** No document anywhere and nothing on this device says there was one: a first use, unless the account's shares
 *  say otherwise (an own share or one joined means this account pinned or noted something before). */
export const contactsFresh = (src: ContactsSources): boolean => !src.seen && src.device === "none" && src.server === "none";

/** The shares the server lists (GET /api/shares) contradict a first use: one this account owns or joined. */
export const sharesContradictFresh = (shares: unknown): boolean =>
  Array.isArray(shares) && shares.some((x) => !!x && typeof x === "object" && ((x as { state?: unknown }).state === "owner" || (x as { state?: unknown }).state === "joined"));

/** The document to start again with after the person chose to (Account › Sharing), above every version seen, so no
 *  device takes an older copy over it: the pins and roster marks of every copy that still opens (the server's or the
 *  device's, when only the other one is missing or unreadable), merged; no pins only when none opens. Each was
 *  written under the master key, so either is the account's own. */
export function restartContacts(seenV: number, readable: (ContactsDoc | null | undefined)[] = []): ContactsDoc {
  let kept: ContactsDoc | null = null;
  for (const d of readable) if (d) kept = kept ? mergeContacts(kept, d).doc : d;
  const doc: ContactsDoc = { v: Math.max(0, seenV, kept?.v ?? 0) + 1, c: {} };
  for (const [id, x] of Object.entries(kept?.c ?? {})) doc.c[id] = { ...x };
  if (kept?.r && Object.keys(kept.r).length) doc.r = { ...kept.r };
  return doc;
}

function sameDoc(x: Record<string, Contact>, y: Record<string, Contact>): boolean {
  const kx = Object.keys(x);
  if (kx.length !== Object.keys(y).length) return false;
  return kx.every((id) => {
    const p = x[id], q = y[id];
    return !!q && p.e === q.e && p.k === q.k && p.at === q.at && p.ok === q.ok && p.oa === q.oa && p.x === q.x;
  });
}

/** Another account's public keys, as the server hands them out (lookup, shares). */
export interface PublicKeys {
  user_id: string;
  email: string;
  sig_pubkey: string;
  identity_sig: string;
  pubkey: string;
  kem_pubkey: string;
}

export interface Identity {
  userId: string;
  email: string;
  sigPubkey: Uint8Array;
  kemPubkey: Uint8Array;
  fp: Uint8Array;
}

/** The account's identity statement checked with the sig_pubkey next to it (section 2.3); null when it doesn't
 *  verify. Pinning (pinState) is what makes the key trusted. */
export function verifyIdentity(s: Sodium, k: PublicKeys): Identity | null {
  try {
    const sigPubkey = unb64(s, k.sig_pubkey);
    const pubkey = unb64(s, k.pubkey);
    const kemPubkey = unb64(s, k.kem_pubkey);
    if (kemPubkey.length !== KEM_PK_LEN) return null;
    const p = identityPayload(k.user_id, k.email, sigPubkey, pubkey, kemPubkey);
    if (!verify(s, sigPubkey, SIGN_LABEL.identity, p, unb64(s, k.identity_sig))) return null;
    return { userId: k.user_id, email: normEmail(k.email), sigPubkey, kemPubkey, fp: fingerprint(s, sigPubkey) };
  } catch {
    return null;
  }
}

/** new: never seen, pin it; same: the pinned key; changed: a different key than pinned, stop until compared again. */
export type PinState = "new" | "same" | "changed";

export function pinState(s: Sodium, doc: ContactsDoc, id: Identity): PinState {
  const c = doc.c[id.userId];
  if (c) return c.k === b64(s, id.sigPubkey) ? "same" : "changed";
  // never pinned under this user id, but the e-mail is pinned under another one: a different account under the same
  // e-mail (deleted and made again) or a server lying (section 2.6) stops like a changed key, never a silent "new"
  return sameEmailElsewhere(doc, id).length ? "changed" : "new";
}

/** The pinned user ids other than this identity's whose e-mail is this identity's. */
function sameEmailElsewhere(doc: ContactsDoc, id: Identity): string[] {
  const e = normEmail(id.email);
  return Object.entries(doc.c).filter(([uid, x]) => uid !== id.userId && normEmail(x.e) === e).map(([uid]) => uid);
}

/**
 * The document with this identity pinned (v one higher). For a "changed" key only after the person verified the new
 * one (compared the number or scanned the code): pass compared = true, otherwise it throws. A changed key is a new
 * entry: nothing of the old one carries over (not "compared", not its dates). Pinning the same key again keeps
 * "compared" and its date; compared now sets them.
 */
export function pin(s: Sodium, doc: ContactsDoc, id: Identity, now: number, compared = false): ContactsDoc {
  const state = pinState(s, doc, id);
  if (state === "changed" && !compared) throw new Error("the key changed: compare the safety number first");
  const old = doc.c[id.userId];
  const t = Math.floor(now);
  let entry: Contact;
  if (state === "same") {
    entry = { ...old, e: id.email, ok: old.ok || compared };
    if (compared && !old.ok) entry.oa = t;
    delete entry.x; // the pinned key again: no other key stands
  } else {
    entry = { e: id.email, k: b64(s, id.sigPubkey), at: t, ok: compared };
    if (compared) entry.oa = t;
  }
  const c = { ...doc.c, [id.userId]: entry };
  // compared and confirmed: the e-mail now belongs to this account; an older pin under it goes
  if (state === "changed") for (const uid of sameEmailElsewhere(doc, id)) delete c[uid];
  return { ...doc, v: doc.v + 1, c };
}

/** "They match" (or a matching scan) for a pinned contact whose key is this one. */
export function markCompared(s: Sodium, doc: ContactsDoc, id: Identity, now = Date.now() / 1000): ContactsDoc {
  if (pinState(s, doc, id) !== "same") throw new Error("not the pinned key");
  return pin(s, doc, id, now, true);
}

/**
 * Notes when this account first saw another key for this person than pinned (Verify encryption shows "Key changed
 * on ..."), on the pin under their user id, or under their e-mail when the user id is new. The same document when
 * the key isn't a changed one or the time is noted already. Nothing else changes: the stop stays until verified.
 */
export function noteKeyChanged(s: Sodium, doc: ContactsDoc, id: Identity, now: number): ContactsDoc {
  if (pinState(s, doc, id) !== "changed") return doc;
  const uids = doc.c[id.userId] ? [id.userId] : sameEmailElsewhere(doc, id);
  const todo = uids.filter((uid) => doc.c[uid].x === undefined);
  if (!todo.length) return doc;
  const c = { ...doc.c };
  for (const uid of todo) c[uid] = { ...c[uid], x: Math.floor(now) };
  return { ...doc, v: doc.v + 1, c };
}
