// The search box over the library: the query taken apart (search/parse.ts), matched against names, dates, places,
// albums, people and the text in the photos, and ranked by the image model (search/content.ts).
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { byCapture, Item } from "../items";
import { mainGrid } from "../edit/folders";
import { parse, localDay } from "../search/parse";
import { textHits } from "../search/combined";
import { buildFacts, buildHay, findIn } from "../search/find";
import { contentSearch, textOf, vectorCount } from "../search/content";
import { askedLater, NeedsConsent, useModelConsent } from "../search/consent";
import { FAMILY as family, TEXT_MODELS, type Family, type Hit } from "../search/rank";
import { Album } from "../albums";
import { searchFiltered, usePeople } from "../people/people";
import type { View } from "./nav";

export function useSearch({ items, trash, albums, people, view, showBroken, theirs, shown }: {
  items: Item[] | null; trash: Item[] | null; albums: Album[]; people: ReturnType<typeof usePeople>; view: View; showBroken: boolean;
  theirs: Item[]; shown: Item[];
}) {
  const [query, setQuery] = useState("");
  // the library is filtered 150 ms after typing stops, not on every key: matching a big library takes a moment.
  // Clearing the box shows everything again at once.
  const [searched, setSearched] = useState("");
  useEffect(() => {
    if (!query.trim()) { setSearched(query); return; }
    const t = setTimeout(() => setSearched(query), 150);
    return () => clearTimeout(t);
  }, [query]);
  const q = searched.trim().toLowerCase();
  // what each item can be found by (name, date, camera, type, its albums, the people in it), rebuilt only when the library changes
  const personNames = useMemo(() => people.all.flatMap((g) => (g.person?.name && !g.person.hidden ? [g.person.name] : [])), [people.all]);
  // where the photos were taken, as words for search: the place file loads the first time something is searched
  const [placeWords, setPlaceWords] = useState<Map<string, string> | null>(null);
  const [placeIdx, setPlaceIdx] = useState<{ byItem: Map<string, string[]>; names: Map<string, string> } | null>(null);
  const placeWordsFor = useRef<Item[] | null>(null); // the list they were computed for: again only when it changed
  useEffect(() => {
    if (q.trim().length < 2 || !items?.length || placeWordsFor.current === items) return;
    const these = items;
    let alive = true;
    import("../map/locations").then((m) => Promise.all([m.placeWords(these), m.placeNames(these)]))
      .then(([w, n]) => { if (alive) { placeWordsFor.current = these; setPlaceWords(w); setPlaceIdx(n); } }, () => {});
    return () => { alive = false; };
  }, [q, items]);
  const named = useMemo(() => people.all.flatMap((g) => (g.person?.name && !g.person.hidden ? [{ name: g.person.name, items: g.items }] : [])), [people.all]);
  const hay = useMemo(() => buildHay([...(items ?? []), ...(trash ?? [])], albums, named, placeWords), [items, trash, albums, named, placeWords]);

  // what is in the photos: the words that aren't a date, a kind or a name go to the text model (search/content.ts),
  // over the image vectors the Android app stored; asked a moment after typing stops
  // the query taken apart (search/parse.ts): people, dates, places, favorites, videos, screenshots narrow; the words
  // left are looked for in names and albums, in the text read in the photos, and by the image model (in English)
  const day0 = localDay(Date.now());
  const parsed = useMemo(() => parse(q, { people: personNames, today: day0, place: (f) => (f.length >= 3 ? placeIdx?.names.get(f) : undefined) }), [q, personNames, placeIdx, day0]);
  const facts = useMemo(() => buildFacts(named, placeIdx?.byItem), [named, placeIdx]);
  const split = { content: parsed.clip };
  // need: the model isn't here and the person wasn't asked yet (search/consent.ts): the question shows, nothing is fetched
  const [content, setContent] = useState<{ q: string; hits: Hit[] | null; status: string; need?: Family }>({ q: "", hits: null, status: "" });
  const filtered = searchFiltered();
  const searchable = items ? vectorCount(family) : 0;
  const consentTick = useModelConsent();
  useEffect(() => {
    const cq = split.content;
    if (cq.length < 2 || !searchable || askedLater(family)) { setContent({ q: cq, hits: null, status: "" }); return; }
    let alive = true;
    const size = TEXT_MODELS[family].size;
    const t = setTimeout(() => {
      setContent((c) => ({ ...c, q: cq, status: "Looking at what's in your photos…" }));
      // a download on the way shows as a bar (ModelProgress), also when the search box is emptied meanwhile
      contentSearch(cq, family, filtered).then((hits) => alive && setContent({ q: cq, hits, status: "" }),
        (e) => alive && setContent(e instanceof NeedsConsent ? { q: cq, hits: null, status: "", need: e.family }
          : { q: cq, hits: null, status: `Couldn't search photo content. ${e instanceof Error ? e.message : "Try again."}` }));
    }, size > 1e8 ? 400 : 250);
    return () => { alive = false; clearTimeout(t); };
  }, [split.content, filtered, searchable > 0, consentTick]);
  // ranked by the image model: the close matches are results, the rest "More similar photos" (search/matches.ts,
  // docs/SEARCH.md "Close matches"), shown page by page when opened
  const ranked = content.q === split.content && split.content ? content.hits : null;
  const PAGE = 200;
  const [limit, setLimit] = useState(PAGE);
  const [similarOpen, setSimilarOpen] = useState(false);
  useEffect(() => { setLimit(PAGE); setSimilarOpen(false); }, [split.content]);

  // which photos have the words in their text, and the piece that matched (shown in the photo's details)
  const [textFound, setTextFound] = useState<Map<string, string>>(new Map());
  /** The items the search finds in list, in order; close: how many of them are results (the rest are similar photos,
   *  ranked by the image model below its close matches). */
  const match = (list: Item[], withContent = true): { items: Item[]; close: number } => {
    const visible = view.n === "trash" || showBroken ? list : list.filter((i) => !i.broken);
    if (!q) return { items: visible, close: visible.length };
    return findIn(visible, parsed, facts, hay, textOf, withContent ? ranked : null);
  };
  useEffect(() => {
    if (!parsed.text) { setTextFound(new Map()); return; }
    setTextFound(textHits(items ?? [], parsed.text, textOf));
  }, [parsed.text, items, people.all]);
  // the timeline leaves archived items out; a search finds them (edit/folders.ts)
  const timelineAll = useMemo(() => match(q ? items ?? [] : theirs.length ? [...mainGrid(items ?? []), ...theirs].sort(byCapture) : mainGrid(items ?? [])), [items, q, showBroken, hay, ranked, parsed, facts, theirs]);
  // the locked folder isn't searched (its items have no place in the search words): typing a search leaves it
  const shownAll = useMemo(() => (view.n === "locked" ? { items: shown, close: shown.length } : match(shown)), [shown, q, showBroken, hay, ranked, view.n, parsed, facts]);
  // the similar photos show when opened, or at once when nothing is a close match; the results and the similar photos
  // are one list for the viewer and for selecting
  const cutAll = view.n === "timeline" ? timelineAll : shownAll;
  const similarShown = !!ranked && (similarOpen || cutAll.close === 0);
  const visibleOf = (r: { items: Item[]; close: number }) => (!ranked ? r.items : r.items.slice(0, similarShown ? r.close + limit : r.close));
  const timelineItems = useMemo(() => visibleOf(timelineAll), [timelineAll, ranked, limit, similarShown]);
  const shownItems = useMemo(() => visibleOf(shownAll), [shownAll, ranked, limit, similarShown]);
  const trashItemsShown = useMemo(() => match(trash ?? [], false).items, [trash, q, parsed, facts, hay]);
  const moreLeft = similarShown && cutAll.items.length > cutAll.close + limit;
  const showMore = () => setLimit((l) => l + PAGE);
  return { query, setQuery, searched, setSearched, q, personNames, placeWords, placeIdx, named, hay, parsed, split, content, searchable, ranked, similarOpen, setSimilarOpen, textFound, cutAll, similarShown, timelineItems, shownItems, trashItemsShown, moreLeft, showMore };
}

/** The end of a page of search results: the next page comes when it scrolls into view (or on the button). */
export function MoreResults(p: { onMore: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const more = useRef(p.onMore);
  more.current = p.onMore;
  useEffect(() => {
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) more.current(); }, { rootMargin: "600px" });
    io.observe(ref.current!);
    return () => io.disconnect();
  }, []);
  return <button ref={ref} class="btn secondary moreresults" onClick={() => more.current()}>Show more</button>;
}
