// The version of an item's encrypted metadata (docs/CRYPTO.md, "Metadata version"): `mv`, a counter inside the
// encrypted metadata that every change of it raises by one (an upload has none: version 0). The server can't change it
// (the metadata is sealed), but it could hand out an older sealed copy it kept, to bring back a removed place or undo
// an edit. Each device remembers the highest version it has seen of each item, and which sealed copy that was, and
// never goes back: in a session it keeps showing the newer metadata; after a restart (when only the number is known)
// the item is marked `stale`. A stale item is handled like a locked one (edit/folders.ts): no open view shows it,
// nothing of it is kept on disk, and nothing writes on top of it. Shared by the web app and the Android app
// (@crypto/metaVersion).
import { Sha256 } from "./sha256";

/** The metadata's version: its `mv`, or 0 (an upload, or a change by an app from before versions). */
export function metaVersion(meta: unknown): number {
  const v = (meta as { mv?: unknown } | null | undefined)?.mv;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}

/** The metadata as the next change writes it: the version one higher. */
export function nextVersion<T extends object>(meta: T): T & { mv: number } {
  return { ...meta, mv: metaVersion(meta) + 1 };
}

/** Which sealed copy of the metadata this is: the SHA-256 (hex) of its meta_enc as the server lists it. A change sends
 *  it as its `base` (PUT /api/items/{id}/meta), so the server refuses it when the item changed meanwhile. */
export function metaDigest(metaEnc: string): string {
  const b = new Uint8Array(metaEnc.length);
  for (let i = 0; i < metaEnc.length; i++) b[i] = metaEnc.charCodeAt(i) & 0xff; // base64: ASCII only
  return new Sha256().update(b).hex();
}

/**
 * The name the versions seen are kept under for one account: the first 16 bytes of the SHA-256 of the account's public
 * key (X25519, 32 bytes), as lowercase hex (32 characters). The public key is the one computed from the private key the
 * master key opened (crypto/item.ts accountKeyPair), never the server's copy of it or its user id: a server that
 * changes what it reports can't point this device at an empty record and have it accept older metadata again. The
 * Android app names its record the same way.
 */
export function versionStoreId(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error("not an account public key");
  return new Sha256().update(publicKey).hex().slice(0, 32);
}

/** How many items' versions are kept (those with a version above 0 only). When it is full, a further item's metadata
 *  can't be checked and is handled as stale; only entries of items whose key is only sealed to a public key make room
 *  (below), and this device's own changes are always noted (wrote). */
export const KEEP_VERSIONS = 50_000;

/** How many of them may be of items whose key is only sealed to a public key (version 2 or 3), which anyone holding
 *  that key can add, the server included: past this, the oldest of those make room. Items a server inserts can then
 *  take at most this many places, never the ones of the owner's own items, nor keep this device from noting its own
 *  changes. */
export const KEEP_SEALED_VERSIONS = 10_000;

/** What is kept of a digest: 64 bits tell two sealed copies apart (the server can't choose either's bytes). */
const short = (d: string | undefined) => (d && /^[0-9a-f]{16,64}$/.test(d) ? d.slice(0, 16) : undefined);

/**
 * The highest metadata version seen per item, and which sealed copy it was, for one account on this device. load/save
 * keep it across restarts and locks (only item ids, numbers and digests: nothing of the photos); only the person's own
 * sign-out, deleting the account or leaving the server deletes it, never a session the server ended. check() says
 * whether a copy may be shown and notes it.
 */
export class HighWater {
  private seen: Map<string, { v: number; d?: string }>;
  /** the ids of `seen` noted from an item whose key is only sealed to a public key, oldest first */
  private sealed = new Set<string>();
  private dirty = false;
  private save?: (entries: [string, number, string?, 1?][]) => void;
  private max: number;
  private maxSealed: number;
  private reload?: () => unknown;

  /** reload: what is stored now (written by another tab or process meanwhile), merged in before each save, so a save
   *  never drops a version noted elsewhere. */
  constructor(save?: (entries: [string, number, string?, 1?][]) => void, loaded?: unknown, max = KEEP_VERSIONS, reload?: () => unknown, maxSealed = Math.min(KEEP_SEALED_VERSIONS, max)) {
    this.save = save;
    this.max = max;
    this.maxSealed = maxSealed;
    this.reload = reload;
    this.seen = new Map();
    this.merge(loaded);
    this.dirty = false;
  }

  /** Takes in stored entries (as save writes them), keeping the higher version of each item, and at the same version
   *  the digest already known here (or theirs, when none is). Malformed entries are skipped. Whether anything changed. */
  merge(loaded: unknown): boolean {
    if (!Array.isArray(loaded)) return false;
    let changed = false;
    for (const e of loaded) {
      if (!(Array.isArray(e) && typeof e[0] === "string" && /^[0-9a-f]{32}$/.test(e[0]) && Number.isSafeInteger(e[1]) && e[1] > 0)) continue;
      const was = this.seen.get(e[0]), d = typeof e[2] === "string" ? short(e[2]) : undefined;
      if (was && (was.v > e[1] || (was.v === e[1] && (was.d || !d)))) continue;
      this.seen.set(e[0], { v: e[1], d });
      // sealed only if every copy that noted it says so: one noted from an owner-made key stays the owner's
      if (e[3] === 1 && (!was || this.sealed.has(e[0]))) this.sealed.add(e[0]); else this.sealed.delete(e[0]);
      changed = true;
    }
    while (this.sealed.size > this.maxSealed) this.dropSealed();
    if (changed) this.dirty = true;
    return changed;
  }

  /** Makes room: the oldest entry of a sealed item goes. */
  private dropSealed() {
    const id = this.sealed.values().next().value;
    if (id === undefined) return;
    this.sealed.delete(id);
    this.seen.delete(id);
    this.dirty = true;
  }

  /** The highest version seen of an item; 0 when none above 0. */
  highest(id: string): number { return this.seen.get(id)?.v ?? 0; }

  /** Whether this copy may be shown, without noting it: false for an older version than one seen (a replay), for
   *  another copy at the version seen (two changes made from the same older copy: only one is the one seen here), and
   *  for an item not seen before once the store is full and no sealed item's entry can make room (it can't be checked). */
  accepts(id: string, version: number, digest?: string): boolean {
    const was = this.seen.get(id);
    if (!was) return version === 0 || this.seen.size < this.max || this.sealed.size > 0;
    if (version < was.v) return false;
    const d = short(digest);
    return !(version === was.v && d && was.d && d !== was.d);
  }

  /** accepts(), and notes the copy when it is accepted. sealed: the item's key is only sealed to a public key (anyone
   *  holding it could have added the item); its entry is among the ones that make room. */
  check(id: string, version: number, digest?: string, sealed = false): boolean {
    if (!this.accepts(id, version, digest)) return false;
    this.note(id, version, digest, sealed);
    return true;
  }

  /** This device wrote this copy itself (it is the newest it knows): always noted, also when the store is full (a
   *  sealed item's entry makes room, else the oldest), so a copy from before the change is never taken again. */
  wrote(id: string, version: number, digest: string) {
    const was = this.seen.get(id);
    if (was && !this.accepts(id, version, digest)) return; // an older version than seen: nothing to note
    this.note(id, version, digest, false, true);
  }

  private note(id: string, version: number, digest?: string, sealed = false, own = false) {
    if (version === 0) return;
    const was = this.seen.get(id), d = short(digest);
    // written here, or noted from an owner-made key: no longer one that makes room
    const owner = !sealed || own;
    if (was && was.v === version && (was.d || !d)) {
      if (owner && this.sealed.delete(id)) this.dirty = true;
      return;
    }
    if (!was) {
      if (sealed && !own && this.sealed.size >= this.maxSealed) this.dropSealed();
      if (this.seen.size >= this.max) {
        if (this.sealed.size) this.dropSealed();
        else if (own) { const oldest = this.seen.keys().next().value; if (oldest !== undefined) this.seen.delete(oldest); }
        else return; // (accepts said no already)
      }
    }
    this.seen.set(id, { v: version, d });
    if (owner) this.sealed.delete(id);
    else if (!was) this.sealed.add(id);
    this.dirty = true;
  }

  /** Writes what changed since the last flush (after a list was decrypted), merged with what is stored now. */
  flush() {
    if (!this.dirty) return;
    if (this.reload) { try { this.merge(this.reload()); } catch { /* unreadable: what this one holds is written */ } }
    this.dirty = false;
    // a sealed item's entry carries a 1 at the end (older versions read the first three and ignore it)
    this.save?.([...this.seen].map(([id, { v, d }]): [string, number, string?, 1?] => (this.sealed.has(id) ? [id, v, d ?? "", 1] : d ? [id, v, d] : [id, v])));
  }
}
