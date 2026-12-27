// The people whose signing keys this account pinned (docs/SHARING.md §2.6): one encrypted document on the server
// (PUT /api/me/blobs/contacts, under a subkey of the master key), and this browser's own copy of it. Both are
// authentic (only the master key writes them), either can be behind: they are merged (crypto/contacts.ts
// mergeContacts), and a server copy older than the newest this browser saw is refused, so a pin can't be rolled back
// to "never seen". The browser's copy is the same sealed document, in its storage under a name made from the
// account's own fingerprint (not the user id the server reports), kept over locks, deleted at sign-out.
//
// A pin is made the first time this account sees a person's identity (inviting them, looking at their invitation,
// seeing them as a member). A different key than the pinned one stops everything with that person until the two
// verify again (Verify encryption: the safety number or the QR code) and the person confirms (pin with compared = true).
import { api, ApiError } from "./api";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import {
  ContactsBlocked, contactsFresh, contactsProblem, ContactsRollback, decryptContacts, encryptContacts, markCompared, mergeContacts,
  noteKeyChanged, noteRosterSeqs, openSeen, pin, pinState, restartContacts, rosterSeqOf, sealSeen, seenName, sharesContradictFresh, verifyIdentity,
  type ContactsDoc, type ContactsProblem, type ContactsSources, type Identity, type PinState, type PublicKeys, type Seen,
} from "./crypto/contacts";
import { fingerprint } from "./crypto/sign";
import { checkScan, safetyNumber, verifyCode, verifyStatus, type ScanResult, type VerifyStatus } from "./crypto/verify";
import { mem } from "./state";
import { ownSigning } from "./sigkey";

const STORE = "cf-contacts:";
const toHex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");

/** This browser's storage names for the account: from its own fingerprint, which a server can't change. */
export function deviceName(s: Sodium): string {
  return toHex(ownSigning(s).fp.subarray(0, 16));
}

let doc: ContactsDoc | null = null;
let serverVersion = 0; // the blob's version on the server (its optimistic lock), 0: none yet
let docMaster: Uint8Array | null = null;
let loading: Promise<ContactsDoc> | null = null;
let chain: Promise<unknown> = Promise.resolve();
/** The server handed out a document older than one this browser saw: shown under Account › Sharing. */
let rolledBack = false;
const listeners = new Set<() => void>();
const changed = () => { for (const f of listeners) f(); };
export function onContacts(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }
export const contactsRolledBack = () => rolledBack;

/** The problem that stops sharing until the person decides (Account › Sharing), or null. */
let blocked: ContactsProblem | null = null;
export const contactsBlocked = () => blocked;

const SEEN = "cf-contacts-seen:";

/** The marker this browser keeps over sign-outs: this account had a document of version v here (crypto/contacts.ts). */
function readSeen(s: Sodium, master: Uint8Array): Seen | null {
  try {
    const raw = localStorage.getItem(SEEN + seenName(s, master));
    return raw ? openSeen(s, master, unb64(s, raw)) : null;
  } catch { return null; } // storage off or damaged: only the server and this browser's copy count
}

function writeSeen(s: Sodium, master: Uint8Array, userId: string, v: number) {
  if (v < 1) return;
  const cur = readSeen(s, master);
  if (cur && cur.u === userId && cur.v >= v) return;
  try { localStorage.setItem(SEEN + seenName(s, master), b64(s, sealSeen(s, master, { u: userId, v: Math.max(v, cur?.v ?? 0) }))); } catch { /* storage off */ }
}

function readDevice(s: Sodium, master: Uint8Array, userId: string): { doc: ContactsSources["device"]; v: number } {
  let raw: { blob?: unknown; v?: unknown } | null;
  try {
    raw = JSON.parse(localStorage.getItem(STORE + deviceName(s)) ?? "null") as { blob?: unknown; v?: unknown } | null;
  } catch { return { doc: "none", v: 0 }; } // storage off: the server's copy alone (this session)
  const v = typeof raw?.v === "number" && Number.isSafeInteger(raw.v) && raw.v > 0 ? raw.v : 0;
  if (!raw || typeof raw.blob !== "string") return { doc: "none", v };
  // a copy that exists but doesn't open (another user id reported for this account, or damaged) is never "no pins"
  try { return { doc: decryptContacts(s, unb64(s, raw.blob), master, userId, 0), v }; } catch { return { doc: "unreadable", v }; }
}

function writeDevice(s: Sodium, master: Uint8Array, userId: string, d: ContactsDoc) {
  if (d.v < 1) return;
  try { localStorage.setItem(STORE + deviceName(s), JSON.stringify({ blob: b64(s, encryptContacts(s, d, master, userId)), v: d.v })); } catch { /* storage off */ }
  writeSeen(s, master, userId, d.v);
}

const need = () => {
  const master = mem.masterKey, me = mem.me;
  if (!master || !me) throw new Error("Unlock your library first.");
  return { master, userId: me.user.id };
};

async function fetchServer(s: Sodium, master: Uint8Array, userId: string, seen: number): Promise<{ doc: ContactsSources["server"]; version: number }> {
  let r: { data_enc: string; version: number };
  try {
    r = await api<{ data_enc: string; version: number }>("GET", "/api/me/blobs/contacts");
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { doc: "none", version: 0 };
    throw e;
  }
  try {
    return { doc: decryptContacts(s, unb64(s, r.data_enc), master, userId, seen), version: r.version };
  } catch (e) {
    if (e instanceof ContactsRollback) { rolledBack = true; return { doc: "older", version: r.version }; } // this browser's copy stands
    return { doc: "unreadable", version: r.version };
  }
}

const docOf = (x: ContactsSources["device"] | ContactsSources["server"]): ContactsDoc | null => (typeof x === "object" ? x : null);

/** Stops: the problem is kept (Account › Sharing shows it) and thrown. */
function stop(p: ContactsProblem): never {
  blocked = p;
  changed();
  throw new ContactsBlocked(p);
}

/** Loads the pins (server and this browser's copy, merged; written back where either was behind). A copy that
 *  doesn't open, or no document where this browser or the account's own shares say there was one, stops sharing
 *  (ContactsBlocked) instead of giving everyone a fresh first use (docs/SHARING.md §2.6). */
export function loadContacts(force = false): Promise<ContactsDoc> {
  const { master, userId } = need();
  if (!force && doc && docMaster === master) return Promise.resolve(doc);
  if (loading && !force) return loading;
  const p = (async () => {
    const s = await getSodium();
    const seen = readSeen(s, master);
    const dev = readDevice(s, master, userId);
    const held = docMaster === master ? doc : null;
    const seenV = Math.max(seen?.v ?? 0, dev.v, docOf(dev.doc)?.v ?? 0, held?.v ?? 0);
    const srv = await fetchServer(s, master, userId, seenV);
    const src: ContactsSources = { seen, userId, device: dev.doc === "none" && held ? held : dev.doc, server: srv.doc };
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
    blocked = null;
    const devDoc = docOf(dev.doc);
    const local = held && (!devDoc || held.v > devDoc.v) ? held : devDoc;
    const merged = mergeContacts(docOf(srv.doc), local);
    if (mem.masterKey !== master) throw new Error("Unlock your library first.");
    doc = merged.doc; docMaster = master; serverVersion = srv.version;
    if (merged.changed && (merged.doc.v > 0)) await write(s, master, userId);
    else writeDevice(s, master, userId, doc);
    changed();
    return doc;
  })().finally(() => { if (loading === p) loading = null; });
  loading = p;
  return p;
}

/**
 * Starts the list of trusted keys again after sharing stopped because it was missing or unreadable: the person's
 * decision under Account › Sharing, after the warning that a server hiding the list could then swap keys. It keeps
 * the pins and roster marks of every copy that still opens (the server's, this browser's, the one in memory), and is
 * empty only when none does. A server copy older than the newest this browser saw is left out (the rollback check of
 * loading): its pins may be ones the account since replaced. Its version is above every one seen here, so no device of
 * the account takes an older copy over it; the pins of another device of the account that still has its copy come
 * back when it merges.
 */
export async function startContactsAgain(): Promise<void> {
  const { master, userId } = need();
  if (blocked !== "missing" && blocked !== "unreadable") throw new Error("Your contacts don't need to be started again.");
  const s = await getSodium();
  const seen = readSeen(s, master);
  const dev = readDevice(s, master, userId);
  const held = docMaster === master ? doc : null;
  const seenV = Math.max(seen?.v ?? 0, dev.v, docOf(dev.doc)?.v ?? 0, held?.v ?? 0);
  const srv = await fetchServer(s, master, userId, seenV).catch(() => ({ doc: "none" as const, version: 0 }));
  const fresh = restartContacts(Math.max(seenV, docOf(srv.doc)?.v ?? 0), [docOf(srv.doc), docOf(dev.doc), held]);
  const r = await api<{ version: number }>("PUT", "/api/me/blobs/contacts", { data_enc: b64(s, encryptContacts(s, fresh, master, userId)), version: srv.version });
  if (mem.masterKey !== master) throw new Error("Unlock your library first.");
  doc = fresh; docMaster = master; serverVersion = r.version; blocked = null; rolledBack = false;
  writeDevice(s, master, userId, fresh);
  changed();
}

async function write(s: Sodium, master: Uint8Array, userId: string): Promise<void> {
  const d = doc!;
  writeDevice(s, master, userId, d);
  try {
    const r = await api<{ version: number }>("PUT", "/api/me/blobs/contacts", { data_enc: b64(s, encryptContacts(s, d, master, userId)), version: serverVersion });
    serverVersion = r.version;
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 409)) throw e;
    // another device wrote meanwhile: theirs and ours merged, written once more
    const srv = await fetchServer(s, master, userId, d.v);
    if (srv.doc === "unreadable") stop("unreadable");
    const merged = mergeContacts(docOf(srv.doc), d);
    doc = merged.doc; serverVersion = srv.version;
    writeDevice(s, master, userId, doc);
    if (merged.changed) {
      const r = await api<{ version: number }>("PUT", "/api/me/blobs/contacts", { data_enc: b64(s, encryptContacts(s, doc, master, userId)), version: serverVersion });
      serverVersion = r.version;
    }
  }
}

/** One change to the document at a time, on the newest copy. */
function update(f: (s: Sodium, d: ContactsDoc) => ContactsDoc): Promise<void> {
  const run = chain.then(async () => {
    const { master, userId } = need();
    const s = await getSodium();
    const d = await loadContacts();
    const next = f(s, d);
    if (next === d) return;
    doc = next;
    await write(s, master, userId);
    changed();
  });
  chain = run.catch(() => {});
  return run;
}

/** A person's identity as the server hands it out, checked (its statement verifies with the key next to it), and
 *  how it stands against the pins. null: it doesn't verify, never to be used. */
export interface Checked { id: Identity; state: PinState; compared: boolean }
export async function checkIdentity(k: PublicKeys): Promise<Checked | null> {
  const s = await getSodium();
  const id = verifyIdentity(s, k);
  if (!id || id.userId !== k.user_id) return null;
  const d = await loadContacts();
  const state = pinState(s, d, id);
  if (state === "changed") noticeChanged(id);
  return { id, state, compared: state === "same" && !!d.c[id.userId]?.ok };
}

/** A changed key seen: when, noted once in the document (Verify encryption shows "Key changed on ..."). In the
 *  background; a failure only means the date is noted at the next sight. */
function noticeChanged(id: Identity): void {
  const d0 = docMaster === mem.masterKey && doc ? doc : null;
  if (d0 && Object.entries(d0.c).some(([uid, c]) => (uid === id.userId || c.e === id.email) && c.x !== undefined)) return;
  update((s, d) => noteKeyChanged(s, d, id, Date.now() / 1000)).catch(() => {});
}

/** The same, with the pins already loaded (no request). */
export function checkIdentityNow(s: Sodium, k: PublicKeys): Checked | null {
  const id = verifyIdentity(s, k);
  if (!id || id.userId !== k.user_id) return null;
  // never against an empty list in place of one not loaded (or stopped): that would make everyone "new"
  if (blocked) throw new ContactsBlocked(blocked);
  if (!doc || docMaster !== mem.masterKey) throw new Error("Your contacts aren't loaded yet. Try again in a moment.");
  const d = doc;
  const state = pinState(s, d, id);
  if (state === "changed") noticeChanged(id);
  return { id, state, compared: state === "same" && !!d.c[id.userId]?.ok };
}

/** Pins a person's key the first time it is seen (state "new"). A changed key only with compared = true: after the
 *  two verified it (the safety number or the QR code). The same key again changes nothing (but "compared" if set now). */
export function pinContact(id: Identity, compared = false): Promise<void> {
  return update((s, d) => {
    const st = pinState(s, d, id);
    if (st === "same" && (!compared || d.c[id.userId].ok)) return d;
    return pin(s, d, id, Date.now() / 1000, compared);
  });
}

/** The highest roster seq the account noted for a share, from the document as loaded (0: none or not loaded). */
export const notedRosterSeq = (shareId: string): number => (docMaster === mem.masterKey ? rosterSeqOf(doc, shareId) : 0);

/** Notes roster seqs that passed their checks in the account's document, so a new browser, or this one after
 *  sign-out, refuses an older roster too (§2.7 point 2). One write for those higher than noted; none otherwise. */
export const noteRosterSeqsInContacts = (seqs: Record<string, number>): Promise<void> => update((_s, d) => noteRosterSeqs(d, seqs));

/** Makes sure the account has a document (an empty one, version 1, if none yet) before it owns or joins a share:
 *  from then on no document is a stop, never a first use (loadContacts). */
export const ensureContacts = (): Promise<void> => update((_s, d) => (d.v >= 1 ? d : { ...d, v: 1 }));

/** "They match" for a pinned key. */
export const markContactCompared = (id: Identity): Promise<void> => update((s, d) => markCompared(s, d, id));

/** Verified (the numbers match, or a scan matched): a key not pinned yet, or a changed one, is pinned as compared; a
 *  pinned one is marked. Never for a key the person didn't see verified: the caller passes the identity shown. */
export const verifiedContact = (id: Identity): Promise<void> => pinContact(id, true);

/** The safety number this account and the person compare (§2.6): 12 groups of 5 digits, the same on both sides. */
export async function safetyNumberWith(theirFp: Uint8Array): Promise<string[]> {
  const s = await getSodium();
  return safetyNumber(s, ownSigning(s).fp, theirFp);
}

/** The QR code's text for this account and the person: the same on both screens. */
export async function verifyCodeWith(them: Identity): Promise<string> {
  const s = await getSodium();
  return verifyCode(s, { userId: mem.me!.user.id, fp: ownSigning(s).fp }, { userId: them.userId, fp: them.fp });
}

/** What a scanned text says about this account and the person (crypto/verify.ts checkScan). Changes nothing. */
export async function scanWith(text: string, them: Identity): Promise<ScanResult> {
  const s = await getSodium();
  return checkScan(s, text, { userId: mem.me!.user.id, fp: ownSigning(s).fp }, { userId: them.userId, fp: them.fp });
}

/** The status at the top of Verify encryption, from the pins as loaded (unknown while they aren't). */
export async function verifyStatusOf(id: Identity | null): Promise<VerifyStatus> {
  if (!id) return { kind: "unknown" };
  const s = await getSodium();
  const d = docMaster === mem.masterKey ? doc : null;
  return verifyStatus(d, id, d && !blocked ? pinState(s, d, id) : null);
}

/** A pinned person as an identity (their pinned key; no X-Wing key: for showing and verifying, never for sealing). */
export async function pinnedIdentity(userId: string): Promise<Identity | null> {
  const c = docMaster === mem.masterKey ? doc?.c[userId] : undefined;
  if (!c) return null;
  const s = await getSodium();
  try {
    const sigPubkey = unb64(s, c.k);
    return { userId, email: c.e, sigPubkey, kemPubkey: new Uint8Array(0), fp: fingerprint(s, sigPubkey) };
  } catch { return null; }
}

/** The account's own fingerprint, shown under Account › Sharing, in groups of four hex digits. */
export async function ownFingerprint(): Promise<string[]> {
  const s = await getSodium();
  return (toHex(ownSigning(s).fp).match(/.{4}/g) ?? []).slice(0, 12);
}

/** The pinned people, for Account › Sharing. */
export function contactList(): { userId: string; email: string; at: number; compared: boolean; comparedAt?: number; changedAt?: number; key: string }[] {
  return Object.entries(doc?.c ?? {}).map(([userId, c]) => ({ userId, email: c.e, at: c.at, compared: c.ok, comparedAt: c.oa, changedAt: c.x, key: c.k })).sort((a, b) => a.email.localeCompare(b.email));
}

/** At lock and sign-out: the document leaves memory (this browser's sealed copy stays until sign-out). */
export function forgetContacts(): void {
  doc = null; docMaster = null; serverVersion = 0; loading = null; chain = Promise.resolve(); rolledBack = false; blocked = null;
  changed();
}

/** At sign-out: this browser's copies of the pins go too. The marker (cf-contacts-seen:) stays: sealed under a key
 *  only the account's master key gives, it says nothing to anyone else, and it keeps a server from treating the next
 *  sign-in here as a first use. */
export function forgetDeviceContacts(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(STORE)) localStorage.removeItem(k); }
  } catch { /* storage off */ }
}
