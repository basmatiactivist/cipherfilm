// The memories at the top of the timeline: one row of large cards that scrolls sideways (row.ts puts them in order).
// On this day opens that year's photos in the viewer, a custom review and a year recap play as a story, a trip opens
// its page. Each card is a cover photo with its label on a soft gradient. Nothing here is new data: the cards are the
// existing memories, reviews, trips and recaps, all worked out in this browser.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Item } from "../items";
import { Tile } from "../grid";
import { Icon } from "../icons";
import type { Memory } from "./memories";
import { composeRow, tripCover, yearCards, type RowEntry, type YearCard } from "./row";
import { recapYears } from "./recap";
import { tripDates, whereText, type Trip } from "./trips";
import { isDue, type Review, type ReviewDoc } from "./custom";
import { ordered, whenText } from "./reviewsui";

const fmtDate = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" });
const monthFmt = new Intl.DateTimeFormat("en", { month: "long" });
const monthYearFmt = new Intl.DateTimeFormat("en", { month: "long", year: "numeric" });
export const yearsAgo = (n: number) => (n === 1 ? "1 year ago" : `${n} years ago`);
const items = (k: number) => (k === 1 ? "1 item" : `${k.toLocaleString("en")} items`);

type ReviewCard = { key: string; due: boolean; r: Review; cover?: Item; when: string };
type Entry = RowEntry<Memory<Item>, ReviewCard, Trip<Item>, YearCard<Item>>;
interface Shown { cover?: Item; label: string; sub: string; name: string; more?: string }

function shown(e: Entry): Shown {
  switch (e.kind) {
    case "memory": {
      const m = e.v, date = fmtDate.format(m.date);
      return { cover: m.cover, label: yearsAgo(m.yearsAgo), sub: date, name: `${yearsAgo(m.yearsAgo)} ${date}, ${items(m.total)}`, more: items(m.total) };
    }
    case "review":
      return { cover: e.v.cover, label: e.v.r.name, sub: e.v.when, name: `${e.v.r.name} ${e.v.when}, ${{ day: "daily", week: "weekly", month: "monthly" }[e.v.r.every]}`, more: { day: "daily", week: "weekly", month: "monthly" }[e.v.r.every] };
    case "trip": {
      const t = e.v, where = whereText(t.where) || "Trip";
      const when = tripDates(t.start, t.end, (ts) => monthFmt.format(ts), (ts) => monthYearFmt.format(ts));
      return { cover: tripCover(t.items), label: where, sub: when, name: `${where} ${when}, ${items(t.items.length)}`, more: items(t.items.length) };
    }
    case "year":
      return { cover: e.v.cover, label: `${e.v.year} in review`, sub: items(e.v.count), name: `${e.v.year} in review ${items(e.v.count)}` };
  }
}

export function MemoryRow(p: {
  memories: Memory<Item>[]; reviews: { doc: ReviewDoc; byId: Map<string, Item> } | null; trips: Trip<Item>[] | null; items: Item[] | null;
  onMemory: (m: Memory<Item>) => void; onReview: (r: Review) => void; onTrip: (key: string) => void; onYear: (year: number) => void;
}) {
  const years = useMemo(() => (p.items ? yearCards(p.items, recapYears(p.items)) : []), [p.items]);
  const reviews = useMemo<ReviewCard[]>(() => {
    if (!p.reviews) return [];
    const { doc, byId } = p.reviews, now = new Date();
    return ordered(doc, now).map((r) => ({
      key: r.id, r, due: isDue(r, doc, now), when: whenText(r, doc, now),
      cover: (doc.shown[r.id]?.now ?? []).map((id) => byId.get(id)).find((i) => i && !i.broken && i.has_thumb),
    }));
  }, [p.reviews?.doc, p.reviews?.byId]);
  const row = useMemo(() => composeRow({ memories: p.memories, reviews, trips: p.trips, years }), [p.memories, reviews, p.trips, years]);
  const list = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = () => {
    const el = list.current;
    if (!el) return;
    const s = { start: el.scrollLeft > 4, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 };
    setEdges((o) => (o.start === s.start && o.end === s.end ? o : s));
  };
  useLayoutEffect(measure, [row.length]);
  useEffect(() => { addEventListener("resize", measure); return () => removeEventListener("resize", measure); }, []);
  if (!row.length) return null;
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const page = (dir: 1 | -1) => { const el = list.current!; el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: reduced() ? "auto" : "smooth" }); };
  const open = (e: Entry) => {
    if (e.kind === "memory") p.onMemory(e.v);
    else if (e.kind === "review") p.onReview(e.v.r);
    else if (e.kind === "trip") p.onTrip(e.v.key);
    else p.onYear(e.v.year);
  };
  // the arrow keys move between the cards (Tab leaves the row); Home and End go to the first and last
  const keys = (e: KeyboardEvent) => {
    const btns = [...list.current!.querySelectorAll<HTMLButtonElement>(".hlcard")];
    const at = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : -2;
    if (to === -2) return;
    e.preventDefault();
    const b = btns[Math.max(0, Math.min(btns.length - 1, to))];
    b.focus({ preventScroll: true });
    b.scrollIntoView({ inline: "nearest", block: "nearest", behavior: reduced() ? "auto" : "smooth" });
  };
  return (
    <section class="memories" aria-labelledby="memhead">
      <h2 class="sr" id="memhead">Memories</h2>
      <div class="hlwrap">
        {/* for the mouse: the cards themselves are reached with Tab and the arrow keys */}
        {edges.start && <button class="hlscroll prev" tabIndex={-1} aria-hidden="true" onClick={() => page(-1)}><Icon name="back" size={20} /></button>}
        <ul class="hlrow" ref={list} aria-labelledby="memhead" onScroll={measure} onKeyDown={keys}>
          {row.map((e) => {
            const s = shown(e);
            return (
              <li key={e.key}>
                <button class={"hlcard" + (e.kind === "review" && e.v.due ? " due" : "")} onClick={() => open(e)} title={s.name}>
                  {/* the name comes from the label and line below it, exactly as shown; the cover adds nothing to it */}
                  <span class="hlcover" aria-hidden="true">{s.cover ? <Tile plain item={s.cover} selectMode={false} selected={false} onOpen={() => {}} onToggle={() => {}} /> : <span class="memblank"><Icon name="photos" size={28} /></span>}</span>
                  <span class="hltext">
                    <span class="hllabel" dir="auto">{s.label}</span>
                    <span class="hlsub">{s.sub}</span>{s.more && <span class="sr">, {s.more}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {edges.end && <button class="hlscroll next" tabIndex={-1} aria-hidden="true" onClick={() => page(1)}><Icon name="next" size={20} /></button>}
      </div>
    </section>
  );
}
