// The people this account shares with, and the signing key pinned for each (docs/SHARING.md section 2.6): pinned on
// first use (an invitation looked at, someone invited, a member seen), kept in one encrypted document on the server
// (@crypto/contacts, PUT /api/me/blobs/contacts) and in this phone's own copy, so a server that rolls the document back
// or withholds it gets no fresh first use. A key that differs from the pinned one stops everything with that person
// until the two verified it again (Verify encryption: the QR code or the safety number, app/verify.tsx).
//
// The phone's copy is in its private files, encrypted like the server's (under the master key, bound to the account),
// named by the account's public key as computed here (as the metadata versions, library.ts), never by what the server
// says; deleted at the person's own sign-out.
import { useSyncExternalStore } from "react";
import { Directory, File, Paths } from "expo-file-system";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import {
  ContactsBlocked, contactsFresh, contactsProblem, ContactsRollback, decryptContacts, emptyContacts, encryptContacts, markCompared, mergeContacts,
  noteKeyChanged, noteRosterSeqs, openSeen, pin, pinState, restartContacts, rosterSeqOf, sealSeen, seenName, sharesContradictFresh, verifyIdentity,
  type ContactsDoc, type ContactsProblem, type ContactsSources, type Identity, type PinState, type PublicKeys, type Seen,
} from "@crypto/contacts";
import { fingerprint } from "@crypto/sign";
import { checkScan, safetyNumber, verifyCode, verifyStatus, type ScanResult, type VerifyStatus } from "@crypto/verify";
import { accountKeyPair } from "@crypto/item";
import { versionStoreId } from "@crypto/metaVersion";
import { normEmail } from "@crypto/account";
import { api, ApiError } from "./api";
import { onOwnSignOut, onWipe, session } from "./session";
import { currentUnlock, type Unlock } from "./unlock";
import { ownSigning } from "./sigkey";
import { t } from "./i18n";

export type { Identity, PinState, PublicKeys, ScanResult, VerifyStatus };

const PATH = "/api/me/blobs/contacts";
const DIR = () => new Directory(Paths.document, "cf-contacts");

const SEEN_DIR = () => new Directory(Paths.document, "cf-contacts-seen");

let doc: ContactsDoc | null = null; // the merged document, while unlocked
let version = 0; // the server's version of its copy (0: none yet)
let rolledBack = false; // the server handed out an older document than this phone saw
let blocked: ContactsProblem | null = null; // sharing stops until the person decides (Account › Sharing)
let loading: Promise<ContactsDoc> | null = null;
let wipes = 0;
const subs = new Set<() => void>();
let snap: { doc: ContactsDoc | null; rolledBack: boolean; blocked: ContactsProblem | null } = { doc: null, rolledBack: false, blocked: null };
const emit = () => { snap = { doc, rolledBack, blocked }; subs.forEach((f) => f()); };
onWipe(() => { wipes++; doc = null; version = 0; loading = null; rolledBack = false; blocked = null; emit(); });
export const contactsBlocked = () => blocked;
export const useContacts = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => snap);

function deviceFile(s: Sodium, u: Unlock): File {
  const pair = accountKeyPair(s, unb64(s, u.me.wrapped_privkey), u.masterKey, normEmail(u.me.user.email));
  s.memzero(pair.sk);
  return new File(DIR(), `${versionStoreId(pair.pk)}.bin`);
}

/** The marker this phone keeps over sign-outs: this account had a document of version v here (@crypto/contacts). */
function seenFile(s: Sodium, u: Unlock): File {
  return new File(SEEN_DIR(), `${seenName(s, u.masterKey)}.bin`);
}
function readSeen(s: Sodium, u: Unlock): Seen | null {
  try {
    const f = seenFile(s, u);
    return f.exists ? openSeen(s, u.masterKey, f.bytesSync()) : null;
  } catch { return null; } // damaged: only the server and this phone's copy count
}
function writeSeen(s: Sodium, u: Unlock, v: number) {
  if (v < 1) return;
  try {
    const cur = readSeen(s, u);
    if (cur && cur.u === u.me.user.id && cur.v >= v) return;
    SEEN_DIR().create({ intermediates: true, idempotent: true });
    seenFile(s, u).write(sealSeen(s, u.masterKey, { u: u.me.user.id, v: Math.max(v, cur?.v ?? 0) })).catch(() => { /* the next write */ });
  } catch { /* the next write */ }
}

function readDevice(s: Sodium, u: Unlock): ContactsSources["device"] {
  let f: File;
  try {
    f = deviceFile(s, u);
    if (!f.exists) return "none";
  } catch { return "none"; }
  // a copy that exists but doesn't open (another user id reported for this account, or damaged) is never "no pins"
  try { return decryptContacts(s, f.bytesSync(), u.masterKey, u.me.user.id, 0); } catch { return "unreadable"; }
}

function writeDevice(s: Sodium, u: Unlock, d: ContactsDoc) {
  if (d.v < 1) return;
  try {
    u.check();
    DIR().create({ intermediates: true, idempotent: true });
    deviceFile(s, u).write(encryptContacts(s, d, u.masterKey, u.me.user.id)).catch(() => { /* tried again at the next change */ });
  } catch { /* tried again at the next change */ }
  writeSeen(s, u, d.v);
}

const docOf = (x: ContactsSources["device"] | ContactsSources["server"]): ContactsDoc | null => (typeof x === "object" ? x : null);

function stop(p: ContactsProblem): never {
  blocked = p;
  emit();
  const e = new ContactsBlocked(p);
  e.message = p === "account"
    ? t("Sharing is stopped: the server reports your account differently than this device knows it. Contact your administrator.")
    : t("Sharing is stopped: your list of trusted sharing keys is missing or can't be read. See Account › Sharing.");
  throw e;
}

/** The document: the server's merged with this phone's copy (and written back where they differ). A copy that
 *  doesn't open, or no document where this phone or the account's own shares say there was one, stops sharing
 *  (ContactsBlocked) instead of giving everyone a fresh first use (docs/SHARING.md section 2.6). */
export function loadContacts(): Promise<ContactsDoc> {
  if (doc) return Promise.resolve(doc);
  loading ??= (async () => {
    const u = currentUnlock();
    const w = wipes;
    const s = await getSodium();
    const seen = readSeen(s, u);
    const device = readDevice(s, u);
    const seenV = Math.max(seen?.v ?? 0, docOf(device)?.v ?? 0);
    let server: ContactsSources["server"] = "none";
    let at = 0;
    rolledBack = false;
    try {
      const r = await api<{ data_enc: string; version: number }>("GET", PATH);
      at = r.version;
      try {
        server = decryptContacts(s, unb64(s, r.data_enc), u.masterKey, u.me.user.id, seenV);
      } catch (e) {
        if (e instanceof ContactsRollback) { rolledBack = true; server = "older"; } // the phone's copy wins
        else server = "unreadable";
      }
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    if (w !== wipes) throw new Error(t("Unlock your library first."));
    version = at;
    const src: ContactsSources = { seen, userId: u.me.user.id, device, server };
    const problem = contactsProblem(src);
    if (problem) stop(problem);
    if (contactsFresh(src)) {
      // nothing anywhere: a first use, unless the account owns or joined a share (then it pinned or noted before)
      const listed = await api<{ shares?: unknown }>("GET", "/api/shares").catch((e) => {
        if (e instanceof ApiError && (e.status === 404 || e.status === 405)) return { shares: [] };
        throw e;
      });
      if (sharesContradictFresh(listed?.shares)) stop("missing");
    }
    if (w !== wipes) throw new Error(t("Unlock your library first."));
    blocked = null;
    const dev = docOf(device);
    const m = mergeContacts(docOf(server), dev);
    doc = m.doc;
    if (m.changed || (dev && dev.v < doc.v) || !dev) writeDevice(s, u, doc);
    if (m.changed && doc.v >= 1) await save(s, u, doc).catch(() => { /* the next change writes it */ });
    emit();
    return doc;
  })().finally(() => { loading = null; });
  return loading;
}

/** Starts the list of trusted keys again after sharing stopped because it was missing or unreadable: the person's
 *  decision under Account › Sharing, after the warning. It keeps the pins and roster marks of every copy that still
 *  opens (the server's, this phone's), and is empty only when none does. A server copy older than the newest this phone
 *  saw is left out (the rollback check of loading): its pins may be ones the account since replaced. Its version is
 *  above every one seen here. */
export async function startContactsAgain(): Promise<void> {
  if (blocked !== "missing" && blocked !== "unreadable") throw new Error(t("Your contacts don't need to be started again."));
  const u = currentUnlock();
  const s = await getSodium();
  const seen = readSeen(s, u);
  const device = readDevice(s, u);
  const seenV = Math.max(seen?.v ?? 0, docOf(device)?.v ?? 0);
  let at = 0;
  let fromServer: ContactsDoc | null = null;
  try {
    const r = await api<{ data_enc: string; version: number }>("GET", PATH);
    at = r.version;
    // unreadable or older than seen: written over, its pins not kept
    try { fromServer = decryptContacts(s, unb64(s, r.data_enc), u.masterKey, u.me.user.id, seenV); } catch { /* see above */ }
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
  }
  const fresh = restartContacts(Math.max(seenV, fromServer?.v ?? 0), [fromServer, docOf(device)]);
  u.check();
  const r = await api<{ version: number }>("PUT", PATH, { data_enc: b64(s, encryptContacts(s, fresh, u.masterKey, u.me.user.id)), version: at });
  version = r.version; doc = fresh; blocked = null; rolledBack = false;
  writeDevice(s, u, fresh);
  emit();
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

/** Makes sure the account has a document (an empty one, version 1, if none yet) before it owns or joins a share:
 *  from then on no document is a stop, never a first use (loadContacts). */
export const ensureContacts = async (): Promise<void> => { await change((d) => (d.v >= 1 ? d : { ...d, v: 1 })); };

/** The highest roster seq the account noted for a share (0: none, or not loaded). */
export const notedRosterSeq = (shareId: string): number => rosterSeqOf(doc, shareId);

/** Notes roster seqs that passed their checks in the account's document, so a new phone, or this one after
 *  sign-out, refuses an older roster too (section 2.7 point 2). One write for those higher than noted. */
export async function noteRosterSeqsInContacts(seqs: Record<string, number>): Promise<void> {
  await change((d) => noteRosterSeqs(d, seqs));
}

/** The contacts document changed on another device (live update): read again when next needed. */
export function contactsChanged() { if (doc) { doc = null; loadContacts().catch(() => {}); } }

export interface Person {
  /** null: the identity statement doesn't verify (the server sent keys this account never signed) */
  identity: Identity | null;
  /** new: never seen here; same: the pinned key; changed: not the pinned key (stop until compared again) */
  pin: PinState | "bad";
  /** this account verified them (the safety number or the QR code), for the pinned key */
  compared: boolean;
}

/** What this phone knows of someone's keys as the server hands them out (nothing is pinned here). */
export function personOf(s: Sodium, d: ContactsDoc, k: PublicKeys): Person {
  const identity = verifyIdentity(s, k);
  if (!identity) return { identity: null, pin: "bad", compared: false };
  const state = pinState(s, d, identity);
  if (state === "changed") noticeChanged(s, d, identity);
  return { identity, pin: state, compared: state === "same" && !!d.c[identity.userId]?.ok };
}

/** A changed key seen: when, noted once in the document (Verify encryption shows "Key changed on ..."). In the
 *  background; a failure only means it is noted at the next sight. */
function noticeChanged(s: Sodium, d: ContactsDoc, id: Identity) {
  if (noteKeyChanged(s, d, id, 0) === d) return; // noted already
  change((cur) => noteKeyChanged(s, cur, id, Date.now() / 1000)).catch(() => { /* the next sight */ });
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

/** The twelve groups of five digits two people compare: this account's fingerprint with theirs (@crypto/verify). */
export async function safetyNumberWith(id: Identity): Promise<string[]> {
  const u = currentUnlock();
  const s = await getSodium();
  return safetyNumber(s, ownSigning(s, u.masterKey).fp, id.fp);
}

/** The QR code's text for this account and the person: the same on both screens (and the web's). */
export async function verifyCodeWith(id: Identity): Promise<string> {
  const u = currentUnlock();
  const s = await getSodium();
  return verifyCode(s, { userId: u.me.user.id, fp: ownSigning(s, u.masterKey).fp }, { userId: id.userId, fp: id.fp });
}

/** What a scanned text says about this account and the person. Changes nothing (only a match is then confirmed). */
export async function scanWith(text: string, id: Identity): Promise<ScanResult> {
  const u = currentUnlock();
  const s = await getSodium();
  return checkScan(s, text, { userId: u.me.user.id, fp: ownSigning(s, u.masterKey).fp }, { userId: id.userId, fp: id.fp });
}

/** The status at the top of Verify encryption: from the document as loaded (unknown while it isn't, or is stopped). */
export function verifyStatusOf(d: ContactsDoc | null, p: Person | null): VerifyStatus {
  return verifyStatus(blocked ? null : d, p?.identity ?? null, p?.pin ?? null);
}

/** Verified (the numbers match, or a scan matched): a key not pinned yet, or a changed one, is pinned as verified; a
 *  pinned one is marked. Only ever for the identity the screen showed. */
export async function verifiedPerson(p: Person): Promise<void> {
  if (!p.identity) throw new Error(t("This person's keys couldn't be verified."));
  if (compareStep(p) === "pin") await pinPerson(p.identity, true); else await markPersonCompared(p.identity);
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

// the phone's copy goes at the person's own sign-out; the marker (cf-contacts-seen) stays: sealed under a key only
// the account's master key gives, it says nothing to anyone else, and it keeps a server from treating the next
// sign-in here as a first use
onOwnSignOut(() => {
  try { const d = DIR(); if (d.exists) d.delete(); } catch { /* best effort */ }
});
