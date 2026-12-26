// The people whose signing keys this account pinned (docs/SHARING.md §2.6): one encrypted document on the server
// (PUT /api/me/blobs/contacts, under a subkey of the master key), and this browser's own copy of it. Both are
// authentic (only the master key writes them), either can be behind: they are merged (crypto/contacts.ts
// mergeContacts), and a server copy older than the newest this browser saw is refused, so a pin can't be rolled back
// to "never seen". The browser's copy is the same sealed document, in its storage under a name made from the
// account's own fingerprint (not the user id the server reports), kept over locks, deleted at sign-out.
//
// A pin is made the first time this account sees a person's identity (inviting them, looking at their invitation,
// seeing them as a member). A different key than the pinned one stops everything with that person until the two
// compare their safety code again and the person confirms (pin with compared = true).
import { api, ApiError } from "./api";
import { b64, getSodium, unb64, type Sodium } from "./crypto/sodium";
import {
  ContactsRollback, decryptContacts, emptyContacts, encryptContacts, markCompared, mergeContacts, pin, pinState,
  verifyIdentity, type ContactsDoc, type Identity, type PinState, type PublicKeys,
} from "./crypto/contacts";
import { safetyCode } from "./crypto/sign";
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

function readDevice(s: Sodium, master: Uint8Array, userId: string): { doc: ContactsDoc | null; v: number } {
  try {
    const name = STORE + deviceName(s);
    const raw = JSON.parse(localStorage.getItem(name) ?? "null") as { blob?: unknown; v?: unknown } | null;
    const v = typeof raw?.v === "number" && Number.isSafeInteger(raw.v) && raw.v > 0 ? raw.v : 0;
    if (typeof raw?.blob !== "string") return { doc: null, v };
    return { doc: decryptContacts(s, unb64(s, raw.blob), master, userId, 0), v };
  } catch { return { doc: null, v: 0 }; } // storage off or damaged: the server's copy alone (this session)
}

function writeDevice(s: Sodium, master: Uint8Array, userId: string, d: ContactsDoc) {
  if (d.v < 1) return;
  try { localStorage.setItem(STORE + deviceName(s), JSON.stringify({ blob: b64(s, encryptContacts(s, d, master, userId)), v: d.v })); } catch { /* storage off */ }
}

const need = () => {
  const master = mem.masterKey, me = mem.me;
  if (!master || !me) throw new Error("Unlock your library first.");
  return { master, userId: me.user.id };
};

async function fetchServer(s: Sodium, master: Uint8Array, userId: string, seen: number): Promise<{ doc: ContactsDoc | null; version: number }> {
  let r: { data_enc: string; version: number };
  try {
    r = await api<{ data_enc: string; version: number }>("GET", "/api/me/blobs/contacts");
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { doc: null, version: 0 };
    throw e;
  }
  try {
    return { doc: decryptContacts(s, unb64(s, r.data_enc), master, userId, seen), version: r.version };
  } catch (e) {
    if (e instanceof ContactsRollback) rolledBack = true;
    // older than seen, or unreadable: this browser's copy stands, and is written over it
    return { doc: null, version: r.version };
  }
}

/** Loads the pins (server and this browser's copy, merged; written back where either was behind). */
export function loadContacts(force = false): Promise<ContactsDoc> {
  const { master, userId } = need();
  if (!force && doc && docMaster === master) return Promise.resolve(doc);
  if (loading && !force) return loading;
  const p = (async () => {
    const s = await getSodium();
    const dev = readDevice(s, master, userId);
    const seen = Math.max(dev.v, dev.doc?.v ?? 0, docMaster === master ? doc?.v ?? 0 : 0);
    const srv = await fetchServer(s, master, userId, seen);
    const local = docMaster === master && doc && (!dev.doc || doc.v > dev.doc.v) ? doc : dev.doc;
    const merged = mergeContacts(srv.doc, local);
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
    const merged = mergeContacts(srv.doc, d);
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
    doc = f(s, d);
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
  return { id, state, compared: state === "same" && !!d.c[id.userId]?.ok };
}

/** The same, with the pins already loaded (no request). */
export function checkIdentityNow(s: Sodium, k: PublicKeys): Checked | null {
  const id = verifyIdentity(s, k);
  if (!id || id.userId !== k.user_id) return null;
  const d = doc ?? emptyContacts();
  const state = pinState(s, d, id);
  return { id, state, compared: state === "same" && !!d.c[id.userId]?.ok };
}

/** Pins a person's key the first time it is seen (state "new"). A changed key only with compared = true: after the
 *  two compared their safety code. The same key again changes nothing (but "compared" if set now). */
export function pinContact(id: Identity, compared = false): Promise<void> {
  return update((s, d) => {
    const st = pinState(s, d, id);
    if (st === "same" && (!compared || d.c[id.userId].ok)) return d;
    return pin(s, d, id, Date.now() / 1000, compared);
  });
}

/** "Mark as compared" for a pinned key. */
export const markContactCompared = (id: Identity): Promise<void> => update((s, d) => markCompared(s, d, id));

/** The safety code this account and the person compare (§2.6): 6 groups of 5 digits, the same on both sides. */
export async function safetyCodeWith(theirFp: Uint8Array): Promise<string[]> {
  const s = await getSodium();
  return safetyCode(s, ownSigning(s).fp, theirFp);
}

/** The account's own fingerprint, shown under Account › Sharing, in groups of four hex digits. */
export async function ownFingerprint(): Promise<string[]> {
  const s = await getSodium();
  return (toHex(ownSigning(s).fp).match(/.{4}/g) ?? []).slice(0, 12);
}

/** The pinned people, for Account › Sharing. */
export function contactList(): { userId: string; email: string; at: number; compared: boolean; key: string }[] {
  return Object.entries(doc?.c ?? {}).map(([userId, c]) => ({ userId, email: c.e, at: c.at, compared: c.ok, key: c.k })).sort((a, b) => a.email.localeCompare(b.email));
}

/** At lock and sign-out: the document leaves memory (this browser's sealed copy stays until sign-out). */
export function forgetContacts(): void {
  doc = null; docMaster = null; serverVersion = 0; loading = null; chain = Promise.resolve(); rolledBack = false;
  changed();
}

/** At sign-out: this browser's copies of the pins go too. */
export function forgetDeviceContacts(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(STORE)) localStorage.removeItem(k); }
  } catch { /* storage off */ }
}
