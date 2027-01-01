// The library's navigation: its pages, the sidebar and the phone's bottom bar (with More), and the viewer and the
// slideshow over a page, which browser back closes.
import { useEffect, useRef, useState } from "preact/hooks";
import { Fragment, type ComponentChildren } from "preact";
import { splitNav, currentInMore, type NavEntry } from "../navsplit";
import { Item } from "../items";
import { Icon, IconName } from "../icons";
import { restoreFocus } from "../focus";

export type View = { n: "timeline" } | { n: "favorites" } | { n: "archive" } | { n: "locked" } | { n: "albums" } | { n: "album"; id: string } | { n: "people" } | { n: "person"; key: string; cover?: string } | { n: "map" } | { n: "trash" } | { n: "trip"; key: string } | { n: "recap"; year: number } | { n: "shared"; id: string };
export type Page = View | { n: "account"; open?: string } | { n: "admin" } | { n: "duplicates" };

function NavItem(p: { icon: IconName; label: string; current: boolean; onClick: () => void; badge?: number; extra?: boolean }) {
  return (
    <button class={"navitem" + (p.extra ? " navx" : "")} aria-current={p.current ? "page" : undefined} onClick={p.onClick}>
      <span class="navicon"><Icon name={p.icon} size={22} /></span>
      <span class="navlabel">{p.label}{p.badge ? ` (${p.badge})` : ""}</span>
    </button>
  );
}

/** A place in the navigation; rank: how often people go there (navsplit.ts picks the phone's bottom bar by it). */
export interface Place extends NavEntry { icon: IconName; label: string; current: boolean; go: () => void; badge?: number; sep?: boolean }

/** The sections: the sidebar on a desktop shows all; a phone's bottom bar shows four and More, which opens a sheet
 *  with the rest (and the storage line the sidebar has). */
export function Places(p: { places: Place[]; foot?: ComponentChildren }) {
  const { more } = splitNav(p.places);
  const extra = new Set(more.map((x) => x.key));
  const [sheet, setSheet] = useState(false);
  const here = currentInMore(more);
  return (
    <>
      {p.places.map((x) => (
        <Fragment key={x.key}>
          {x.sep && <div class="navsep" />}
          <NavItem icon={x.icon} label={x.label} badge={x.badge} current={x.current} extra={extra.has(x.key)} onClick={x.go} />
        </Fragment>
      ))}
      {more.length > 0 && (
        <button class={"navitem navmore" + (here ? " here" : "")} aria-haspopup="dialog" aria-expanded={sheet} aria-label={here ? `More, now ${here.label}` : "More"} onClick={() => setSheet(true)}>
          <span class="navicon"><Icon name="more" size={22} /></span>
          <span class="navlabel">More</span>
        </button>
      )}
      {sheet && <MoreSheet places={more} foot={p.foot} onClose={() => setSheet(false)} />}
    </>
  );
}

function MoreSheet(p: { places: Place[]; foot?: ComponentChildren; onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dlg.current!.showModal();
    // a wider window has no bottom bar: the sheet goes with it
    const mq = matchMedia("(min-width: 861px)");
    const wide = () => { if (mq.matches) p.onClose(); };
    mq.addEventListener("change", wide);
    return () => { mq.removeEventListener("change", wide); setTimeout(() => { if (opener?.isConnected) restoreFocus(opener); }); };
  }, []);
  return (
    <dialog ref={dlg} class="helpdlg sheet navsheet" aria-labelledby="more-h" onCancel={(e) => { e.preventDefault(); p.onClose(); }}
      onClick={(e) => { if (e.target === dlg.current) p.onClose(); }}>
      <div class="helphead"><h2 id="more-h">More</h2><button class="iconbtn" aria-label="Close" onClick={p.onClose}><Icon name="x" /></button></div>
      <nav aria-label="More sections">
        <ul class="sheetnav">
          {p.places.map((x) => (
            <li key={x.key}>
              <button class="navitem" aria-current={x.current ? "page" : undefined} onClick={() => { p.onClose(); x.go(); }}>
                <span class="navicon"><Icon name={x.icon} size={22} /></span>
                <span class="navlabel">{x.label}</span>
                {x.badge ? <span class="navbadge" aria-label={`${x.badge} items`}>{x.badge}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      {p.foot}
    </dialog>
  );
}

/** The page shown, and the viewer (lightbox) and slideshow over it. onGo: what going to another page ends first (the
 *  selection). */
export function useLibraryNav(onGo: () => void) {
  const [page, setPage] = useState<Page>({ n: "timeline" });
  const view = page as View;
  const [lb, setLb] = useState<number | null>(null);
  // browser back closes the lightbox
  useEffect(() => {
    // back from a slideshow started in the viewer lands on the viewer's entry: the viewer stays
    const onPop = () => { setShow(null); if (!history.state?.cfLb) setLb(null); };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const openLb = (i: number) => { history.pushState({ cfLb: true }, ""); setLb(i); };
  // the slideshow (slideshow.tsx) over the page or the viewer; browser back ends it like Escape
  const [show, setShow] = useState<{ list: Item[]; start?: string; locked: boolean; fromLb: boolean } | null>(null);
  const startShow = (list: Item[], start?: string, fromLb = false) => { history.pushState({ cfShow: true }, ""); setShow({ list, start, locked: view.n === "locked", fromLb }); };
  const closeLb = () => { if (history.state?.cfLb) history.back(); else setLb(null); };
  const go = (v: Page) => { onGo(); setPage(v); requestAnimationFrame(() => document.querySelector<HTMLElement>(".pagetitle")?.focus()); };
  return { page, setPage, view, lb, setLb, openLb, closeLb, show, setShow, startShow, go };
}
