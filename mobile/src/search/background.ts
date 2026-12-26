// Search in the background (the same WorkManager task as the backup, about every 15 minutes when Android allows):
// photos on this phone that are in the library but have no index entry yet are indexed from the phone's own file, and
// the entry is sealed to the account's public key (version 3, X-Wing, once that key is pinned: docs/CRYPTO.md section 3). No master key is needed, and none of the index can be read here.
// Photos that exist only on the server are indexed while the app is open (engine.ts).
import { AppState } from "react-native";
import { getSodium, b64, unb64, type Sodium } from "@crypto/sodium";
import { backgroundSealTo, sealIndexEntryTo, type SealTo } from "../crypto/sealed3";
import N from "../../modules/cf-native/src/CfNativeModule";
import { api, ApiError, remote, type Remote } from "../api";
import { savedServer } from "../session";
import { fingerprint } from "../prints";
import { CLIP, haveModels, haveOcr, modelPath, type Clip } from "./models";
import { loadSettings, saveSettings, type SearchSettings } from "./settings";
import { analyzeBytes, LOCAL_V, localFile } from "./engine";

const BUDGET = 6 * 60_000;

const open = (st: SearchSettings, clip: Clip) => N.visionOpen(modelPath(), st.faces, clip, true);
/** Text in photos for the new entries too, when it is on and its files are here (checked); else they get it later in
 *  the app (engine.ts rereadText). Never in the way of the rest. */
async function openOcr(st: SearchSettings): Promise<boolean> {
  try {
    if (!st.ocr || st.indexes === false || !(await haveOcr())) return false;
    if (!N.ocrState()) await N.ocrOpen(modelPath());
    return true;
  } catch { return false; }
}

/** Whether background indexing may run now; the reason in plain words if not. */
export function backgroundBlocker(st: SearchSettings): string | undefined {
  const d = N.backupState();
  if (!st.enabled || !st.background) return "off";
  if (st.indexes === false) return "Another device indexes your photos.";
  if (d.media === "none") return "Cipherfilm can't see your photos.";
  if (!d.online) return "Waiting for an internet connection.";
  if (st.chargingOnly && !d.charging) return "Waiting for the phone to charge.";
  return undefined;
}

/** Indexes one file just uploaded by the backup (to its server), while it is still at hand. Errors are ignored: the app redoes it. */
export async function indexUploaded(s: Sodium, id: string, uri: string, video: boolean, sealTo: SealTo, to: Remote) {
  try {
    const st = await loadSettings();
    const clip = CLIP;
    const why = backgroundBlocker(st) ?? (!(await haveModels(st.faces, clip)) ? "models missing" : undefined);
    if (why) { if (why !== "off") console.log(`search index (upload): later, ${why}`); return; }
    await open(st, clip);
    await indexFile(s, id, uri, video, st.faces, sealTo, clip, to, await openOcr(st));
  } catch (e) {
    if (e instanceof ApiError && e.code === "not_indexer") await saveSettings({ indexes: false }).catch(() => {});
    // the app indexes it later; only the kind of error, never its text (it can carry the file's path or name)
    console.log(`search index (upload): skipped, ${e instanceof ApiError ? `server ${e.status}` : e instanceof Error ? e.name : typeof e}`);
  }
}

/**
 * A file the backup uploaded while it held the upload service (TransferService, a data transfer): it isn't indexed
 * there, but noted for the next background run, which indexes it without that service (runBackgroundIndex). Only
 * where background search is on (the app writes local.json then) and for the same account.
 */
export async function rememberUploaded(userId: string, print: string, id: string) {
  try {
    const f = localFile();
    if (!f.exists) return;
    const local = JSON.parse(await f.text()) as { userId?: string; prints?: Record<string, string> };
    if (local.userId !== userId || !local.prints) return;
    local.prints[print] = id;
    await f.write(JSON.stringify(local));
  } catch { /* the app indexes it from the server's preview */ }
}

async function indexFile(s: Sodium, id: string, uri: string, video: boolean, faces: boolean, sealTo: SealTo, clip: Clip, to: Remote, ocr = false) {
  const img = await N.jpeg(uri, video, 2048, 90);
  if (!img) return;
  // wipes the bytes; an unusable picture gets an empty entry
  for (const entry of await analyzeBytes(img.bytes, faces, [clip], undefined, ocr)) {
    // the tag in the clear too: the server takes only the current model's entries (docs/SEARCH.md)
    await api("PUT", `/api/items/${id}/index`, { data_enc: b64(s, sealIndexEntryTo(s, entry, sealTo, id)), model: entry.m }, to);
  }
}

export async function runBackgroundIndex(): Promise<number> {
  const st = await loadSettings();
  if (backgroundBlocker(st) || !st.server || !st.pubkey || !st.userId) return 0;
  const f = localFile();
  if (!f.exists) return 0;
  // attempt: the item a run was working on; still set at the next run means that run died on it (killed or hung)
  let local: { v?: number; userId: string; prints: Record<string, string>; done: string[]; attempt?: string };
  try { local = JSON.parse(await f.text()); } catch { return 0; }
  if (!local || typeof local.prints !== "object" || !local.prints || !Array.isArray(local.done)) return 0; // the app writes it again
  // a list from before it named only items the owner's devices made (engine.ts matchable): the app writes it again
  if (local.v !== LOCAL_V) return 0;
  const clip = CLIP;
  if (local.userId !== st.userId || !(await haveModels(st.faces, clip))) return 0;
  if (local.attempt) { // not tried here again: the app indexes it from the server's preview when it is opened
    local.done.push(local.attempt);
    local.attempt = undefined;
    await f.write(JSON.stringify(local)).catch(() => {});
  }
  const done = new Set(local.done);
  const deadline = Date.now() + BUDGET;
  let n = 0;
  try {
    if (st.server !== (await savedServer())) return 0; // settings of a server the app no longer uses
    // its own server and token: the app's are left alone
    const to = remote(st.server);
    const me = await api<{ user: { id: string }; csrf: string; kem_pubkey?: string }>("GET", "/api/me", undefined, to);
    if (me.user.id !== st.userId) return 0;
    to.csrf = me.csrf;
    const s = await getSodium();
    // only version 3, to the pinned X-Wing key; without one (the next unlock pins it) or with a server that can't take
    // version 3, nothing is indexed here, never version 2: the app's own indexer says why while it is open
    const sealTo = backgroundSealTo(s, st.kemPubkey, me);
    if (typeof sealTo === "string") { console.log(`search index (background): paused, no version 3 (${sealTo})`); return 0; }
    const media = await N.phoneMedia();
    const todo: { id: string; uri: string; video: boolean }[] = [];
    for (const m of media.reverse()) { // newest first
      const id = local.prints[await fingerprint(m.name, m.size)];
      if (id && !done.has(id)) { todo.push({ id, uri: m.uri, video: m.mime?.startsWith("video/") }); done.add(id); }
    }
    if (!todo.length) return 0;
    await open(st, clip);
    const ocr = await openOcr(st);
    for (const t of todo) {
      if (Date.now() > deadline || backgroundBlocker(st)) break;
      local.attempt = t.id;
      await f.write(JSON.stringify(local));
      try {
        await indexFile(s, t.id, t.uri, t.video, st.faces, sealTo, clip, to, ocr);
        local.done.push(t.id);
        n++;
      } catch (e) {
        if (e instanceof ApiError && e.code === "not_indexer") { await saveSettings({ indexes: false }); break; }
        if (e instanceof ApiError && (e.status === 0 || e.status === 401 || e.status >= 500)) break;
      } finally {
        local.attempt = undefined;
      }
    }
    await f.write(JSON.stringify(local));
  } catch { /* next time */ } finally {
    if (AppState.currentState !== "active") N.visionClose(); // the models take memory; the app opens them again
    console.log(`search index (background): ${n} indexed`);
  }
  return n;
}
