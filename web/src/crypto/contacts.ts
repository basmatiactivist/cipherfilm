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
//   {"v": 7, "c": {"<user_id>": {"e": "<e-mail>", "k": "<b64 sig_pubkey>", "at": <unix s>, "ok": <compared>}}}
// v goes up by one at every write; a device refuses a document older than the newest it saw (rollback), and keeps its
// own copy of the pins, so a server withholding the document gets no fresh first use either.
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
  /** the person said they compared the safety code */
  ok: boolean;
}

export interface ContactsDoc { v: number; c: Record<string, Contact> }

export const emptyContacts = (): ContactsDoc => ({ v: 0, c: {} });

const ID_RE = /^[0-9a-f]{32}$/;

function validContact(x: unknown): x is Contact {
  if (!x || typeof x !== "object") return false;
  const c = x as Record<string, unknown>;
  if (typeof c.e !== "string" || c.e.length === 0 || typeof c.k !== "string" || typeof c.ok !== "boolean") return false;
  if (typeof c.at !== "number" || !Number.isSafeInteger(c.at) || c.at < 0) return false;
  return /^[A-Za-z0-9_-]+$/.test(c.k) && Math.floor((c.k.length * 3) / 4) === SIG_PUBKEY_LEN;
}

function checkDoc(d: unknown): ContactsDoc {
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("bad contacts");
  const { v, c } = d as Record<string, unknown>;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || !c || typeof c !== "object" || Array.isArray(c)) throw new Error("bad contacts");
  const out: ContactsDoc = { v, c: {} };
  for (const [id, x] of Object.entries(c as Record<string, unknown>)) {
    if (!ID_RE.test(id) || !validContact(x)) throw new Error("bad contacts");
    out.c[id] = { e: x.e, k: x.k, at: x.at, ok: x.ok };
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
    c[id] = o && o.k === x.k ? { ...x, ok: x.ok || o.ok } : { ...x };
  }
  const changed = !sameDoc(c, a.c);
  return { doc: { v: changed ? Math.max(a.v, b.v) + 1 : a.v, c }, changed };
}

function sameDoc(x: Record<string, Contact>, y: Record<string, Contact>): boolean {
  const kx = Object.keys(x);
  if (kx.length !== Object.keys(y).length) return false;
  return kx.every((id) => {
    const p = x[id], q = y[id];
    return !!q && p.e === q.e && p.k === q.k && p.at === q.at && p.ok === q.ok;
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
 * The document with this identity pinned (v one higher). For a "changed" key only after the person compared the new
 * safety code: pass compared = true, otherwise it throws. Pinning the same key again keeps "compared" and the date.
 */
export function pin(s: Sodium, doc: ContactsDoc, id: Identity, now: number, compared = false): ContactsDoc {
  const state = pinState(s, doc, id);
  if (state === "changed" && !compared) throw new Error("the key changed: compare the safety code first");
  const old = doc.c[id.userId];
  const entry: Contact = state === "same"
    ? { ...old, e: id.email, ok: old.ok || compared }
    : { e: id.email, k: b64(s, id.sigPubkey), at: Math.floor(now), ok: compared };
  const c = { ...doc.c, [id.userId]: entry };
  // compared and confirmed: the e-mail now belongs to this account; an older pin under it goes
  if (state === "changed") for (const uid of sameEmailElsewhere(doc, id)) delete c[uid];
  return { v: doc.v + 1, c };
}

/** "Mark as compared" for a pinned contact whose key is this one. */
export function markCompared(s: Sodium, doc: ContactsDoc, id: Identity): ContactsDoc {
  if (pinState(s, doc, id) !== "same") throw new Error("not the pinned key");
  return pin(s, doc, id, 0, true);
}
