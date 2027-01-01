// Queries against the index in native memory (SearchIndex.kt) once search is ready on this phone (engine.ts): words
// through the text model, similar photos, duplicates, and the explicit-content filter's checks.
import N, { type Hit } from "../../modules/cf-native/src/CfNativeModule";
import { queryBlocked } from "@websearch/explicit";
import { Tokenizer } from "./tokenizer";
import { tokenizerFile } from "./models";
import { openTextModel, searchFiltered, searchReady } from "./engine";

let tokenizer: Tokenizer | null = null;

/** Every indexed item, best match for the words first, nothing cut off here: search/query.ts narrows it by the
 *  filters and keeps the close matches as results, the rest as similar photos (docs/SEARCH.md "Close matches"). Filtered (docs/SEARCH.md "Explicit
 *  content"): words close to explicit content find nothing, and photos that look explicit are left out. */
export async function textSearch(q: string, limit = 100_000): Promise<Hit[]> {
  if (!searchReady()) return [];
  const vec = await textVector(q);
  const f = searchFiltered();
  if (f && queryBlocked(floats(vec))) return [];
  return N.indexSearch(vec, limit, -1, f);
}

/** The text model's vector of some words (the models opened first if the background closed them). */
async function textVector(q: string) {
  await openTextModel();
  tokenizer ??= new Tokenizer(JSON.parse(await tokenizerFile().text()));
  return N.visionText(tokenizer.encode(q));
}

/** Whether words are explicit by the filter search uses (queryBlocked), whatever this account chose: the Play build's
 *  check of a custom review's search and name (reviews.ts). undefined when it can't be checked on this phone (search
 *  isn't set up or ready here). */
export async function wordsBlocked(q: string): Promise<boolean | undefined> {
  if (!searchReady() || !q.trim()) return searchReady() ? false : undefined;
  try {
    // the words together, and each word on its own: an explicit word among harmless ones mustn't get through
    const words = [...new Set(q.trim().toLowerCase().split(/\s+/).filter((w) => w.length >= 3))];
    for (const w of [q, ...(words.length > 1 ? words : [])]) if (queryBlocked(floats(await textVector(w)))) return true;
    return false;
  } catch { return undefined; }
}

/** Which of these items look explicit (search's photo filter), while this account's search is filtered: a custom
 *  review leaves them out also when a filter, a name or the text in a photo found them, not the image model (search
 *  does that only for the image model's hits). Empty when search isn't filtered or not ready here. */
export async function explicitAmong(ids: string[]): Promise<Set<string>> {
  if (!searchReady() || !searchFiltered() || !ids.length) return new Set();
  const kept = new Set((await N.indexSearch(await textVector("a photo"), 1_000_000, -1, true)).map((h) => h.id));
  const indexed = await indexedAmong(ids);
  return new Set(ids.filter((id) => indexed.has(id) && !kept.has(id)));
}

/** little-endian float32 bytes (the native text vector) as numbers */
const floats = (b: Uint8Array) => new Float32Array(Uint8Array.from(b).buffer);

/** Duplicates and similar photos (app/duplicates.tsx): which items have a vector of the model in use, and the cosine
 *  of pairs (NaN where one has none). Nothing while search isn't ready on this phone. */
export const indexedAmong = async (ids: string[]): Promise<Set<string>> => {
  if (!searchReady()) return new Set();
  const has = await N.indexHasAll(ids);
  return new Set(ids.filter((_, k) => has[k]));
};
export const pairScores = async (a: string[], b: string[]): Promise<number[]> =>
  (searchReady() ? (await N.indexScores(a, b)).map((s) => (s < -1.5 ? NaN : s)) : a.map(() => NaN));

export const similarTo = (id: string) => (searchReady() ? N.indexSimilar(id, 60, 0.6) : Promise.resolve([]));
