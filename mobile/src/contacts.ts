// The people this account shares with, and the signing key pinned for each (docs/SHARING.md section 2.6): pinned on
// first use (an invitation looked at, someone invited, a member seen), kept in one encrypted document on the server
// (@crypto/contacts, PUT /api/me/blobs/contacts) and in this phone's own copy, so a server that rolls the document back
// or withholds it gets no fresh first use. A key that differs from the pinned one stops everything with that person
// until the two compared their safety code again.
//
// The phone's copy is in its private files, encrypted like the server's (under the master key, bound to the account),
// named by the account's public key as computed here (as the metadata versions, library.ts), never by what the server
// says; deleted at the person's own sign-out.
import { useSyncExternalStore } from "react";
import { Directory, File, Paths } from "expo-file-system";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { ContactsRollback, decryptContacts, emptyContacts, encryptContacts, markCompared, mergeContacts, pin, pinState, verifyIdentity, type ContactsDoc, type Identity, type PinState, type PublicKeys } from "@crypto/contacts";
import { fingerprint, safetyCode } from "@crypto/sign";
import { accountKeyPair } from "@crypto/item";
import { versionStoreId } from "@crypto/metaVersion";
import { normEmail } from "@crypto/account";
import { api, ApiError } from "./api";
import { onOwnSignOut, onWipe, session } from "./session";
import { currentUnlock, type Unlock } from "./unlock";
import { ownSigning } from "./sigkey";
import { t } from "./i18n";

export type { Identity, PinState, PublicKeys };

const PATH = "/api/me/blobs/contacts";
const DIR = () => new Directory(Paths.document, "cf-contacts");

let doc: ContactsDoc | null = null; // the merged document, while unlocked
let version = 0; // the server's version of its copy (0: none yet)
let rolledBack = false; // the server handed out an older document than this phone saw
let loading: Promise<ContactsDoc> | null = null;
let wipes = 0;
const subs = new Set<() => void>();
let snap: { doc: ContactsDoc | null; rolledBack: boolean } = { doc: null, rolledBack: false };
const emit = () => { snap = { doc, rolledBack }; subs.forEach((f) => f()); };
onWipe(() => { wipes++; doc = null; version = 0; loading = null; rolledBack = false; emit(); });
export const useContacts = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => snap);

function deviceFile(s: Sodium, u: Unlock): File {
  const pair = accountKeyPair(s, unb64(s, u.me.wrapped_privkey), u.masterKey, normEmail(u.me.user.email));
  s.memzero(pair.sk);
  return new File(DIR(), `${versionStoreId(pair.pk)}.bin`);
}

function readDevice(s: Sodium, u: Unlock): ContactsDoc | null {
  try {
    const f = deviceFile(s, u);
    if (!f.exists) return null;
    return decryptContacts(s, f.bytesSync(), u.masterKey, u.me.user.id, 0);
  } catch { return null; } // unreadable: the server's copy (and new pins) only
}

function writeDevice(s: Sodium, u: Unlock, d: ContactsDoc) {
  if (d.v < 1) return;
  try {
    u.check();
    DIR().create({ intermediates: true, idempotent: true });
    deviceFile(s, u).write(encryptContacts(s, d, u.masterKey, u.me.user.id)).catch(() => { /* tried again at the next change */ });
  } catch { /* tried again at the next change */ }
}

/** The document: the server's merged with this phone's copy (and written back where they differ). */
export function loadContacts(): Promise<ContactsDoc> {
  if (doc) return Promise.resolve(doc);
  loading ??= (async () => {
    const u = currentUnlock();
    const w = wipes;
    const s = await getSodium();
    const device = readDevice(s, u);
    let server: ContactsDoc | null = null;
    let at = 0;
    rolledBack = false;
    try {
      const r = await api<{ data_enc: string; version: number }>("GET", PATH);
      at = r.version;
      server = decryptContacts(s, unb64(s, r.data_enc), u.masterKey, u.me.user.id, device?.v ?? 0);
    } catch (e) {
      if (e instanceof ContactsRollback) rolledBack = true; // the phone's copy wins; written over the old one below
      else if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    if (w !== wipes) throw new Error(t("Unlock your library first."));
    version = at;
    const m = mergeContacts(server, device);
    doc = m.doc;
    if (m.changed || (device && device.v < doc.v) || !device) writeDevice(s, u, doc);
    if (m.changed && doc.v >= 1) await save(s, u, doc).catch(() => { /* the next change writes it */ });
    emit();
    return doc;
  })().finally(() => { loading = null; });
  return loading;
}

async function save(s: Sodium, u: Unlock, d: ContactsDoc): Promise<void> {
  u.check();
  const r = await api<{ version: number }>("PUT", PATH, { data_enc: b64(s, encryptContacts(s, d, u.masterKey, u.me.user.id)), version });
  version = r.version;
}

/** Applies a change to the document and saves it (the phone's copy first); another device's write in between (409) is
 *  read and merged, and the change applied again. */
async function change(f: (d: ContactsDoc) => ContactsDoc): Promise<ContactsDoc> {
  const u = currentUnlock();
  const s = await getSodium();
  for (let i = 0; i < 4; i++) {
    const cur = await loadContacts();
    const next = f(cur);
    if (next === cur) return cur;
    u.check();
    doc = next;
    writeDevice(s, u, next);
    emit();
    try {
      await save(s, u, next);
      return next;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
      doc = null; // read again and merged with this phone's copy, which has the change
    }
  }
  throw new Error(t("Couldn't save. Try again."));
}

/** The contacts document changed on another device (live update): read again when next needed. */
export function contactsChanged() { if (doc) { doc = null; loadContacts().catch(() => {}); } }

export interface Person {
  /** null: the identity statement doesn't verify (the server sent keys this account never signed) */
  identity: Identity | null;
  /** new: never seen here; same: the pinned key; changed: not the pinned key (stop until compared again) */
  pin: PinState | "bad";
  /** the person and this account said they compared their safety code (for the pinned key) */
  compared: boolean;
}

/** What this phone knows of someone's keys as the server hands them out (nothing is pinned here). */
export function personOf(s: Sodium, d: ContactsDoc, k: PublicKeys): Person {
  const identity = verifyIdentity(s, k);
  if (!identity) return { identity: null, pin: "bad", compared: false };
  const state = pinState(s, d, identity);
  return { identity, pin: state, compared: state === "same" && !!d.c[identity.userId]?.ok };
}

export async function lookPerson(k: PublicKeys): Promise<Person> {
  const s = await getSodium();
  return personOf(s, await loadContacts(), k);
}

/** Pins a key seen for the first time (TOFU), or a changed one after comparing (compared = true). */
export async function pinPerson(id: Identity, compared = false): Promise<void> {
  const s = await getSodium();
  await change((d) => {
    const st = pinState(s, d, id);
    if (st === "same" && (!compared || d.c[id.userId]?.ok) && d.c[id.userId]?.e === id.email) return d;
    return pin(s, d, id, Date.now() / 1000, compared);
  });
}

/** What "Mark as compared" (or "Trust the new key") does for a person: a key not pinned yet, or a changed one, is
 *  pinned as compared; only a key already pinned is marked (markCompared refuses any other). */
export const compareStep = (p: Pick<Person, "pin">): "pin" | "mark" => (p.pin === "changed" || p.pin === "new" ? "pin" : "mark");

/** "Mark as compared" for someone whose key is the pinned one. */
export async function markPersonCompared(id: Identity): Promise<void> {
  const s = await getSodium();
  await change((d) => (d.c[id.userId]?.ok ? d : markCompared(s, d, id)));
}

/** Pins every new identity at once (a share's owner and members seen): one write. Never a changed one. */
export async function pinNew(ids: Identity[]): Promise<void> {
  const s = await getSodium();
  const d0 = await loadContacts();
  if (!ids.some((id) => pinState(s, d0, id) === "new")) return;
  await change((d) => {
    let out = d;
    for (const id of ids) if (pinState(s, out, id) === "new") out = pin(s, out, id, Date.now() / 1000);
    return out;
  });
}

/** The six groups of five digits two people compare: this account's fingerprint with theirs. */
export async function safetyCodeWith(id: Identity): Promise<string[]> {
  const u = currentUnlock();
  const s = await getSodium();
  return safetyCode(s, ownSigning(s, u.masterKey).fp, id.fp);
}

/** This account's own fingerprint, for Account › Sharing (as groups of four hex characters). */
export async function ownFingerprint(): Promise<string> {
  const u = currentUnlock();
  const s = await getSodium();
  return groupHex(s.to_hex(ownSigning(s, u.masterKey).fp));
}
export const groupHex = (hex: string) => (hex.match(/.{1,4}/g) ?? []).join(" ");

/** The pinned people as the document has them (Account › Sharing): their pinned key, its fingerprint. */
export function pinnedPeople(s: Sodium, d: ContactsDoc): Person[] {
  const out: Person[] = [];
  for (const [userId, c] of Object.entries(d.c)) {
    try {
      const sigPubkey = unb64(s, c.k);
      out.push({ identity: { userId, email: c.e, sigPubkey, kemPubkey: new Uint8Array(0), fp: fingerprint(s, sigPubkey) }, pin: "same", compared: c.ok });
    } catch { /* not a key: left out */ }
  }
  return out.sort((a, b) => a.identity!.email.localeCompare(b.identity!.email));
}

/** The emptied document for a new account (used by the tests). */
export const freshContacts = emptyContacts;

onOwnSignOut(() => {
  try { const d = DIR(); if (d.exists) d.delete(); } catch { /* best effort */ }
});
