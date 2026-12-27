import { getSodium, b64 } from "./crypto/sodium";
import { playMime } from "./sw-range";
import type { Item } from "./items";
import { srcOf } from "./source";

/** Fallback when no Service Worker is available: decrypt the whole file in memory, up to this size. */
export const BLOB_LIMIT = 512 * 1024 * 1024;

/** base: where the worker fetches the segments (source.ts: the library's or a shared album's files) */
interface Params { key: string; size: number; count: number; mime: string; base: string }
const params = new Map<string, Params>();

// The Service Worker asks the page for an item's key when it needs one (e.g. after the worker was restarted).
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.origin !== location.origin) return; // only this app's own worker
    if (e.data?.type === "need-key" && typeof e.data.id === "string" && e.ports[0]) e.ports[0].postMessage(params.get(e.data.id) ?? null);
  });
}

/** True when a Service Worker is registered and controlling this page, so /sw/stream/ URLs work. */
export async function streamingAvailable(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  try {
    const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error("service worker timed out")), ms));
    await Promise.race([navigator.serviceWorker.register("/sw.js"), timeout(5000)]);
    await Promise.race([navigator.serviceWorker.ready, timeout(5000)]); // never resolves when workers are blocked
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise<void>((r) => navigator.serviceWorker.addEventListener("controllerchange", () => r(), { once: true })),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    }
    return !!navigator.serviceWorker.controller;
  } catch {
    return false;
  }
}

/** Hands the item's key to the in-memory table the worker reads from, and returns the stream URL. */
export async function prepareStream(it: Item): Promise<string> {
  if (it.noOriginal) throw new Error("This video was shared without its original file.");
  const s = await getSodium();
  params.set(it.id, { key: b64(s, it.itemKey!), size: it.size, count: it.segment_count, mime: playMime(it.meta?.mime ?? "", it.meta?.name ?? ""), base: srcOf(it).sw });
  return `/sw/stream/${it.id}`;
}

export function forgetStream(id: string) { params.delete(id); }

/** Told at every clear (a lock, the locked folder closing): what else holds decrypted video lets go of it. */
export const onClear = new Set<() => void>();

export function clearPlayer() {
  params.clear();
  for (const f of onClear) { try { f(); } catch { /* the others still clear */ } }
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return;
  navigator.serviceWorker.controller?.postMessage({ type: "clear" });
  // a page the worker doesn't control (a hard reload) still reaches it for the other tabs it holds keys for
  navigator.serviceWorker.getRegistration().then((r) => r?.active?.postMessage({ type: "clear" }), () => {});
}
