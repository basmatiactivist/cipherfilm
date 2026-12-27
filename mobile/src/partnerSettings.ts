// The owner's partner settings on the phone (docs/SHARING.md section 19, @crypto/partner): from which date, which
// people, whether places go along, and which partner share they are for. One document sealed under the master key,
// stored as the account's blob "partner" (GET/PUT /api/me/blobs/partner, versioned like the contacts document: a PUT
// names the server's version it read, 0 when there is none, and gets 409 when another device wrote meanwhile).
//
// Rollback: the highest document version this phone saw for the account is kept in its private files (a file named
// by a keyed hash of the master key, like the contacts marker; numbers only), and kept over sign-outs. A document
// older than that is refused (PartnerRollback): the catch-up then adds nothing, and the next write goes above it.
import { Directory, File, Paths } from "expo-file-system";
import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { decryptPartnerSettings, encryptPartnerSettings, PartnerRollback, checkPartnerSettings, type PartnerSettings } from "@crypto/partner";
import { api, ApiError } from "./api";
import { currentUnlock, type Unlock } from "./unlock";
import { t } from "./i18n";

const PATH = "/api/me/blobs/partner";
const DIR = () => new Directory(Paths.document, "cf-partner-seen");

/** The marker's name: a keyed hash of the master key (never the e-mail or the user id). */
function markerName(s: Sodium, master: Uint8Array): string {
  return s.to_hex(s.crypto_generichash(16, s.from_string("cipherfilm/partner-seen/v1"), s.crypto_generichash(32, master, s.from_string("cipherfilm/partner-seen-key"))));
}

// what this run noted already (the file is written in the background)
const noted = new Map<string, number>();

/** The highest settings version this phone saw for the account (0: none). */
export function seenPartnerV(s: Sodium, u: Unlock): number {
  const name = markerName(s, u.masterKey);
  let v = noted.get(name) ?? 0;
  try {
    const f = new File(DIR(), `${name}.json`);
    if (f.exists) {
      const x = JSON.parse(f.textSync()) as { u?: unknown; v?: unknown };
      if (x && x.u === u.me.user.id && Number.isSafeInteger(x.v) && (x.v as number) > v) v = x.v as number;
    }
  } catch { /* damaged: what this run noted */ }
  return v;
}

/** Notes that the account had a document of version v (only ever raised). */
export function notePartnerV(s: Sodium, u: Unlock, v: number) {
  if (!Number.isSafeInteger(v) || v < 1 || v <= seenPartnerV(s, u)) return;
  const name = markerName(s, u.masterKey);
  noted.set(name, v);
  try {
    DIR().create({ intermediates: true, idempotent: true });
    void Promise.resolve(new File(DIR(), `${name}.json`).write(JSON.stringify({ u: u.me.user.id, v }))).catch(() => { /* the next note */ });
  } catch { /* the next note */ }
}

export interface LoadedSettings {
  /** the document, opened and checked; null: none, or it didn't open (problem says which) */
  doc: PartnerSettings | null;
  /** the server's version of its copy (0: none): what the next write names */
  version: number;
  /** rollback: older than one this phone saw; unreadable: it doesn't open (or isn't one) */
  problem?: "rollback" | "unreadable";
}

/** The settings as the server has them, opened here. */
export async function loadPartnerSettings(u: Unlock = currentUnlock()): Promise<LoadedSettings> {
  const s = await getSodium();
  let r: { data_enc: string; version: number };
  try {
    r = await api<{ data_enc: string; version: number }>("GET", PATH);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { doc: null, version: 0 };
    throw e;
  }
  u.check();
  const version = Number.isSafeInteger(r?.version) && r.version > 0 ? r.version : 0;
  try {
    const doc = decryptPartnerSettings(s, unb64(s, r.data_enc), u.masterKey, u.me.user.id, seenPartnerV(s, u));
    notePartnerV(s, u, doc.v);
    return { doc, version };
  } catch (e) {
    return { doc: null, version, problem: e instanceof PartnerRollback ? "rollback" : "unreadable" };
  }
}

/** Writes new settings (v one above everything seen: the server's document and this phone's marker). Written over
 *  another device's change only after reading it again (409 once: read, then the new version). */
export async function savePartnerSettings(next: Omit<PartnerSettings, "v">, u: Unlock = currentUnlock()): Promise<PartnerSettings> {
  const s = await getSodium();
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await loadPartnerSettings(u);
    const v = Math.max(cur.doc?.v ?? 0, seenPartnerV(s, u)) + 1;
    const doc = checkPartnerSettings({ v, s: next.s, since: next.since, people: [...next.people], places: next.places });
    u.check();
    const data_enc = b64(s, encryptPartnerSettings(s, doc, u.masterKey, u.me.user.id));
    try {
      await api("PUT", PATH, { data_enc, version: cur.version });
      notePartnerV(s, u, v);
      return doc;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && attempt === 0) continue;
      throw e;
    }
  }
  throw new Error(t("Couldn't save. Try again."));
}

/** Whether settings may be used for this share: they opened and name it. */
export const settingsFor = (l: LoadedSettings | null, shareId: string): PartnerSettings | null =>
  l?.doc && !l.problem && l.doc.s === shareId ? l.doc : null;

/** A day typed as YYYY-MM-DD, as the start of that day on this phone (ms); "" is 0 (the whole library); null: not a
 *  day. */
export function parseDay(text: string): number | null {
  const x = text.trim();
  if (!x) return 0;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(x);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(y, mo - 1, d);
  if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d || y < 1900) return null;
  return at.getTime();
}

/** The day of a start time as YYYY-MM-DD ("" for 0). */
export function dayText(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
