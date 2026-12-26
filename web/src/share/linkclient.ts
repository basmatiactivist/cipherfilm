// The link holder's side of a share link (docs/SHARING.md section 4): someone without an account opens an album or a
// selection with the link secret f from the fragment. Nothing here belongs to an account: no cookies (every request
// goes with credentials "omit"), no storage of any kind, no /api/me; the link session's token goes in X-CF-Link. What
// is opened stays in this module's memory and is gone when the page closes.
//
// Kept free of the account's modules (api.ts, state.ts, items.ts, cache.ts, keep.ts...): importing those would run
// their start-up code, which reads and clears the browser's storage. linkview.test.ts checks this.
import { b64, getSodium, unb64, type Sodium } from "../crypto/sodium";
import { checkLinkKdf, linkAccess, linkKey, linkLookup, openLinkKey, type LinkKdf } from "../crypto/link";
import { decryptShareName, decryptSharedMeta, MAX_EPOCH, unwrapShareItemKey, type SharedMeta } from "../crypto/share";
import { decryptPreview, decryptThumb } from "../crypto/item";
import { decryptSegment } from "../crypto/file";
import { splitThumbs } from "../thumbbatch";

/** What went wrong, in words for the page: gone covers a link that doesn't exist, expired or was revoked (the server
 *  answers the same for all three, on purpose). */
export type LinkProblem = "gone" | "wrong" | "limited" | "offline" | "broken" | "ended";

export class LinkError extends Error {
  constructor(public problem: LinkProblem, message = MESSAGES[problem]) {
    super(message);
  }
}

export const MESSAGES: Record<LinkProblem, string> = {
  gone: "This link doesn't work any more. It may have expired, or the person who shared it turned it off.",
  wrong: "That password isn't right. Check it and try again.",
  limited: "Too many tries. Wait a few minutes, then try again.",
  offline: "Can't reach the server. Check your connection and try again.",
  broken: "These photos couldn't be opened or verified, so they aren't shown.",
  ended: "This page was open a long time. Open the link again to keep looking.",
};

const ID = /^[0-9a-f]{32}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Every request of the link page: no cookie, no cache, no referrer, never an account's CSRF token. */
async function call(path: string, init: { method?: string; body?: unknown; token?: string; signal?: AbortSignal } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.token) headers["X-CF-Link"] = init.token;
  try {
    return await fetch(path, {
      method: init.method ?? "GET", headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: init.signal,
    });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new LinkError("offline");
  }
}

function problemOf(status: number, during: "params" | "open" | "data"): LinkProblem {
  if (status === 429) return "limited";
  if (status === 403 && during === "open") return "wrong";
  // a data request of a session the server no longer knows (a restart, 12 hours, a revoke): the page opens the link
  // again by itself, and that answer tells whether it is gone
  if (status === 404 && during === "data") return "ended";
  if (status === 404) return "gone";
  return "offline";
}

async function json<T>(r: Response, during: "params" | "open" | "data"): Promise<T> {
  if (!r.ok) throw new LinkError(problemOf(r.status, during));
  try {
    return (await r.json()) as T;
  } catch {
    throw new LinkError("offline");
  }
}

export interface LinkItem {
  id: string;
  kind: "image" | "video" | "other";
  size: number;
  segment_count: number;
  has_thumb: boolean;
  has_preview: boolean;
  /** the original may be fetched (orig = 1); else only the preview */
  orig: boolean;
  itemKey?: Uint8Array;
  meta?: SharedMeta;
  /** the key or metadata didn't open: never shown */
  broken?: boolean;
}

interface RawItem { id: string; kind: string; size: number; segment_count: number; has_thumb: boolean; has_preview: boolean; orig: boolean; key_wrap: string; meta_enc: string }

/** An opened link: the share's key and the session token, in memory only. */
export interface OpenedLink {
  token: string;
  shareId: string;
  epoch: number;
  name: string;
  kind: "album" | "selection";
  count: number;
  expiresAt: number;
  shareKey: Uint8Array;
}

/** What the page needs before it opens a link: its id and, for a link with a password, the Argon2id settings. */
export interface LinkStart { lookup: string; linkId: string; kdf: LinkKdf | null }

/** Step 1: find the link. */
export async function findLink(s: Sodium, f: Uint8Array): Promise<LinkStart> {
  const lookup = b64(s, linkLookup(s, f));
  const r = await json<{ link_id: string; kdf: LinkKdf | null }>(await call("/api/link/params", { method: "POST", body: { lookup } }), "params");
  if (typeof r?.link_id !== "string" || !ID.test(r.link_id)) throw new LinkError("broken");
  // a server can't make the holder's device run an Argon2id outside the sign-in range
  if (r.kdf != null && !checkLinkKdf(r.kdf)) throw new LinkError("broken");
  return { lookup, linkId: r.link_id, kdf: r.kdf ?? null };
}

/** Steps 2 to 4: the password (if the link has one) and f make the link key; the server checks the proof and hands out
 *  the share key wrapped under it, which opens only here. */
export async function openLink(s: Sodium, f: Uint8Array, start: LinkStart, password?: string): Promise<OpenedLink> {
  let kl: Uint8Array;
  try {
    kl = await linkKey(s, f, start.kdf ? password : undefined, start.kdf);
  } catch {
    throw new LinkError("broken");
  }
  try {
    const access = b64(s, linkAccess(s, kl));
    const r = await json<{ token: string; share: { id: string; kind: string; epoch: number; name_enc: string; wrapped_key: string; item_count: number; expires_at: number } }>(
      await call("/api/link/open", { method: "POST", body: { lookup: start.lookup, access } }), "open");
    const sh = r?.share;
    if (typeof r?.token !== "string" || !TOKEN.test(r.token) || !sh || typeof sh.id !== "string" || !ID.test(sh.id) ||
      !Number.isInteger(sh.epoch) || sh.epoch < 1 || sh.epoch > MAX_EPOCH || (sh.kind !== "album" && sh.kind !== "selection")) throw new LinkError("broken");
    let shareKey: Uint8Array;
    let name: string;
    try {
      shareKey = openLinkKey(s, unb64(s, sh.wrapped_key), kl, start.linkId, sh.epoch);
      name = decryptShareName(s, unb64(s, sh.name_enc), shareKey, sh.id, sh.epoch);
    } catch {
      throw new LinkError("broken");
    }
    return {
      token: r.token, shareId: sh.id, epoch: sh.epoch, name, kind: sh.kind, shareKey,
      count: Number.isSafeInteger(sh.item_count) ? sh.item_count : 0, expiresAt: Number.isSafeInteger(sh.expires_at) ? sh.expires_at : 0,
    };
  } finally {
    s.memzero(kl);
  }
}

const KINDS = new Set(["image", "video", "other"]);

/** Opens one listed item: its key under the share key (bound to share, epoch and item), then the shared metadata. */
export function openItem(s: Sodium, link: OpenedLink, x: RawItem): LinkItem {
  const it: LinkItem = {
    id: x.id, kind: (KINDS.has(x.kind) ? x.kind : "other") as LinkItem["kind"], size: Number(x.size) || 0, segment_count: Number(x.segment_count) || 0,
    has_thumb: !!x.has_thumb, has_preview: !!x.has_preview, orig: !!x.orig,
  };
  try {
    if (!ID.test(x.id)) throw new Error("bad id");
    it.itemKey = unwrapShareItemKey(s, unb64(s, x.key_wrap), link.shareKey, link.shareId, link.epoch, x.id);
    it.meta = decryptSharedMeta(s, unb64(s, x.meta_enc), it.itemKey, link.shareId, x.id);
  } catch {
    it.broken = true;
    it.itemKey = undefined;
  }
  return it;
}

/** Every photo of the share, page by page (?after=<id>). The list's epoch must be the one the link was opened at:
 *  after a new key (the owner removed someone), the page opens the link again. */
export async function listItems(link: OpenedLink, signal?: AbortSignal): Promise<LinkItem[]> {
  const s = await getSodium();
  const out: LinkItem[] = [];
  let after = "";
  for (let page = 0; page < 1000; page++) {
    const r = await json<{ items: RawItem[]; next: string; epoch?: number }>(
      await call(`/api/link/items${after ? `?after=${encodeURIComponent(after)}` : ""}`, { token: link.token, signal }), "data");
    if (r.epoch !== undefined && r.epoch !== link.epoch) throw new LinkError("ended");
    for (const x of r.items ?? []) out.push(openItem(s, link, x));
    if (!r.next || !ID.test(r.next) || r.next <= after) break;
    after = r.next;
  }
  return out;
}

async function bytes(path: string, link: OpenedLink, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const r = await call(path, { ...init, token: link.token });
  if (!r.ok) throw new LinkError(problemOf(r.status, "data"));
  return new Uint8Array(await r.arrayBuffer());
}

/** Many thumbnails' ciphertext in one request, as the library does (thumbbatch.ts splits the answer). */
export const thumbsRaw = (link: OpenedLink, ids: string[]): Promise<Uint8Array> => bytes("/api/link/thumbs", link, { method: "POST", body: { item_ids: ids } });

/** One thumbnail's ciphertext (the batcher's fallback). */
export const thumbRaw = (link: OpenedLink, id: string): Promise<Uint8Array> => {
  if (!ID.test(id)) return Promise.reject(new LinkError("broken"));
  return bytes(`/api/link/items/${id}/thumb`, link);
};

export async function thumbsBatch(link: OpenedLink, ids: string[]): Promise<(Uint8Array | null)[]> {
  return splitThumbs(await thumbsRaw(link, ids), ids.length);
}

export async function decryptThumbOf(it: LinkItem, ct: Uint8Array): Promise<Uint8Array> {
  const s = await getSodium();
  if (!it.itemKey) throw new LinkError("broken");
  return decryptThumb(s, ct, it.itemKey, it.id);
}

export async function previewBytes(link: OpenedLink, it: LinkItem): Promise<Uint8Array> {
  const s = await getSodium();
  if (!it.itemKey || !it.has_preview) throw new LinkError("broken");
  return decryptPreview(s, await bytes(`/api/link/items/${it.id}/preview`, link), it.itemKey, it.id);
}

export async function thumbBytes(link: OpenedLink, it: LinkItem): Promise<Uint8Array> {
  if (!it.itemKey || !it.has_thumb) throw new LinkError("broken");
  return decryptThumbOf(it, await bytes(`/api/link/items/${it.id}/thumb`, link));
}

/** The original, decrypted in memory segment by segment (only where the share allows it: orig). */
export async function originalBytes(link: OpenedLink, it: LinkItem, onProgress?: (done: number, total: number) => void): Promise<Uint8Array[]> {
  const s = await getSodium();
  if (!it.itemKey || !it.orig) throw new LinkError("broken");
  const parts: Uint8Array[] = [];
  for (let i = 0; i < it.segment_count; i++) {
    const ct = await bytes(`/api/link/items/${it.id}/segments/${i}`, link);
    parts.push(decryptSegment(s, it.itemKey, it.id, i, it.segment_count, it.size, ct));
    onProgress?.(i + 1, it.segment_count);
  }
  return parts;
}

/** Drops the keys of an opened link (the page closes it or opens it again). */
export function forgetLink(s: Sodium, link: OpenedLink | null, items: LinkItem[]): void {
  if (link) s.memzero(link.shareKey);
  for (const it of items) if (it.itemKey) s.memzero(it.itemKey);
}
