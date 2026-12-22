// What this phone uploaded itself (the backup and the Upload button), per account: each item's id with a hash of the
// wrapped item key exactly as this phone sent it. Something that acts on an item because "it is this phone's file"
// (adding the location from the original, relocate.ts) checks it here first: the name and size in an item's metadata
// prove nothing, as anyone who can add items to the account (the server, or a stolen session using the public key)
// can write any name and size, under an item key of their own. The wrapped key the server hands out must also still
// be the one sent from here, so a key swapped in later under the same id doesn't count either.
// Item ids and hashes only, in the app's private files; deleted at sign-out.
import { Directory, File, Paths } from "expo-file-system";
import { getSodium, unb64 } from "@crypto/sodium";
import { onSignOut } from "./session";

const DIR = () => new Directory(Paths.document, "own-uploads");
const SAFE = /^[0-9A-Za-z_-]{1,64}$/;
// the first byte of an item key wrapped with the master key (@crypto/wrap); 2 and 3 are sealed to a public key (the
// X25519 one, the X-Wing one: crypto/sealed3.ts), which anyone holding it can make
const WRAPPED_V1 = 1;
const fileFor = (userId: string) => new File(DIR(), `${userId}.json`);

/** A short hash of the wrapped item key as base64 (what the server stores and hands out). */
export async function wrapPrint(wrappedB64: string): Promise<string> {
  const s = await getSodium();
  return s.to_hex(s.crypto_generichash(16, unb64(s, wrappedB64), null));
}

let chain: Promise<unknown> = Promise.resolve();

async function read(userId: string): Promise<Record<string, string>> {
  try {
    const f = fileFor(userId);
    if (!f.exists) return {};
    const d = JSON.parse(await f.text()) as { userId?: string; wraps?: Record<string, string> };
    return d.userId === userId && d.wraps && typeof d.wraps === "object" ? d.wraps : {};
  } catch { return {}; }
}

/** Notes an item this phone uploaded and finalized, with the wrapped key it sent. */
export function noteOwnUpload(userId: string, id: string, wrappedB64: string): Promise<void> {
  if (!SAFE.test(userId)) return Promise.resolve();
  const next = chain.then(async () => {
    const wraps = await read(userId);
    wraps[id] = await wrapPrint(wrappedB64);
    const dir = DIR();
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    await fileFor(userId).write(JSON.stringify({ userId, wraps }));
  }).catch(() => { /* not noted: such an item is simply never treated as this phone's own */ });
  chain = next;
  return next;
}

/** The items this phone uploaded for the account: id → hash of the wrapped key it sent. */
export function ownUploads(userId: string): Promise<Map<string, string>> {
  if (!SAFE.test(userId)) return Promise.resolve(new Map());
  const next = chain.then(async () => new Map(Object.entries(await read(userId))));
  chain = next.catch(() => {});
  return next;
}

/** The items of `items` that are this phone's own uploads, with the very wrapped key this phone sent. */
export async function provablyOwn(userId: string, items: { id: string; wrapped?: string }[]): Promise<Set<string>> {
  const own = await ownUploads(userId);
  const out = new Set<string>();
  for (const it of items) {
    const want = own.get(it.id);
    if (!want || !it.wrapped) continue;
    try { if ((await wrapPrint(it.wrapped)) === want) out.add(it.id); } catch { /* not this phone's */ }
  }
  return out;
}

/** Of `items`, those that may be matched to a phone file by name and size (Free up space, the background search), in
 *  their order: this phone's own uploads (provablyOwn), and items whose key is wrapped with the account's master key,
 *  which only the owner's own devices can make (the library opened it with that key). An item whose key is only sealed
 *  to a public key (version 2 or 3) could have been added by anyone holding that key, with any name and size: never, unless this
 *  phone uploaded it. Nothing without an account. */
export async function matchable<T extends { id: string; wrapped?: string; itemKey?: Uint8Array; broken?: boolean }>(userId: string | undefined, items: T[]): Promise<T[]> {
  if (!userId) return [];
  const s = await getSodium();
  const own = await provablyOwn(userId, items);
  return items.filter((it) => {
    if (own.has(it.id)) return true;
    if (!it.wrapped || !it.itemKey || it.broken) return false;
    try { return unb64(s, it.wrapped)[0] === WRAPPED_V1; } catch { return false; }
  });
}

onSignOut(() => { try { const d = DIR(); if (d.exists) d.delete(); } catch { /* best effort */ } });
