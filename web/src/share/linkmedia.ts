// Videos and downloads of the link page through the Service Worker (sw.ts), as the library does it (player.ts,
// downloads.ts), but with the link session's token: the worker then fetches the segments from /api/link/ with
// X-CF-Link and no cookie. The keys go to the worker by message, belong to this tab only and stay in memory.
// player.ts isn't used here: its own answer to the worker's "need-key" (the library's keys) would race this one.
import { b64, getSodium } from "../crypto/sodium";
import { playMime } from "../sw-range";
import { dedupe, safeName } from "../names";
import { LinkError, originalBytes, previewBytes, type LinkItem, type OpenedLink } from "./linkclient";

/** Without a Service Worker, the whole file is decrypted in memory, up to this size (as player.ts BLOB_LIMIT). */
export const BLOB_LIMIT = 512 * 1024 * 1024;

interface Params { key: string; size: number; count: number; mime: string; link: string }
const params = new Map<string, Params>();
let listening = false;

function listen() {
  if (listening || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  listening = true;
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.origin !== location.origin) return; // only this app's own worker
    if (e.data?.type === "need-key" && typeof e.data.id === "string" && e.ports[0]) e.ports[0].postMessage(params.get(e.data.id) ?? null);
  });
}

/** True when the Service Worker controls this page, so /sw/stream/ and /sw/dl/ work. */
export async function streamingAvailable(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return false;
  listen();
  try {
    const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error("service worker timed out")), ms));
    await Promise.race([navigator.serviceWorker.register("/sw.js"), timeout(5000)]);
    await Promise.race([navigator.serviceWorker.ready, timeout(5000)]);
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

/** What the worker gets for an item: its key, size, segments and the link token. */
export async function workerParams(link: OpenedLink, it: LinkItem): Promise<Params> {
  const s = await getSodium();
  if (!it.itemKey) throw new LinkError("broken");
  return { key: b64(s, it.itemKey), size: it.size, count: it.segment_count, mime: playMime(it.meta?.mime ?? "", it.meta?.name ?? ""), link: link.token };
}

export async function prepareStream(link: OpenedLink, it: LinkItem): Promise<string> {
  params.set(it.id, await workerParams(link, it));
  return `/sw/stream/${it.id}`;
}

export const forgetStream = (id: string) => { params.delete(id); };

/** When the link is opened again (a new token): the worker forgets what this tab handed over. Not "clear", which
 *  would drop the keys of an account's tab in the same browser too. */
export function clearStreams() {
  params.clear();
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return;
  navigator.serviceWorker.controller?.postMessage({ type: "forget" });
}

const clickDownload = (href: string, name?: string) => {
  const a = document.createElement("a");
  a.href = href;
  if (name) a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
};

function blobDownload(parts: BlobPart[], name: string, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  clickDownload(url, safeName(name));
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function viaWorker(kind: "file" | "zip", name: string, link: OpenedLink, items: LinkItem[]): Promise<void> {
  const s = await getSodium();
  const token = b64(s, s.randombytes_buf(16));
  const entries = await Promise.all(items.map(async (it) => ({
    ...(await workerParams(link, it)), mime: "", id: it.id, name: it.meta?.name ?? "photo", mtime: it.meta?.capture_ts ?? Date.now(),
  })));
  await new Promise<void>((res, rej) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => rej(new Error("Couldn't start the download. Try again.")), 4000);
    ch.port1.onmessage = () => { clearTimeout(t); res(); };
    navigator.serviceWorker.controller!.postMessage({ type: "job", token, job: { kind, name, entries } }, [ch.port2]);
  });
  clickDownload(`/sw/dl/${token}`);
}

/** The name a preview downloads under: the photo's name as a JPEG. */
export const previewName = (it: LinkItem): string => {
  const n = safeName(it.meta?.name ?? "photo");
  const dot = n.lastIndexOf(".");
  return (dot > 0 ? n.slice(0, dot) : n) + ".jpg";
};

const tooBig = () => new Error("Too large to download in this browser. Try another browser, or download the photos one by one.");

/** One photo: the original where the share allows it, else its preview (a JPEG, without the file's metadata). */
export async function downloadOne(link: OpenedLink, it: LinkItem): Promise<void> {
  if (it.broken) throw new LinkError("broken");
  if (!it.orig) {
    if (!it.has_preview) throw new Error("This photo can only be viewed here.");
    return blobDownload([(await previewBytes(link, it)) as BlobPart], previewName(it), "image/jpeg");
  }
  if (await streamingAvailable()) return viaWorker("file", it.meta?.name ?? "photo", link, [it]);
  if (it.size > BLOB_LIMIT) throw tooBig();
  blobDownload((await originalBytes(link, it)) as BlobPart[], it.meta?.name ?? "photo");
}

/** All of them as one ZIP: streamed by the worker when every one is an original; otherwise built here in memory. */
export async function downloadAll(link: OpenedLink, items: LinkItem[], zipName: string): Promise<void> {
  const ok = items.filter((i) => !i.broken && (i.orig || i.has_preview));
  if (!ok.length) throw new Error("Nothing here can be downloaded.");
  const name = safeName(zipName || "Photos").replace(/\.zip$/i, "") + ".zip";
  if (ok.every((i) => i.orig) && (await streamingAvailable())) return viaWorker("zip", name, link, ok);
  if (ok.reduce((n, i) => n + (i.orig ? i.size : 0), 0) > BLOB_LIMIT) throw tooBig();
  const names = dedupe(ok.map((i) => (i.orig ? i.meta?.name ?? "photo" : previewName(i))));
  const files: { name: string; lastModified: number; input: Blob }[] = [];
  for (let i = 0; i < ok.length; i++) {
    const it = ok[i];
    const parts = it.orig ? await originalBytes(link, it) : [await previewBytes(link, it)];
    files.push({ name: names[i], lastModified: it.meta?.capture_ts ?? Date.now(), input: new Blob(parts as BlobPart[]) });
  }
  const { downloadZip } = await import("client-zip");
  const url = URL.createObjectURL(await downloadZip(files).blob());
  clickDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
