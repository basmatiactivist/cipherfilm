// Service Worker: serves /sw/stream/<itemId> by fetching encrypted segments, decrypting them
// in memory and answering HTTP Range requests, so <video> can play and seek without a full download.
// Keys never leave the browser: the page hands them over by message and the worker keeps them in memory only.
// They belong to the tab that handed them over: another tab (one still at the Unlock screen, say) gets nothing from
// them, and they go when that tab is closed or navigates away, after a few idle minutes, and on lock and sign-out.
import { getSodium, unb64 } from "./crypto/sodium";
import { decryptSegment, segmentCount } from "./crypto/file";
import { parseRange, sliceFor, spanFor } from "./sw-range";
import { makeZip, predictLength } from "client-zip";
import { attachment, dedupe } from "./names";
import { SW_BASE } from "./swbase";

/** base: where the segments are (swbase.ts: the library's or a shared album's files); missing from a page of
 *  an older version: the library's.
 *  link: a share link's session token (docs/SHARING.md section 4.5): the segments then come from /api/link/ with the
 *  token in X-CF-Link and no cookie, so the link page never mixes with an account session in the same browser */
interface Params { key: string; size: number; count: number; mime: string; base?: string; link?: string }
interface Keyed extends Params { itemKey?: Uint8Array }
interface Held extends Keyed { owner: string; used: number }

const sw: any = self;
const params = new Map<string, Held>(); // by owner and item id (held())
const cache = new Map<string, Uint8Array>(); // tiny LRU of decrypted segments
const pending = new Map<string, Promise<Uint8Array>>();
const CACHE_MAX = 8;
const AHEAD = 3; // segments fetched ahead of playback: a 4 MB segment per round trip is too slow on a far-away server
// counts every "clear": a segment still being decrypted when the page clears is not put back into the cache
let generation = 0;

interface Entry extends Params { id: string; name: string; mtime: number }
interface Job { kind: "file" | "zip"; name: string; entries: Entry[]; owner: string; expires: number }
const jobs = new Map<string, Job>(); // download jobs handed over by the page; keys stay in memory only
// a job is fetched once, right after the page handed it over (downloads.ts): it is not kept for a second fetch
const JOB_TTL = 60_000;
// a stream's key unused this long is dropped; the tab that plays it hands it over again when asked (askPage)
const IDLE = 5 * 60_000;
const held = (owner: string, id: string) => `${owner} ${id}`;

function clearAll() { generation++; params.clear(); cache.clear(); pending.clear(); jobs.clear(); }

/** Drops what belongs to a tab that is gone, has sat unused too long, or has expired; with nothing left, the decrypted
 *  segments go too. */
async function prune() {
  if (!params.size && !jobs.size && !cache.size) return;
  const live = new Set<string>((await sw.clients.matchAll({ type: "window", includeUncontrolled: true })).map((c: any) => c.id));
  const now = Date.now();
  for (const [k, p] of params) if (!live.has(p.owner) || p.used + IDLE < now) params.delete(k);
  for (const [t, j] of jobs) if (!live.has(j.owner) || j.expires < now) jobs.delete(t);
  if (!params.size && !jobs.size) clearAll();
  else schedule();
}
// checked again while anything is held, as long as the worker runs: a closed tab's keys don't wait for the next request
let timer: ReturnType<typeof setTimeout> | undefined;
function schedule() {
  if (timer === undefined) timer = setTimeout(() => { timer = undefined; prune().catch(() => {}); }, 30_000);
}

sw.addEventListener("install", () => sw.skipWaiting());
sw.addEventListener("activate", (e: any) => e.waitUntil(sw.clients.claim()));
const ITEM_ID = /^[0-9a-f]{32}$/;
const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
// the number of segments must fit the size: a smaller one would end a stream early, short of its Content-Length
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const isParams = (p: any): p is Params =>
  !!p && typeof p.key === "string" && isCount(p.size) && isCount(p.count) && p.count === segmentCount(p.size) && typeof p.mime === "string" &&
  (p.base === undefined || (typeof p.base === "string" && SW_BASE.test(p.base))) &&
  (p.link === undefined || (typeof p.link === "string" && LINK_TOKEN.test(p.link))) &&
  !(p.base !== undefined && p.link !== undefined);
/** Only what a Params holds: nothing else a page sent is kept. */
const pick = (p: Params): Params => ({ key: p.key, size: p.size, count: p.count, mime: p.mime, ...(p.base ? { base: p.base } : {}), ...(p.link ? { link: p.link } : {}) });
const isEntry = (e: any): e is Entry =>
  isParams(e) && typeof (e as Entry).id === "string" && ITEM_ID.test((e as Entry).id) && typeof (e as Entry).name === "string" && typeof (e as Entry).mtime === "number";

sw.addEventListener("message", (e: any) => {
  // only this app's own pages hand over keys and jobs
  if (e.origin !== location.origin) return;
  if (e.data?.type === "clear") clearAll();
  // one tab's keys only (a link page that opened its link again, with a new token): the other tabs keep theirs
  if (e.data?.type === "forget" && typeof e.source?.id === "string") {
    for (const [k, p] of params) if (p.owner === e.source.id) params.delete(k);
    for (const [t, j] of jobs) if (j.owner === e.source.id) jobs.delete(t);
  }
  if (e.data?.type === "job") {
    const { token, job } = e.data;
    const owner: unknown = e.source?.id;
    if (typeof owner !== "string" || !owner || typeof token !== "string" || !token || !job || (job.kind !== "file" && job.kind !== "zip") ||
      typeof job.name !== "string" || !Array.isArray(job.entries) || !job.entries.length || !job.entries.every(isEntry)) return;
    for (const [t, j] of jobs) if (j.expires < Date.now()) jobs.delete(t);
    const entries: Entry[] = job.entries.map((e: Entry) => ({ ...pick(e), id: e.id, name: e.name, mtime: e.mtime }));
    jobs.set(token, { kind: job.kind, name: job.name, entries, owner, expires: Date.now() + JOB_TTL });
    schedule();
    e.ports[0]?.postMessage("ok");
  }
});

sw.addEventListener("fetch", (event: any) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith("/sw/stream/")) {
    // media elements only: a top-level navigation or frame must not render decrypted bytes under a stored MIME type
    if (event.request.mode === "navigate" || event.request.destination === "document" || event.request.destination === "iframe") {
      event.respondWith(new Response("not found", { status: 404 }));
      return;
    }
    event.respondWith(serve(event, url));
  }
  else if (url.pathname.startsWith("/sw/dl/")) event.respondWith(download(url));
});

/** Asks the tab that is playing for the key; only that tab, never another one of this origin. */
async function askPage(id: string, clientId: string): Promise<Params | null> {
  const c = clientId ? await sw.clients.get(clientId) : undefined;
  if (!c) return null;
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(null), 3000);
    ch.port1.onmessage = (e) => { clearTimeout(t); resolve(e.data ?? null); };
    c.postMessage({ type: "need-key", id }, [ch.port2]);
  });
}

async function segment(id: string, p: Keyed, n: number): Promise<Uint8Array> {
  // keyed by the item key too: a cached segment is only ever served to a caller that holds the key it was opened with
  // (and by the base and link token: a link page's segments are never served to the account's pages, nor the other way round)
  const base = p.base ?? "/api/items";
  const k = `${id}:${n}:${p.key}:${base}:${p.link ?? ""}`;
  const started = generation;
  const hit = cache.get(k);
  if (hit) { cache.delete(k); cache.set(k, hit); return hit; }
  let job = pending.get(k);
  if (!job) {
    if (!ITEM_ID.test(id) || !isCount(n)) throw new Error("segment unavailable");
    job = (async () => {
      const s = await getSodium();
      p.itemKey ??= unb64(s, p.key);
      if (!p.link && !SW_BASE.test(base)) throw new Error("segment unavailable");
      const res = p.link
        ? await fetch(`/api/link/items/${encodeURIComponent(id)}/segments/${encodeURIComponent(n)}`, { credentials: "omit", headers: { "X-CF-Link": p.link } })
        : await fetch(`${base}/${encodeURIComponent(id)}/segments/${encodeURIComponent(n)}`, { credentials: "same-origin" });
      if (!res.ok) throw new Error("segment unavailable");
      const plain = decryptSegment(s, p.itemKey, id, n, p.count, p.size, new Uint8Array(await res.arrayBuffer()));
      if (generation !== started) return plain;
      cache.set(k, plain);
      while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
      schedule();
      return plain;
    })().finally(() => { if (pending.get(k) === job) pending.delete(k); });
    pending.set(k, job);
  }
  return job;
}

async function serve(event: any, url: URL): Promise<Response> {
  const id = url.pathname.slice("/sw/stream/".length);
  const owner: string = event.clientId ?? "";
  if (!ITEM_ID.test(id) || !owner) return new Response("not found", { status: 404 });
  await prune();
  let p = params.get(held(owner, id));
  if (!p) {
    // a lock or sign-out ("clear") while the tab was answering: its answer comes too late to be kept or used
    const started = generation;
    const got = await askPage(id, owner);
    if (generation === started && isParams(got)) params.set(held(owner, id), (p = { ...pick(got), owner, used: Date.now() }));
    schedule();
  }
  if (!p) return new Response("not found", { status: 404 });
  p.used = Date.now();

  const headers: Record<string, string> = {
    "Content-Type": p.mime, "Accept-Ranges": "bytes", "Cache-Control": "no-store",
    // headers the server sets never reach worker-made responses, so set the relevant ones here
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (p.size === 0) return new Response(new Uint8Array(0), { status: 200, headers: { ...headers, "Content-Length": "0" } });

  const range = parseRange(event.request.headers.get("Range"), p.size);
  if (range === "invalid") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${p.size}` } });
  const r = range ?? { start: 0, end: p.size - 1 };
  const { first, last } = spanFor(r);
  headers["Content-Length"] = String(r.end - r.start + 1);
  if (range) headers["Content-Range"] = `bytes ${r.start}-${r.end}/${p.size}`;

  return new Response(plainStream(id, p, r, first, last), { status: range ? 206 : 200, headers });
}

/** Decrypts segments one at a time and emits the bytes of range r. Any verification failure errors the stream. */
function plainStream(id: string, p: Keyed, r: { start: number; end: number }, first: number, last: number): ReadableStream<Uint8Array> {
  let seg = first;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (seg > last) return ctl.close();
      try {
        const plain = await segment(id, p, seg);
        for (let k = 1; k <= AHEAD && seg + k <= last; k++) segment(id, p, seg + k).catch(() => {}); // read ahead
        const [a, b] = sliceFor(seg, r, plain.length);
        ctl.enqueue(plain.slice(a, b));
        seg++;
      } catch (e) {
        ctl.error(e);
      }
    },
  });
}

const wholeFile = (e: Entry): ReadableStream<Uint8Array> =>
  e.size === 0
    ? new ReadableStream({ start: (c) => c.close() })
    : plainStream(e.id, e, { start: 0, end: e.size - 1 }, 0, e.count - 1);

/** /sw/dl/<token>: a single original, or a ZIP of several, streamed out as a download with bounded memory. */
async function download(url: URL): Promise<Response> {
  await prune(); // a job whose tab is gone is gone with it
  const token = url.pathname.slice("/sw/dl/".length);
  const found = jobs.get(token);
  if (!found || found.expires < Date.now()) return new Response("not found", { status: 404 });
  jobs.delete(token); // once: the address isn't a way back to the file
  const job: Job = found;
  // as for streams: a browser that ignored the attachment would still not run the bytes as a page of this origin
  const base = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "same-origin" };
  if (job.kind === "file") {
    const e = job.entries[0];
    return new Response(wholeFile(e), { headers: { ...base, "Content-Type": "application/octet-stream", "Content-Length": String(e.size), "Content-Disposition": attachment(e.name) } });
  }
  const names = dedupe(job.entries.map((e) => e.name));
  const meta = job.entries.map((e, i) => ({ name: names[i], size: e.size, lastModified: new Date(e.mtime) }));
  async function* files() {
    for (let i = 0; i < job.entries.length; i++) yield { ...meta[i], input: wholeFile(job.entries[i]) };
  }
  return new Response(makeZip(files(), { metadata: meta }), {
    headers: { ...base, "Content-Type": "application/zip", "Content-Length": String(predictLength(meta)), "Content-Disposition": attachment(job.name) },
  });
}
