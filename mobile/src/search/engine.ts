// Search on the phone, while the library is unlocked: keeps the decrypted index in native memory (SearchIndex.kt),
// fetches entries other devices or the background made, and indexes what has none yet. Each entry is computed from the
// item's decrypted preview (or thumbnail), sealed to the account's public key and stored on the server, so it is
// computed once per photo, not once per device. A lock forgets all of it from memory.
//
// So that search works seconds after unlocking, not only after every entry was opened again, the phone also keeps a
// copy of the opened index, encrypted (XChaCha20-Poly1305) under a key derived from the master key: it opens only
// after an unlock, is bound to the account and model, and goes with the rest of the account's cache at sign-out or
// when another account signs in (library.ts). At unlock that copy is loaded first, with only the text model; then
// only entries that changed since are opened, and the image models load only when there is something to index.
import { emitter } from "../emitter";
import { Directory, File, Paths } from "expo-file-system";
import { cacheFile, fetchEntries, readCache, writeCache, type Cache } from "./indexCache";
import { getSodium, b64, unb64, type Sodium } from "@crypto/sodium";
import { accountKeyPair, type KeyPair } from "@crypto/item";
import { normEmail } from "@crypto/account";
import { decryptPeople, entryText, indexAuthKey, indexEntryVouched, OCR_TAG, openIndexEntry, textSlot, vouchIndexEntry, type IndexEntry } from "@crypto/search";
import { kemKeyPair, type KemPair } from "@crypto/sealed";
import { sealIndexEntryTo, SEALED_V2, serverHasKem, type SealTo } from "../crypto/sealed3";
import N, { type Analysis } from "../../modules/cf-native/src/CfNativeModule";
import { api, ApiError } from "../api";
import { onWipe, refreshMe, session, type Me } from "../session";
import { imageBytes, type Item } from "../library";
import { fingerprint } from "../prints";
import { matchable } from "../ownUploads";
import { CLIP, downloadModels, downloadOcr, downloadSize, dropOtherModels, family, haveModels, haveOcr, LEGACY_FAMILY, legacyFaces, modelPath, modelTag, NeedsConsent, ocrSize, ocrUnagreed, toCompute, unagreed, type Clip } from "./models";
import { textMatch } from "@websearch/parse";
import { conceptData, IMAGE_THRESHOLD, unfiltered } from "@websearch/explicit";
import { loadSettings, saveSettings, settingsDir, type SearchSettings } from "./settings";
import { keepRunning, letGo, onlyHolder } from "../keepAlive";
import { explicitSearchOffered } from "../store";
import { t } from "../i18n";
import { fmtMB } from "@shared/format";

/** consent: the models (or some of them) aren't here and the person hasn't agreed to download them yet (models.ts);
 *  total is the download's size. Nothing is fetched until they do. */
export type Phase = "off" | "consent" | "waitWifi" | "download" | "loading" | "indexing" | "ready" | "error";
export interface Progress { phase: Phase; done: number; total: number; message?: string }

let progress: Progress = { phase: "off", done: 0, total: 0 };
const subs = emitter();
/** Why nothing is indexed while search still works: the server can't take post-quantum (version 3) entries. */
export const INDEX_PAUSED = () => t("Indexing paused: the server doesn't support the newer encryption.");
const set = (p: Partial<Progress>) => { progress = { ...progress, ...p }; subs.emit(); };
export const useSearchProgress = () => subs.use(() => progress);
export const searchProgress = () => progress;

/** Which model made each item's entry: those from another model (or without faces, when faces are on) are redone. */
const tags = new Map<string, string>();
/** Which of the server's entries each item's index is from (a stamp of its ciphertext): a changed one is opened again. */
const seen = new Map<string, string>();
/** Text in photos (docs/SEARCH.md): which reader made each entry's text (its `o`; none in entries from before), and the
 *  text found (only where there is some). In memory while unlocked, and in the encrypted copy (saveCopy). */
const readBy = new Map<string, string>();
const texts = new Map<string, string>();
/** Vouched faces (docs/SEARCH.md): the items whose entry carries a good tag of this account's unlocked devices, and
 *  those whose entry has faces (as put into the index). Only vouched faces decide what a partner share limited to
 *  people adds (people.ts photosOfPeople). In memory while unlocked, and in the encrypted copy (saveCopy). */
const vouched = new Set<string>();
const faced = new Set<string>();
const stamp = (enc: string) => enc.slice(-24);
const forgetTags = () => { tags.clear(); seen.clear(); readBy.clear(); texts.clear(); vouched.clear(); faced.clear(); };
/** An item out of what is known here (its entry is gone, or the item is). */
const forgetItem = (id: string) => { tags.delete(id); seen.delete(id); readBy.delete(id); texts.delete(id); vouched.delete(id); faced.delete(id); N.indexRemove(id); };

/** The library items that have faces here, and whether all of those are vouched: null when one isn't (photosOfPeople
 *  can't tell then, and the phone that indexes computes its faces again, vouchFaces). */
export function vouchedFaced(ids: Iterable<string>): string[] | null {
  const out: string[] = [];
  for (const id of ids) {
    if (!faced.has(id)) continue;
    if (!vouched.has(id)) return null;
    out.push(id);
  }
  return out;
}

/** The text found in a photo ("" when none, or not read yet). */
export const photoText = (id: string) => texts.get(id) ?? "";
/** The photos among ids whose text has the query's words (textMatch: each word starts a word of the text), with a short
 *  piece of the text around them. */
export function textHits(ids: Iterable<string>, q: string): { id: string; snippet: string }[] {
  const out: { id: string; snippet: string }[] = [];
  if (!texts.size || !q.trim()) return out;
  for (const id of ids) {
    const snippet = textMatch(texts.get(id), q);
    if (snippet) out.push({ id, snippet });
  }
  return out;
}

// ---- text in photos: how far it is (search and people never wait for it) ----

/** consent: its files wait for the person's yes; reading: entries from before text in photos get their text */
export type TextPhase = "off" | "consent" | "waitWifi" | "download" | "reading" | "ready" | "error";
export interface TextProgress { phase: TextPhase; done: number; total: number; message?: string }
let textProgress: TextProgress = { phase: "off", done: 0, total: 0 };
const textSubs = emitter();
const setText = (p: Partial<TextProgress>) => { textProgress = { ...textProgress, ...p }; textSubs.emit(); };
export const useTextProgress = () => textSubs.use(() => textProgress);
let wipes = 0; // counts locks: a copy still loading when the library locks is dropped
let pair: KeyPair | null = null;
/** the account's X-Wing pair (docs/CRYPTO.md section 3), computed from the master key: entries made here are sealed
 *  with version 3, and version 3 entries are opened with it */
let kem: KemPair | null = null;
/** the key of the entries' tags (@crypto/search indexAuthKey), from the master key while unlocked */
let authKey: Uint8Array | null = null;
const pairNow = () => pair!;
const kemNow = () => kem!;
let run: { cancelled: boolean } | null = null;
/** The run still going (run stays set after it ended), and a newer library that came while it went (see libraryChanged). */
let active: { cancelled: boolean } | null = null;
let queued: Item[] | null = null;
let ready = false;
let changed = 0; // counts index changes, for screens that show people
export const indexVersion = () => changed;

export const searchReady = () => ready;

/** Whether this phone computes the index (docs/SEARCH.md "One device indexes"): when no device does yet, or this one. */
export const indexesHere = (me: Me | null) => !me?.indexer || !me.session_id || me.indexer === me.session_id;
let indexes = true;
export const thisPhoneIndexes = () => indexes;
// the model: one for everyone (docs/SEARCH.md "One model"); entries an older app made with MobileCLIP are made again
const clip: Clip = CLIP;
const good = (tag: string | undefined, faces: boolean) => tag === modelTag(clip, true) || (!faces && tag === modelTag(clip, false));
/** What this phone still computes for an item: nothing on a phone that only searches. */
const missing = (id: string, faces: boolean) => (indexes ? toCompute(tags.get(id), faces, clip) : []);

/** Whether search leaves out explicit photos and words (docs/SEARCH.md "Explicit content"): yes until the account is
 *  known, and always in the Play build. */
let filtered = true;
export const searchFiltered = () => filtered;

/** Whether this account's search is filtered: unless an admin allowed explicit search, the person chose it (in the
 *  people document, for all their devices) and this build offers it (never the Play build, src/store.ts). */
export async function accountFiltered(): Promise<boolean> {
  const { me, masterKey } = session();
  if (!me?.user.nsfw || !explicitSearchOffered() || !masterKey) return true;
  const s = await getSodium();
  try {
    const r = await api<{ data_enc: string }>("GET", "/api/me/blobs/people");
    const chosen = decryptPeople<{ explicit?: boolean }>(s, unb64(s, r.data_enc), masterKey, me.user.id).explicit === true;
    return !unfiltered({ allowed: true, chosen, offered: true });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return true;
    throw e;
  }
}

/** The filter's concepts go to the native index once per start (they belong to the app; a lock keeps them). */
let concepts: Promise<void> | null = null;
const giveConcepts = () => {
  concepts ??= (async () => { const c = conceptData(); await N.indexConcepts(c.vecs, c.explicit, c.image, IMAGE_THRESHOLD); })()
    .catch((e) => { concepts = null; throw e; });
  return concepts;
};

function put(s: Sodium, id: string, e: IndexEntry, faces: boolean, enc: string) {
  const fs = faces ? e.faces ?? [] : [];
  if (authKey && indexEntryVouched(s, e, authKey, id)) vouched.add(id); else vouched.delete(id);
  if (fs.length) faced.add(id); else faced.delete(id);
  const embs = new Uint8Array(fs.length * 256);
  fs.forEach((f, i) => embs.set(unb64(s, f.emb).subarray(0, 256), i * 256));
  tags.set(id, e.m);
  seen.set(id, stamp(enc));
  keepText(id, e.o, entryText(e));
  // a vector of another model (MobileCLIP's, from an older app) doesn't compare with this one's: kept out until made again
  const vec = e.clip && family(clip) === e.m.split(/[+/]/)[0] ? unb64(s, e.clip) : null;
  return N.indexPut(id, vec, fs.map((f) => f.box), fs.map((f) => f.score), embs);
}

function keepText(id: string, o: string | undefined, text: string) {
  if (o) readBy.set(id, o); else readBy.delete(id);
  if (text) texts.set(id, text); else texts.delete(id);
}

// ---- the opened index, kept encrypted on the phone between unlocks ----

/** A crypto_kdf context of its own (8 characters), different from every one in @crypto/kdf. */
const COPY_CTX = "IDXCOPY1";
const nativePath = (f: File) => f.uri.replace(/^file:\/\//, "");
/** Where the copy is, its key (derived from the master key; the caller passes it on and it is wiped) and what it is
 *  bound to: this account and this model family. */
async function copyPlace(master: Uint8Array) {
  const id = session().me?.user.id;
  if (!id || !/^[0-9A-Za-z_-]{1,64}$/.test(id)) return null;
  const s = await getSodium();
  return {
    path: nativePath(new File(new Directory(Paths.cache, "cf-ct"), id, `index-${family(clip)}.bin`)),
    key: s.crypto_kdf_derive_from_key(32, 1, COPY_CTX, master),
    ad: s.from_string(`cipherfilm search index copy v1|${id}|${family(clip)}`),
  };
}

let saving: Promise<void> = Promise.resolve();
/** Writes the copy (natively: the opened index never passes through here). Only while still unlocked with master. */
function saveCopy(master: Uint8Array): Promise<void> {
  saving = saving.catch(() => {}).then(async () => {
    if (session().masterKey !== master || !ready) return;
    const at = await copyPlace(master);
    if (!at) return;
    if (session().masterKey !== master || !ready) { at.key.fill(0); return; } // locked meanwhile: its key was zeroed
    // per item: the entry's tag and stamp, then (v 2) the text reader's tag and the text, where there are any, then (v 3)
    // "v" for a vouched entry and "f" for one with faces; an older app reads the first ones and ignores the rest
    const items: Record<string, string[]> = {};
    for (const [id, tag] of tags) {
      const o = readBy.get(id), text = texts.get(id), marks = (vouched.has(id) ? "v" : "") + (faced.has(id) ? "f" : "");
      items[id] = o || text || marks ? [tag, seen.get(id) ?? "", o ?? "", text ?? "", marks] : [tag, seen.get(id) ?? ""];
    }
    try { await N.indexSave(at.path, at.key, at.ad, JSON.stringify({ v: 3, items })); } catch { /* only a cache */ } finally { at.key.fill(0); }
  });
  return saving.catch(() => {});
}

/** Loads the copy into the index, with the list of what each item has; false when there is none that opens. */
async function loadCopy(master: Uint8Array, faces: boolean): Promise<boolean> {
  const at = await copyPlace(master);
  if (!at) return false;
  const gen = wipes;
  let extra: string | null = null;
  try { extra = await N.indexLoad(at.path, at.key, at.ad, faces); } catch { /* made again from the server's entries */ } finally { at.key.fill(0); }
  if (gen !== wipes || session().masterKey !== master) { if (extra !== null) N.indexClear(); return false; } // locked meanwhile
  if (extra === null) return false;
  try {
    const c = JSON.parse(extra) as { v: number; items: Record<string, string[]> };
    forgetTags();
    // a copy from before text in photos (v 1) has no text, one from before vouched faces (v 2) doesn't say which
    // entries are vouched or have faces: their entries are opened again (startSearch), once; search works from the
    // copy meanwhile
    const old = c.v !== 3;
    for (const [id, [tag, st, o, text, marks]] of Object.entries(c.items)) {
      tags.set(id, tag); seen.set(id, old ? "" : st);
      keepText(id, o || undefined, typeof text === "string" ? text : "");
      if (typeof marks === "string" && marks.includes("v")) vouched.add(id);
      if (typeof marks === "string" && marks.includes("f")) faced.add(id);
    }
    return true;
  } catch {
    N.indexClear(); forgetTags();
    return false;
  }
}

/** Opens the text model (searching) or everything (indexing too), unless it is open already. One after the other: what
 *  is open is read once the one before is done, so a search asking for the text model while the image models are
 *  still opening (they open next to fetching the entries, startSearch) doesn't close them again. */
let visionQueue: Promise<unknown> = Promise.resolve();
function openVision(st: SearchSettings, all: boolean): Promise<void> {
  const next = visionQueue.catch(() => {}).then(() => openNow(st, all));
  visionQueue = next;
  return next;
}
async function openNow(st: SearchSettings, all: boolean) {
  const v = N.visionState();
  const same = v.clip === clip && v.dir === modelPath().replace(/\/+$/, "");
  if (same && (all ? v.image && v.text && v.faces === st.faces : v.text)) return;
  // a phone that indexes opens everything at once; text only closes the image side, so only when it isn't open
  const image = all || (same && v.image);
  await N.visionOpen(modelPath(), st.faces, clip, image);
}

/** Before a query: the text model open (the background closes the models when it ran while the app was away) and the
 *  filter's concepts given. */
export async function openTextModel() {
  await openVision(await loadSettings(), false);
  await giveConcepts();
}

let syncing = false;
let warming: Promise<void> | null = null;
/**
 * Right after unlocking: search from the copy on the phone, before the library or anything from the server arrived.
 * startSearch then opens only the entries that changed since. Does nothing when search is off or already ready.
 */
export function warmSearch(): Promise<void> {
  warming ??= (async () => {
    const st = await loadSettings();
    const master = session().masterKey;
    if (!st.enabled || !master || ready || syncing) return;
    set({ phase: "loading", done: 0, total: 0, message: undefined });
    await giveConcepts().catch(() => {}); // before any vector comes in: each is scored as it does
    const text = (async () => { if (await haveModels(st.faces, clip, false)) await openVision(st, false); })().catch(() => {});
    const got = await loadCopy(master, st.faces);
    if (got && !ready && session().masterKey === master) {
      ready = true; changed++;
      set({ phase: "ready", done: tags.size, total: tags.size, message: undefined });
    }
    await text;
  })().catch(() => {}).finally(() => { warming = null; });
  return warming;
}

/** Whether the phone can index an item: a picture or video it can open, with a preview or thumbnail. */
const eligible = (i: Item) => !i.broken && !!i.itemKey && i.kind !== "other" && (i.has_preview || i.has_thumb);

/** Back to the event loop (a timer, not a microtask): touches, rendering and other screens' requests go first. The
 *  indexer does this between photos and every few dozen entries, so it never holds the JS thread for long. */
const pause = () => new Promise((r) => setTimeout(r, 0));
const BATCH = 50;

// While it downloads the models, the app keeps running when it leaves the screen: the foreground service (a data
// transfer, as for uploads, keepAlive.ts) and its notification. Indexing is not a transfer and never runs in that
// service: it goes on while the app is open (and when Android lets the process run), and the background task
// (background.ts, WorkManager without a foreground service) does what is on the phone. A lock doesn't end a download
// (it needs no key): the service is held until it is done, and the next unlock joins it (models.ts).
let held = false;
let downloading = false;
let shownAt = 0;
function hold(title: string, text: string) {
  if (held) return;
  held = true;
  keepRunning("search", title, text);
}
function show(title: string, text: string, done: number, total: number) {
  const now = Date.now();
  if (!held || !onlyHolder("search") || (now - shownAt < 1000 && done < total)) return; // the backup's progress wins
  shownAt = now;
  N.backupNotify(title, text, total ? done / total : -1, true);
}
function release() {
  if (!held) return;
  held = false;
  letGo("search");
}

/** Starts (or restarts) search for the unlocked library: models, the server's entries, then what is missing. */
export async function startSearch(library: Item[]) {
  const st = await loadSettings();
  run && (run.cancelled = true);
  queued = null; // this run has the newest list
  if (!st.enabled) { set({ phase: "off", done: 0, total: 0, message: undefined }); return; }
  const me = session().me, master = session().masterKey;
  if (!me || !master) return;
  const mine = { cancelled: false };
  run = mine;
  active = mine;
  const live = () => !mine.cancelled && session().masterKey === master;
  let failed = false;
  try {
    await warmSearch(); // the copy on the phone first: search works while the rest catches up
    if (!live()) return;
    syncing = true;
    const s = await getSodium();
    // the account as it is now: an admin may have allowed explicit search, another device may index since
    const now = await refreshMe().catch(() => me) ?? me;
    const f = await accountFiltered();
    if (!live()) return;
    if (f !== filtered) { filtered = f; changed++; }
    indexes = indexesHere(now);
    await giveConcepts();
    dropOtherModels(clip, indexes);
    dropOldCopies();
    // for the background, which can't ask the server
    if (st.indexes !== indexes) await saveSettings({ indexes });
    if (!(await haveModels(st.faces, clip, indexes))) {
      // asked first (a model update, explicit search, faces or indexing here need new files): nothing goes out before
      if (unagreed(st.faces, clip, indexes).length) { set({ phase: "consent", done: 0, total: downloadSize(st.faces, clip, indexes), message: undefined }); return; }
      if (st.wifiOnly && !N.backupState().unmetered) { set({ phase: "waitWifi", done: 0, total: downloadSize(st.faces, clip, indexes), message: undefined }); return; }
      set({ phase: "download", done: 0, total: 1, message: undefined });
      hold(t("Downloading the search model"), "");
      downloading = true;
      try {
        await downloadModels(st.faces, clip, (done, total) => {
          show(t("Downloading the search model"), t("{done} of {total}", { done: fmtMB(done), total: fmtMB(total) }), done, total);
          if (live()) set({ phase: "download", done, total });
        }, indexes);
      } finally {
        downloading = false;
        release(); // the download is done: indexing doesn't keep the service (above)
      }
      if (!live()) return;
    }
    if (!ready) set({ phase: "loading", done: 0, total: 0, message: t("Opening the search models") });
    // The image models only when there is something to index: the phone that indexes opens them now, next to fetching
    // the server's entries (they open on their own thread, Lanes.kt), when the library has photos without an entry
    // here, as every one has on a new account right after the download. Otherwise only the text model, and the image
    // models below if the server's entries leave something to do.
    const opening = openVision(st, indexes && library.some((i) => eligible(i) && missing(i.id, st.faces).length > 0));
    opening.catch(() => {}); // (awaited below)
    if (!live()) return; // the X-Wing pair below is computed from the master key: never from one a lock zeroed
    pair ??= accountKeyPair(s, unb64(s, me.wrapped_privkey), master, normEmail(me.user.email));
    kem ??= kemKeyPair(s, master);
    authKey ??= indexAuthKey(s, master);
    if (!live()) return;
    if (!ready) set({ phase: "loading", done: 0, total: 0, message: t("Getting the index from the server") });

    // what the server has: everything new since the last visit, added to the encrypted copy here
    const cache = await readCache();
    const anew = await fetchEntries(cache, family(clip));
    await writeCache(cache);
    const ids = new Set(library.map((i) => i.id));
    let n = 0, touched = false;
    // entries deleted on the server meanwhile: out of the index, and made again by the phone that indexes
    if (anew) for (const id of [...tags.keys()]) if (!cache.entries[id]) { forgetItem(id); touched = true; }
    // only what isn't in the index yet, or changed since (the copy from the last unlock has the rest)
    const open = Object.entries(cache.entries).filter(([id, enc]) => ids.has(id) && !(seen.get(id) === stamp(enc) && good(tags.get(id), st.faces)));
    for (const [id, enc] of open) {
      if (!live()) return;
      try { await put(s, id, openIndexEntry(s, unb64(s, enc), pairNow, id, kemNow), st.faces, enc); touched = true; } catch { delete cache.entries[id]; /* damaged or not for this item: made again */ }
      if (++n % BATCH === 0) { await pause(); if (!ready) set({ phase: "loading", done: n, total: open.length, message: undefined }); }
    }
    for (const id of [...tags.keys()]) if (!ids.has(id)) { forgetItem(id); touched = true; }
    ready = true; changed++;
    if (!live()) return;
    if (touched) await saveCopy(master);
    await opening;
    if (!live()) return;
    // for the background; not waited for: indexing starts at once (one write at a time, the newest list last)
    let lib = library;
    let remembering = Promise.resolve();
    const remember = () => (remembering = remembering.then(() => rememberForBackground(lib, st, live)).catch(() => {}));
    remember();

    // what has no entry yet: newest first; only on the phone that indexes (the others take what it stores)
    if (!indexes) { stopOcr(); await remembering; set({ phase: "ready", done: tags.size, total: ids.size, message: undefined }); return; }
    // text in photos: its files are asked for, downloaded and opened next to indexing, never before it. Photos indexed
    // before it is ready get their text later (rereadText), like those indexed before text in photos existed
    let ocrOk = false;
    const ocrReady = prepareOcr(st, live).then((v) => (ocrOk = v), () => false);
    const todo = library.filter((i) => eligible(i) && missing(i.id, st.faces).length);
    // MobileCLIP's entries left from before (docs/SEARCH.md "One model"): their faces go into the new entries, so no
    // face is looked for twice and the people document's names stay with them; only while something is missing
    const legacy = todo.length ? await fetchLegacy() : null;
    if (!live()) return;
    let total = ids.size;
    let done = total - todo.length;
    set({ phase: todo.length ? "indexing" : "ready", done, total, message: undefined });
    if (todo.length) await openVision(st, true);
    let since = 0, notIndexer = false, again = false;
    /** A newer library that came while indexing (libraryChanged): its new photos go first, the rest at the next run. */
    const absorb = () => {
      const next = queued;
      if (!next) return;
      queued = null; again = true; lib = next;
      const fresh = next.filter((i) => !ids.has(i.id));
      for (const i of fresh) ids.add(i.id);
      const add = fresh.filter((i) => eligible(i) && missing(i.id, st.faces).length);
      todo.unshift(...add);
      total += fresh.length; done += fresh.length - add.length;
      set({ total, done });
    };
    const pk = unb64(s, me.pubkey);
    if (!s.memcmp(pk, pair!.pk)) throw new Error(t("Your account's keys don't match."));
    // the unlocked app seals only with version 3, to its X-Wing key computed from the master key (never the server's
    // copy, nor a pin that depends on the user id the server reports). A server whose bundle has no kem_pubkey field
    // can't take version 3: nothing is written then (only searched), never version 2 (docs/CRYPTO.md section 3)
    const refuse = !serverHasKem(me);
    const sealTo: SealTo = { kemPk: kem!.pk };
    if (refuse) { console.log("search index: the server doesn't offer version 3 entries; not indexing"); todo.length = 0; set({ message: INDEX_PAUSED() }); }
    const work = async () => {
      while (!refuse && todo.length && live()) {
        await pause(); // between photos: the app stays responsive (see pause)
        absorb();
        if (!todo.length || !live()) return;
        const it = todo.shift()!;
        try {
          const want = missing(it.id, st.faces);
          const entries = await analyzeItem(s, it, st.faces, want, legacy, ocrOk);
          for (const entry of entries) {
            if (!live()) return;
            const enc = b64(s, sealIndexEntryTo(s, entry, sealTo, it.id));
            await api("PUT", `/api/items/${it.id}/index`, { data_enc: enc, model: entry.m }); // the tag, see docs/SEARCH.md
            if (!live()) return; // locked or signed out while it was sent: the index was emptied and stays so
            cache.entries[it.id] = enc;
            if (legacy) delete legacy.entries[it.id]; // the server replaced it
            await put(s, it.id, entry, st.faces, enc);
            changed++;
          }
        } catch (e) {
          if ((e as { status?: number }).status === 0) throw e; // offline: stop, try again later
          if (e instanceof ApiError && e.code === "not_indexer") { notIndexer = true; todo.length = 0; return; }
        }
        done++;
        if (++since % 10 === 0) set({ done });
        if (since % 50 === 0) { await writeCache(cache); if (legacy) await writeCache(legacy, LEGACY_FAMILY); remember(); }
        if (since % 200 === 0) await saveCopy(master);
      }
    };
    await Promise.all([work(), work()]);
    await writeCache(cache);
    if (since) await saveCopy(master);
    // everything has the new model's entry: what is left of MobileCLIP's goes (photos it can't index, or no longer
    // there), on the server and here
    if (legacy && live() && !notIndexer && !library.some((i) => eligible(i) && missing(i.id, st.faces).length)) await dropLegacy();
    else if (legacy) await writeCache(legacy, LEGACY_FAMILY);
    remember();
    await remembering;
    if (again && !queued) queued = lib; // the photos that went away meanwhile, and entries made elsewhere: once more
    if (notIndexer) { // another device became the indexer meanwhile: this phone only searches from now on
      indexes = false; stopOcr(); await saveSettings({ indexes: false }); dropOtherModels(clip, false); N.visionOpen(modelPath(), st.faces, clip, false).catch(() => {});
      if (live()) set({ phase: "ready", done: tags.size, total });
      return;
    }
    if (live()) set({ phase: "ready", done, total });
    // last and least: the text of photos indexed before text in photos (or before its files were here)
    if (live() && !refuse && (await ocrReady) && !queued) {
      const r = await rereadText(s, needsText(lib, st.faces, cache.entries), cache, sealTo, st.faces, live, master);
      if (r === "notIndexer") {
        indexes = false; stopOcr(); await saveSettings({ indexes: false }); dropOtherModels(clip, false); N.visionOpen(modelPath(), st.faces, clip, false).catch(() => {});
      }
    }
    // after everything else: this phone's version 2 entries sealed again with version 3 (docs/CRYPTO.md section 3)
    if (live() && indexes && !refuse && !queued) {
      const r = await resealV2(s, lib, cache, sealTo, st.faces, live, master);
      if (r === "notIndexer") {
        indexes = false; stopOcr(); await saveSettings({ indexes: false }); dropOtherModels(clip, false); N.visionOpen(modelPath(), st.faces, clip, false).catch(() => {});
      }
    }
    // and the faces of entries that aren't vouched (the background's, an older app's) computed again here, so the
    // partner share's people can be told (docs/SEARCH.md "Vouched faces")
    if (live() && indexes && !refuse && !queued && st.faces) {
      const list = needsVouching(lib, st.faces, cache.entries);
      if (list.length) {
        await openVision(st, true);
        const r = await vouchFaces(s, list, cache, sealTo, live, master);
        if (r === "notIndexer") {
          indexes = false; stopOcr(); await saveSettings({ indexes: false }); dropOtherModels(clip, false); N.visionOpen(modelPath(), st.faces, clip, false).catch(() => {});
        }
      }
    }
  } catch (e) {
    failed = true;
    if (e instanceof NeedsConsent) { if (live()) set({ phase: "consent", done: 0, total: e.bytes, message: undefined }); }
    else if (live()) set({ phase: "error", message: e instanceof Error ? e.message : String(e) });
  } finally {
    if (run === mine) { release(); syncing = false; } // a newer run took over: it holds (or lets go) itself
    if (active === mine) {
      active = null;
      // a library that came while this ran: once more with it (not after a failure, which waits for the next change)
      const next = queued;
      queued = null;
      if (next && live() && !failed) setTimeout(() => { if (!active) startSearch(next).catch(() => {}); }, 0);
    }
  }
}

/**
 * The library changed (a refresh, live updates): search follows. A run still going isn't thrown away, as startSearch
 * would (it starts again from asking the server, which on a new account with a backup running meant starting over
 * every few seconds, never getting far into indexing): it takes the new photos into what it indexes, and runs once
 * more when it is done. With nothing running, it is startSearch.
 */
export function libraryChanged(library: Item[]): Promise<void> {
  if (active && !active.cancelled) { queued = library; return Promise.resolve(); }
  return startSearch(library);
}

export const stopSearch = () => { if (run) run.cancelled = true; queued = null; release(); };

/** "Index on this phone instead": this phone becomes the account's indexing device and loads the image models. */
export async function indexHere(library: Item[]) {
  await api("PUT", "/api/me/indexer");
  await refreshMe().catch(() => null);
  await startSearch(library);
}

/** MobileCLIP's entries on the server (left from before the one model), fetched only by the phone that indexes, while
 *  photos are missing the new entry; null when there are none. */
async function fetchLegacy(): Promise<Cache | null> {
  try {
    const c = await readCache(LEGACY_FAMILY);
    await fetchEntries(c, LEGACY_FAMILY);
    await writeCache(c, LEGACY_FAMILY);
    return Object.keys(c.entries).length ? c : null;
  } catch { return null; /* the faces are found again */ }
}

async function dropLegacy() {
  try { await api("DELETE", `/api/index?model=${LEGACY_FAMILY}`); } catch { return; /* next time */ }
  try { const f = cacheFile(LEGACY_FAMILY); if (f?.exists) f.delete(); } catch { /* only a cache */ }
}

/** The opened index of MobileCLIP's entries an earlier version kept: it doesn't open with this model. */
function dropOldCopies() {
  const id = session().me?.user.id;
  if (!id || !/^[0-9A-Za-z_-]{1,64}$/.test(id)) return;
  try { const f = new File(new Directory(Paths.cache, "cf-ct"), id, `index-${LEGACY_FAMILY}.bin`); if (f.exists) f.delete(); } catch { /* next time */ }
}

/** The entries an item is missing (want: their models). Faces in its MobileCLIP entry (from before) are taken over,
 *  not looked for again: the people document names faces by their place in an entry. */
async function analyzeItem(s: Sodium, it: Item, faces: boolean, want: Clip[], legacy: Cache | null, ocr = false) {
  const old = faces ? legacy?.entries[it.id] : undefined;
  let known: IndexEntry["faces"];
  try {
    if (old) { const e = openIndexEntry(s, unb64(s, old), pairNow, it.id, kemNow); if (legacyFaces(e.m)) known = e.faces ?? []; }
  } catch { /* found again */ }
  if (ocr && !N.ocrState()) await N.ocrOpen(modelPath()).catch(() => {}); // the background closes the models when done
  const entries = await analyzeBytes(await imageBytes(it), faces, want, known, ocr);
  // vouched only for what this phone computed itself: faces taken over from an old entry it received are not (they
  // are computed again later, vouchFaces)
  return known || !authKey ? entries : entries.map((e) => vouchIndexEntry(s, e, authKey!, it.id));
}

/** The entries for one picture, one per model in models (the bytes are wiped); faces are found once and go into each,
 *  or are those given (known). One with nothing to see in it (not an image, or a sliver) gets empty entries, stored
 *  like any other: they never match a search, and aren't tried again at every start. ocr: also the text in it, when
 *  the text models are open (the entry then says so with `o`, even when there is none). */
export async function analyzeBytes(bytes: Uint8Array, faces: boolean, models: Clip[], known?: IndexEntry["faces"], ocr = false): Promise<IndexEntry[]> {
  let a: Analysis;
  try {
    a = await N.visionAnalyze(bytes, faces && !known, models, ocr);
  } catch (e) {
    if ((e as { code?: string } | null)?.code === "ERR_UNUSABLE_IMAGE") return models.map((m) => ({ v: 1, m: modelTag(m, faces), ...(faces ? { faces: known ?? [] } : {}), ...(ocr ? textFields("") : {}) }));
    throw e;
  } finally {
    bytes.fill(0);
  }
  const s = await getSodium();
  const found = faces ? known ?? (a.faces ?? []).map((f) => ({ box: f.box, score: f.score, emb: b64(s, f.emb) })) : undefined;
  return models.map((m, i) => toEntry(s, a.clips[i], found, m, ocr && typeof a.text === "string" ? a.text : undefined));
}

/** The entry's text fields: the reader's tag and the text in its fixed-size slot (@crypto/search textSlot). */
const textFields = (text: string): Pick<IndexEntry, "o" | "t"> => ({ o: OCR_TAG, t: textSlot(text) });

/** faces: undefined where faces are off; text: undefined where it wasn't read (the entry then has no `o`) */
export function toEntry(s: Sodium, clipVec: Uint8Array, faces: IndexEntry["faces"], model: Clip, text?: string): IndexEntry {
  return { v: 1, m: modelTag(model, !!faces), clip: b64(s, clipVec), ...(faces ? { faces } : {}), ...(text !== undefined ? textFields(text) : {}) };
}

// ---- text in photos (docs/SEARCH.md): its files, and the text of entries made before it ----

/** Gets the text models ready on the phone that indexes, when "Text in photos" is on: asks (consent), waits for Wi-Fi
 *  or downloads as for the other models, then opens them. True when they are open. Never throws, never blocks search. */
async function prepareOcr(st: SearchSettings, live: () => boolean): Promise<boolean> {
  try {
    if (!indexes || !st.ocr) { stopOcr(); return false; }
    if (!(await haveOcr())) {
      if (ocrUnagreed().length) { setText({ phase: "consent", done: 0, total: ocrSize(), message: undefined }); return false; }
      if (st.wifiOnly && !N.backupState().unmetered) { setText({ phase: "waitWifi", done: 0, total: ocrSize(), message: undefined }); return false; }
      setText({ phase: "download", done: 0, total: ocrSize(), message: undefined });
      await downloadOcr((done, total) => setText({ phase: "download", done, total }));
    }
    if (!live()) return false;
    if (!N.ocrState()) await N.ocrOpen(modelPath());
    setText({ phase: "ready", done: 0, total: 0, message: undefined });
    return true;
  } catch (e) {
    if (e instanceof NeedsConsent) setText({ phase: "consent", done: 0, total: e.bytes, message: undefined });
    else setText({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

function stopOcr() {
  try { N.ocrClose(); } catch { /* not open */ }
  setText({ phase: "off", done: 0, total: 0, message: undefined });
}

/** The photos whose text the phone that indexes reads again, newest first as given: their entry is current (its image
 *  vector and faces are kept as they are) and stored, but made before text in photos (no `o`, or another reader's). */
export function needsText(items: Item[], faces: boolean, entries: Record<string, string>, by: Map<string, string> = readBy, tagOf: Map<string, string> = tags): Item[] {
  return items.filter((i) => eligible(i) && !!entries[i.id] && good(tagOf.get(i.id), faces) && by.get(i.id) !== OCR_TAG);
}

/** Photos whose text couldn't be read in this unlock (their preview didn't come, say): tried again next time. */
const textFailed = new Set<string>();
/** The account's storage was full for an entry with text: the reading waits for the next unlock. */
let textFull = false;

/** Reads the text of photos indexed before text in photos, one at a time well behind everything else: the entry keeps
 *  its image vector and faces (the people document names faces by their place in it) and model tag, gets `o` and `t`,
 *  and is sealed and stored again. Stops at once when the library changed (new photos are indexed first), on a lock,
 *  offline, or when another device became the indexer. Only while the app is open: the background can't open the old
 *  entries (it has the public key only). */
async function rereadText(s: Sodium, list: Item[], cache: Cache, sealTo: SealTo, faces: boolean, live: () => boolean, master: Uint8Array): Promise<"done" | "stopped" | "notIndexer"> {
  const todo = textFull ? [] : list.filter((i) => !textFailed.has(i.id));
  if (!todo.length) return "done";
  let n = 0, result: "done" | "stopped" | "notIndexer" = "done";
  setText({ phase: "reading", done: 0, total: todo.length, message: undefined });
  for (const it of todo) {
    await new Promise((r) => setTimeout(r, 25)); // lowest priority: touches, screens, searches and new photos first
    if (!live() || queued) { result = "stopped"; break; }
    const enc = cache.entries[it.id];
    if (!enc) continue;
    try {
      const old = openIndexEntry(s, unb64(s, enc), pairNow, it.id, kemNow);
      if (old.o !== OCR_TAG) {
        if (!N.ocrState()) await N.ocrOpen(modelPath());
        const bytes = await imageBytes(it);
        let text = "";
        try { text = (await N.ocrRead(bytes)).text; } catch (e) { if ((e as { code?: string } | null)?.code !== "ERR_UNUSABLE_IMAGE") throw e; } finally { bytes.fill(0); }
        const entry: IndexEntry = { ...old, ...textFields(text) };
        const sealed = b64(s, sealIndexEntryTo(s, entry, sealTo, it.id));
        if (!live()) { result = "stopped"; break; }
        await api("PUT", `/api/items/${it.id}/index`, { data_enc: sealed, model: entry.m }); // the same tag: nothing new for the server
        if (!live()) { result = "stopped"; break; }
        cache.entries[it.id] = sealed;
        await put(s, it.id, entry, faces, sealed);
        changed++;
      } else {
        await put(s, it.id, old, faces, enc); // read elsewhere already: only its text was missing here
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_indexer") { result = "notIndexer"; break; }
      if ((e as { status?: number }).status === 0) { result = "stopped"; break; } // offline: next time
      // the account is full: the entries with text are a little larger, so none fits now; not tried again until the
      // next unlock (instead of reading every photo only to throw the text away)
      if ((e as { status?: number }).status === 413) { textFull = true; result = "stopped"; break; }
      textFailed.add(it.id);
    }
    n++;
    if (n % 10 === 0) setText({ done: n });
    if (n % 50 === 0) await writeCache(cache);
    if (n % 200 === 0) await saveCopy(master);
  }
  if (n) { await writeCache(cache); await saveCopy(master); }
  setText(result === "done" ? { phase: "ready", done: n, total: todo.length } : { done: n });
  return result;
}

// ---- vouched faces (docs/SEARCH.md "Vouched faces") ----

/** The photos whose current entry has faces but isn't vouched (made by the background indexer, an app before vouched
 *  faces, or anyone else holding the public key): their faces are computed again here, newest first as given. */
export function needsVouching(items: Item[], faces: boolean, entries: Record<string, string>, tagOf: Map<string, string> = tags): Item[] {
  return items.filter((i) => eligible(i) && !!entries[i.id] && good(tagOf.get(i.id), faces) && faced.has(i.id) && !vouched.has(i.id) && !vouchFailed.has(i.id));
}

/** Photos whose faces couldn't be computed again in this unlock: tried again next time. */
const vouchFailed = new Set<string>();

/** The faces found now, in the order of the entry's faces (the people document names faces by their place in an
 *  entry): each old face takes the new one whose box overlaps it most (at least half); new faces left over go after
 *  them. Null when not every old face is found again (or the picture gave none): the places can't be kept then, and
 *  renumbered faces would give the people document's names and "not this person" to other faces. */
export function sameOrder(old: NonNullable<IndexEntry["faces"]>, fresh: NonNullable<IndexEntry["faces"]>): NonNullable<IndexEntry["faces"]> | null {
  const iou = (a: number[], b: number[]) => {
    const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]), h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
    const i = w > 0 && h > 0 ? w * h : 0;
    const u = a[2] * a[3] + b[2] * b[3] - i;
    return u > 0 ? i / u : 0;
  };
  const used = new Set<number>();
  const out: NonNullable<IndexEntry["faces"]> = [];
  for (const f of old) {
    let best = -1, bestV = 0.5;
    fresh.forEach((g, k) => {
      if (used.has(k) || !Array.isArray(f?.box) || f.box.length !== 4) return;
      const v = iou(f.box, g.box);
      if (v >= bestV) { bestV = v; best = k; }
    });
    if (best < 0) return null;
    used.add(best);
    out.push(fresh[best]);
  }
  fresh.forEach((g, k) => { if (!used.has(k)) out.push(g); });
  return out;
}

/**
 * Computes again, from the photo, the image vector and faces of entries that aren't vouched, and stores them vouched
 * (the text read in the photo stays as it was: it isn't covered, and only search uses it). Never vouches for what it
 * didn't compute: the entry's old faces only give their order, and where that order can't be kept (sameOrder) the
 * entry stays unvouched. On the phone that indexes, well behind everything else;
 * stops at once when the library changed, on a lock, offline, or when another device became the indexer.
 */
async function vouchFaces(s: Sodium, list: Item[], cache: Cache, sealTo: SealTo, live: () => boolean, master: Uint8Array): Promise<"done" | "stopped" | "notIndexer"> {
  let n = 0, result: "done" | "stopped" | "notIndexer" = "done";
  for (const it of list) {
    await new Promise((r) => setTimeout(r, 25)); // lowest priority
    if (!live() || queued || !authKey) { result = "stopped"; break; }
    const enc = cache.entries[it.id];
    if (!enc) continue;
    try {
      const old = openIndexEntry(s, unb64(s, enc), pairNow, it.id, kemNow);
      const [fresh] = await analyzeBytes(await imageBytes(it), true, [clip]);
      if (!live() || !authKey) { result = "stopped"; break; }
      // the old faces' places can't be kept (one not found again, or an unusable picture that gave none): the entry
      // stays as it is, not vouched, and is tried again at the next unlock
      const faces = sameOrder(old.faces ?? [], fresh.faces ?? []);
      if (!faces) { vouchFailed.add(it.id); continue; }
      const entry = vouchIndexEntry(s, { ...fresh, faces, ...(old.o !== undefined ? { o: old.o, t: old.t } : {}) }, authKey, it.id);
      const sealed = b64(s, sealIndexEntryTo(s, entry, sealTo, it.id));
      await api("PUT", `/api/items/${it.id}/index`, { data_enc: sealed, model: entry.m }); // the same tag
      if (!live()) { result = "stopped"; break; }
      cache.entries[it.id] = sealed;
      await put(s, it.id, entry, true, sealed);
      changed++;
      n++;
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_indexer") { result = "notIndexer"; break; }
      if ((e as { status?: number }).status === 0) { result = "stopped"; break; } // offline: next time
      if ((e as { status?: number }).status === 413) { result = "stopped"; break; } // the account is full: next unlock
      vouchFailed.add(it.id);
    }
    if (n && n % 50 === 0) await writeCache(cache);
    if (n && n % 200 === 0) await saveCopy(master);
  }
  if (n) { await writeCache(cache); await saveCopy(master); }
  return result;
}

/** The items whose index entry is still sealed with version 2 (X25519 only), to be sealed again with version 3. */
export function v2Entries(items: Item[], entries: Record<string, string>, failed: Set<string> = resealFailed): Item[] {
  return items.filter((i) => {
    const enc = entries[i.id];
    if (!enc || failed.has(i.id)) return false;
    try { return unb64Plain(enc)[0] === SEALED_V2; } catch { return false; }
  });
}
/** The first byte of a base64url string without padding, without a sodium instance. */
function unb64Plain(t: string): Uint8Array {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const a = abc.indexOf(t[0] ?? ""), b = abc.indexOf(t[1] ?? "");
  if (a < 0 || b < 0) throw new Error("not base64");
  return new Uint8Array([(a << 2) | (b >> 4)]);
}

/** Entries that couldn't be sealed again in this unlock: tried again next time. */
const resealFailed = new Set<string>();
/** How many entries one search run seals again at most, and how many between the waits. */
const RESEAL_RUN = 300;
const RESEAL_BATCH = 20;

/** Seals this phone's version 2 index entries again with version 3 (docs/CRYPTO.md section 3), on the phone that
 *  indexes, a few at a time well behind everything else: the entry stays as it is, under the same model tag, only its
 *  seal changes (the server learns nothing new). Stops at once when the library changed, on a lock, offline, or when
 *  another device became the indexer; what is left is done at the next run. */
export async function resealV2(s: Sodium, items: Item[], cache: Cache, sealTo: SealTo, faces: boolean, live: () => boolean, master: Uint8Array): Promise<"done" | "stopped" | "notIndexer"> {
  const todo = v2Entries(items, cache.entries).slice(0, RESEAL_RUN);
  let n = 0, result: "done" | "stopped" | "notIndexer" = "done";
  for (const it of todo) {
    await new Promise((r) => setTimeout(r, n % RESEAL_BATCH === 0 ? 1000 : 25)); // lowest priority, in small batches
    if (!live() || queued) { result = "stopped"; break; }
    const enc = cache.entries[it.id];
    if (!enc) continue;
    try {
      const entry = openIndexEntry(s, unb64(s, enc), pairNow, it.id, kemNow);
      const sealed = b64(s, sealIndexEntryTo(s, entry, sealTo, it.id));
      if (!live()) { result = "stopped"; break; }
      await api("PUT", `/api/items/${it.id}/index`, { data_enc: sealed, model: entry.m }); // the same tag
      if (!live()) { result = "stopped"; break; }
      cache.entries[it.id] = sealed;
      await put(s, it.id, entry, faces, sealed);
      n++;
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_indexer") { result = "notIndexer"; break; }
      if ((e as { status?: number }).status === 0) { result = "stopped"; break; } // offline: next time
      resealFailed.add(it.id); // not again in this unlock
    }
    if (n && n % 50 === 0) await writeCache(cache);
  }
  if (n) { await writeCache(cache); await saveCopy(master); changed++; }
  return result;
}

// ---- for the background (search/background.ts): which phone photos are in the library, and which are done ----

export const localFile = () => new File(settingsDir(), "local.json");
/** local.json's version: 2 lists only items the owner's own devices made (matchable); an earlier one is not used. */
export const LOCAL_V = 2;
/** Each item's fingerprint, worked out once: this runs every 50 photos indexed, over the whole library. */
const printOf = new Map<string, string>();
export async function rememberForBackground(library: Item[], st: SearchSettings, live: () => boolean = () => true) {
  if (!st.background) return;
  const userId = session().me?.user.id;
  // only what the owner's own devices made is matched to a phone file by name and size (ownUploads.ts matchable);
  // everything else is indexed from its preview while the app is open
  const own = await matchable(userId, library.filter((it) => it.meta && !it.broken));
  if (!live()) return;
  const prints: Record<string, string> = {};
  let n = 0;
  for (const it of own) {
    const m = it.meta!;
    const k = `${it.id}\0${m.name}\0${m.size}`;
    let p = printOf.get(k);
    if (p === undefined) { p = await fingerprint(m.name, m.size); printOf.set(k, p); if (++n % 500 === 0) { await pause(); if (!live()) return; } }
    prints[p] = it.id;
  }
  const done = library.filter((i) => good(tags.get(i.id), st.faces) && !missing(i.id, st.faces).length).map((i) => i.id);
  if (!live()) return; // (it isn't waited for: the library may have locked meanwhile)
  try { settingsDir().create({ intermediates: true, idempotent: true }); await localFile().write(JSON.stringify({ v: LOCAL_V, userId, prints, done })); } catch { /* next time */ }
}

/** Turns search off on this phone; with clear also the index on the server (entries of every device). */
export async function forgetSearch(clear: boolean) {
  stopSearch();
  try { await api("DELETE", "/api/me/indexer"); } catch { /* the next device that indexes takes over anyway once this one signs out */ }
  N.indexClear(); forgetTags(); vouchFailed.clear(); ready = false; changed++;
  setText({ phase: "off", done: 0, total: 0, message: undefined });
  try { const d = new Directory(Paths.cache, "cf-ct"); if (d.exists) d.delete(); } catch { /* best effort */ }
  try { if (localFile().exists) localFile().delete(); } catch { /* best effort */ }
  if (clear) await api("DELETE", "/api/index");
  set({ phase: "off", done: 0, total: 0, message: undefined });
}

onWipe((how) => {
  if (run) run.cancelled = true;
  queued = null; printOf.clear(); textFailed.clear(); textFull = false;
  filtered = true; // until the (next) account's choice is known again (accountFiltered)
  if (how !== "locked" || !downloading) release(); // a download goes on while locked (above)
  wipes++;
  N.indexClear();
  forgetTags();
  if (pair) { pair.sk.fill(0); pair = null; }
  if (kem) { kem.sk.fill(0); kem = null; }
  if (authKey) { authKey.fill(0); authKey = null; }
  resealFailed.clear(); vouchFailed.clear();
  ready = false; changed++;
  set({ phase: "off", done: 0, total: 0, message: undefined });
});
