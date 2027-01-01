import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { toggleGroup } from "./select";
import { Fragment, type ComponentChildren } from "preact";
import { splitNav, currentInMore, type NavEntry } from "./navsplit";
import { useMapOn } from "./map/consent";
import { byCapture, Cancelled, discardUpload, forgetUnfinished, Item, SignedOut, loadItems, loadTrash, moveToFolder, purgeTrash, restoreItems, setFavorite, trashItems, unfinishedUploads, uploadFile, type UploadLink } from "./items";
import { archived, holdsLocked, mainGrid, splitLocked, type Folder } from "./edit/folders";
import { LIMITS, refusal, type CreateKind } from "./edit/create";
import { LockedGate } from "./lockedgate";
import { clearPlayer } from "./player";
import { ApiError } from "./api";
import { mem } from "./state";
import { uploadQueue } from "./upqueue";
import { livePairs } from "./motion/web";
import { parse, removeChip, localDay } from "./search/parse";
import { chipLabel, textHits } from "./search/combined";
import { buildFacts, buildHay, findIn } from "./search/find";
import { contentSearch, textOf, vectorCount } from "./search/content";
import { agreeModels, askedLater, askLater, NeedsConsent, useModelConsent } from "./search/consent";
import { ModelConsent, ModelProgress } from "./search/consentui";
import { FAMILY as family, TEXT_MODELS, type Family, type Hit } from "./search/rank";
import { downloadItems, downloadOriginal } from "./downloads";
import { dropStored, forgetLocked, prefetchThumbs } from "./cache";
import { Album, addToAlbum, createAlbum, deleteAlbum, loadAlbums, removeFromAlbum, renameAlbum } from "./albums";
import { DRAG_TYPE, Mods, Timeline, Tile } from "./grid";
import { ContextMenu, MenuItem, MoreActions } from "./ctxmenu";
import { ShortcutsHelp } from "./shortcuts";
import { ReportDialog } from "./reportdialog";
import { Field, KeepButton, Submit, fmtGB, useAction } from "./components";
import { Icon, IconName, Logo } from "./icons";
import { checkSession, loadUsage } from "./auth";
import { hasIndex, loadPeople, refreshIndex, searchFiltered, usePeople } from "./people/people";
import { coalesce, startLive } from "./live";
import { dismissNotice, loadNotices, noticeAction, type Notice } from "./notices";
import { alertNotices } from "./noticeAlerts";
import { NoticesButton } from "./noticesui";
import { lazy } from "./lazy";
import { Loading } from "./loader";
import { findMemories, todayKey, type Memory } from "./memories/memories";
import { useMemoriesOn } from "./memories/setting";
import { MemoryRow } from "./memories/ui";
import { loadReviews, useReviews, watched } from "./memories/reviews";
import { ReviewsDialog } from "./memories/reviewsui";
import { periodOf, pickReview, replayed, seedOf, type Review } from "./memories/custom";
import { RecapPage, TripCards, TripHeader, tripTitle, useTrips, type RecapPerson } from "./memories/auto";
import { AddDialog, addTargets, addToShared, Invitations, shareAlbumNow, SharedAlbum, SharedWithMe, SigKeyWarning, sharingOn, useShares } from "./share/ui";
import { KeyRenewing, loadShareItems, upkeep, type Share } from "./shares";
import { catchUpPartner, hookPartner, onPartnerSaved, ownPartnerShare, partnerSharesWithMe } from "./partner";
import { onPartnerTimeline, partnerInTimeline } from "./share/partnertimeline";
import { keepable, saveToLibrary } from "./share/keep";
import { loadContacts } from "./contacts";
import { loadStanding, standingNow } from "./share/safety";
import { reloadComments } from "./comments";
import { restoreFocus } from "./focus";

// Loaded when first shown; the lightbox is fetched ahead once the grid is up, so the first photo opens at once.
const Lightbox = lazy(() => import("./lightbox").then((m) => m.Lightbox), () => <div class="lightbox lbwait"><Loading stage label="Opening the viewer…" /></div>);
const PeopleList = lazy(() => import("./people/ui").then((m) => m.PeopleList));
const PersonHeader = lazy(() => import("./people/ui").then((m) => m.PersonHeader), () => null);
// the map (MapLibre, a few hundred KB) loads only when the tab is opened
const MapPage = lazy(() => import("./map/ui").then((m) => m.MapPage));
const Account = lazy(() => import("./screens").then((m) => m.Account));
const Admin = lazy(() => import("./screens").then((m) => m.Admin));
const Story = lazy(() => import("./memories/storyplayer").then((m) => m.Story), () => <div class="lightbox lbwait"><Loading stage label="Opening…" /></div>);
const Slideshow = lazy(() => import("./slideshow").then((m) => m.Slideshow), () => <div class="lightbox lbwait"><Loading stage label="Opening the slideshow…" /></div>);
const ReviewStory = lazy(() => import("./memories/storyplayer").then((m) => m.ReviewStory), () => <div class="lightbox lbwait"><Loading stage label="Opening…" /></div>);
const Duplicates = lazy(() => import("./cleanup/ui").then((m) => m.Duplicates));
const Creator = lazy(() => import("./edit/creator").then((m) => m.Creator), () => <div class="lightbox lbwait"><Loading stage label="Opening…" /></div>);
// share links (docs/SHARING.md section 4): the owner's dialog, for an album or the selection
// the one Share dialog: an album not shared yet (invite people, or links), or photos (a shared album, or a link)
const ShareAlbumDialog = lazy(() => import("./share/sharedlg").then((m) => m.ShareAlbumDialog), () => null);
const SharePhotosDialog = lazy(() => import("./share/sharedlg").then((m) => m.SharePhotosDialog), () => null);

/** after: what happens once the file is in the library (an upload into a shared album adds it there; share/ui.tsx) */
interface Job { key: number; owner: string; name: string; file: File; done: number; total: number; state: "queued" | "working" | "done" | "error"; error?: string; retryable?: boolean; stop: { cancelled: boolean }; after?: (id: string) => Promise<void>;
  /** a Live Photo (docs/MOTION.md): the photo's job uploads the MOV of the job `pair` with it; that job waits and is
   *  marked done with it, or uploads on its own if that failed */
  pair?: Job; pairedTo?: number }
type View = { n: "timeline" } | { n: "favorites" } | { n: "archive" } | { n: "locked" } | { n: "albums" } | { n: "album"; id: string } | { n: "people" } | { n: "person"; key: string; cover?: string } | { n: "map" } | { n: "trash" } | { n: "trip"; key: string } | { n: "recap"; year: number } | { n: "shared"; id: string };
type Page = View | { n: "account"; open?: string } | { n: "admin" } | { n: "duplicates" };

const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
const isMedia = (f: File) => f.type.startsWith("image/") || f.type.startsWith("video/") || /\.(heic|heif)$/i.test(f.name);
const readDragIds = (e: DragEvent): string[] => {
  try {
    const v: unknown = JSON.parse(e.dataTransfer?.getData(DRAG_TYPE) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{32}$/.test(x)) : [];
  } catch { return []; }
};

function NavItem(p: { icon: IconName; label: string; current: boolean; onClick: () => void; badge?: number; extra?: boolean }) {
  return (
    <button class={"navitem" + (p.extra ? " navx" : "")} aria-current={p.current ? "page" : undefined} onClick={p.onClick}>
      <span class="navicon"><Icon name={p.icon} size={22} /></span>
      <span class="navlabel">{p.label}{p.badge ? ` (${p.badge})` : ""}</span>
    </button>
  );
}

/** A place in the navigation; rank: how often people go there (navsplit.ts picks the phone's bottom bar by it). */
interface Place extends NavEntry { icon: IconName; label: string; current: boolean; go: () => void; badge?: number; sep?: boolean }

/** The sections: the sidebar on a desktop shows all; a phone's bottom bar shows four and More, which opens a sheet
 *  with the rest (and the storage line the sidebar has). */
function Places(p: { places: Place[]; foot?: ComponentChildren }) {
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

export function Library(props: { email: string; admin: boolean; onSignOut: () => void; onLock: () => void }) {
  // everything the server lists, decrypted; split at once (edit/folders.ts): `items` is all that any view outside the
  // locked folder may show, the locked folder's items are read only by that folder, after its check
  const [allItems, setItems] = useState<Item[] | null>(null);
  const folders = useMemo(() => (allItems ? splitLocked(allItems) : null), [allItems]);
  const items = folders?.open ?? null;
  // the locked folder is open only after its check (lockedgate.tsx), and closes when it is left
  const [lockedOpen, setLockedOpen] = useState(false);
  const [albums, setAlbums] = useState<Album[]>([]);
  const [albumsLoaded, setAlbumsLoaded] = useState(false);
  // shared albums (shares.ts): the owner's own (one per album, the same id) and those others share with this account
  const { shares, reload: reloadShares } = useShares();
  const ownShare = (id: string): Share | undefined => shares?.find((x) => x.id === id && x.state === "owner" && !x.problem);
  const [page, setPage] = useState<Page>({ n: "timeline" });
  const view = page as View;
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picker, setPicker] = useState(false);
  const [lb, setLb] = useState<number | null>(null);
  const [trashAll, setTrash] = useState<Item[] | null>(null);
  // the trash never shows locked items (an app that doesn't know the locked folder may have trashed one); the locked
  // folder lists them apart
  const trashSplit = useMemo(() => (trashAll ? splitLocked(trashAll) : null), [trashAll]);
  const trash = trashSplit?.open ?? null;
  const [retention, setRetention] = useState(30);
  const [confirmPurge, setConfirmPurge] = useState<"selected" | "all" | null>(null);
  const [confirmLockedPurge, setConfirmLockedPurge] = useState(false); // locked items found in the trash
  const [note, setNote] = useState<{ text: string; undo?: () => void } | null>(null);
  const [query, setQuery] = useState("");
  const [showBroken, setShowBroken] = useState(false);
  const [announce, setAnnounce] = useState("");
  const avatarBtn = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [adminSection, setAdminSection] = useState<"users" | "reports" | "storage" | "defaults" | "server" | "activity" | "sso">("users");
  const [ctx, setCtx] = useState<{ x: number; y: number; kind: "item" | "album"; id: string } | null>(null);
  const [help, setHelp] = useState(false);
  const [report, setReport] = useState(false);
  const lastSel = useRef<string | null>(null);
  const gPending = useRef(0);
  const [fileDrag, setFileDrag] = useState(false);
  const [tileDrag, setTileDrag] = useState(false);
  const tileDragging = useRef(false); // read by drop handlers, which may run before a state update has rendered
  const [usage, setUsage] = useState<{ used_bytes: number; quota_bytes: number; unlimited: boolean } | null>(null);
  const lastRefresh = useRef(0);
  const nextKey = useRef(1);
  const input = useRef<HTMLInputElement>(null);
  // the full search hint doesn't fit on a phone and would be cut mid-word
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 600px)").matches);
  useEffect(() => { const m = matchMedia("(max-width: 600px)"); const f = () => setNarrow(m.matches); m.addEventListener("change", f); return () => m.removeEventListener("change", f); }, []);

  const refreshItems = () => loadItems().then((r) => { setItems(r.items); setError(""); prefetchThumbs(r.items); }, (e) => setError(msg(e)));
  const refreshAlbums = () => loadAlbums().then(setAlbums, (e) => setError(msg(e))).finally(() => setAlbumsLoaded(true));
  const refreshTrash = () => loadTrash().then((r) => { setTrash(r.items); setRetention(r.retentionDays); }, (e) => setError(msg(e)));
  const refreshUsage = () => loadUsage().then(setUsage, () => {});
  // a new sign-in elsewhere, or an admin turning off two-step sign-in (notices.ts): listed under the bell in the top bar
  // (noticesui.tsx) until removed (a sign-in notice on every device, a two-step or recovery key change only here)
  const [notices, setNotices] = useState<Notice[]>([]);
  const dismissed = useRef(new Set<number>());
  // and, while this tab is hidden, as the browser's notifications if turned on (noticeAlerts.ts)
  const refreshNotices = () => (loadNotices(dismissed.current).then((l) => {
    setNotices(l);
    alertNotices(l, (n) => openNotice(n));
  }, () => {}));
  useEffect(() => { refreshNotices(); }, []);
  // a sharing notice opens Albums (with the invitations), the others the part of Account they name
  const openNotice = (n: Notice) => { const a = noticeAction(n).open; if (a === "albums") { void reloadShares(); go({ n: "albums" }); } else go({ n: "account", open: a }); };
  const dismiss = (n: Notice) => {
    dismissed.current.add(n.id);
    setNotices((l) => l.filter((x) => x.id !== n.id));
    dismissNotice(n.id).catch(() => {}); // sent again at the next load if it didn't arrive (loadNotices)
  };
  const dismissAll = () => { for (const n of notices) dismiss(n); };
  useEffect(() => { refreshItems(); refreshAlbums(); refreshTrash(); refreshUsage(); }, []);
  // while the map is on: videos uploaded before their location was read get it now (map/relocate.ts, loaded only then)
  const mapIsOn = useMapOn();
  useEffect(() => {
    if (!mapIsOn || !items?.length) return;
    import("./map/relocate").then((m) => m.relocateVideos(items)).then((n) => { if (n) refreshItems(); }, () => {});
  }, [mapIsOn, !!items]);
  // what other devices change shows here within a second or two (live.ts): only the lists that changed load again
  useEffect(() => {
    const sync = coalesce(async (what) => {
      const jobs: Promise<unknown>[] = [];
      // while this tab uploads, it loads the list itself every few seconds (runJob) and once all are done
      if (what.has("items") && !jobsRef.current.some((j) => j.state === "working" || j.state === "queued")) jobs.push(refreshItems());
      if (what.has("trash")) jobs.push(refreshTrash());
      if (what.has("items") || what.has("trash")) jobs.push(refreshUsage());
      if (what.has("albums")) jobs.push(refreshAlbums());
      if (what.has("people")) jobs.push(loadPeople().catch(() => {}));
      if (what.has("reviews")) jobs.push(loadReviews().catch(() => {}));
      if (what.has("index")) jobs.push(refreshIndex(true).catch(() => {}));
      if (what.has("notices")) jobs.push(refreshNotices());
      // a pin changed on another device (contacts) changes how the shares check out
      if (what.has("contacts")) jobs.push(loadContacts(true).catch(() => {}).then(() => reloadShares()));
      else if (what.has("shares")) jobs.push(reloadShares());
      // blocks, changed on another device (safety.ts)
      if ((what.has("shares") || what.has("comments")) && standingNow()) jobs.push(loadStanding().catch(() => {}));
      // comments and hearts in shared albums (comments.ts), also after a block (the server sends "comments" then)
      if (what.has("comments") || what.has("shares") || what.has("contacts")) jobs.push(Promise.all(jobs).then(() => reloadComments()).catch(() => {}));
      await Promise.all(jobs);
    });
    const stop = startLive({ onChange: (what) => sync.ping(what), probe: checkSession }); // the same account and session, or back to sign-in
    return () => { stop(); sync.stop(); };
  }, []);
  // once the grid has its first thumbnails, the lightbox's code comes ahead of the first click
  useEffect(() => { if (items) { const t = setTimeout(() => Lightbox.preload().catch(() => {}), 1500); return () => clearTimeout(t); } }, [!!items]);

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

  const album = view.n === "album" ? albums.find((a) => a.id === view.id) : undefined;
  const sharedNow = view.n === "shared" ? shares?.find((x) => x.id === view.id) : undefined;
  // an own album that is shared opens as the shared album (its photos and the members' together)
  useEffect(() => { if (view.n === "album" && ownShare(view.id)) setPage({ n: "shared", id: view.id }); }, [view, shares]);
  // upkeep once the library, the albums and the shares are in (shares.ts upkeep): new keys due, shared copies of the
  // details behind, photos an older app put into a shared album
  const upkept = useRef(false);
  useEffect(() => {
    if (upkept.current || !items || !albumsLoaded || !shares?.length) return;
    upkept.current = true;
    upkeep(items, albums).then((r) => { if (r.rotations.length) setError(`“${r.rotations[0].share.name}” still needs its new key: ${r.rotations[0].error}`); }, () => {});
  }, [items, albumsLoaded, shares]);
  // the people the Android app found in the library (not the trash): grouped in a worker, kept current
  const live = useMemo(() => new Set((items ?? []).filter((i) => !i.broken).map((i) => i.id)), [items]);
  const byId = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items]);
  const people = usePeople(live);
  // partner sharing (partner.ts, docs/SHARING.md §19): this account's shared library is kept in step by the unlocked
  // session: after the upkeep, again when the library, the shares, the face groups or the settings change (debounced)
  const [partnerRev, setPartnerRev] = useState(0);
  useEffect(() => { hookPartner(); return onPartnerSaved(() => setPartnerRev((n) => n + 1)); }, []);
  useEffect(() => {
    if (!allItems || !shares || !ownPartnerShare(shares) || !albumsLoaded) return;
    const t = setTimeout(() => { void catchUpPartner(allItems, { all: people.all, ready: people.ready }); }, 2000);
    return () => clearTimeout(t);
  }, [allItems, shares, people.all, people.ready, partnerRev, albumsLoaded]);
  // the libraries others share with this account, in the timeline when chosen (share/partnertimeline.ts)
  const [partnerOn, setPartnerOn] = useState(partnerInTimeline);
  useEffect(() => onPartnerTimeline(() => setPartnerOn(partnerInTimeline())), []);
  const [theirs, setTheirs] = useState<Item[]>([]);
  const theirIds = useMemo(() => new Set(theirs.map((i) => i.id)), [theirs]);
  useEffect(() => {
    const list = partnerOn ? partnerSharesWithMe(shares).filter((x) => x.state === "joined" && !x.problem) : [];
    if (!list.length) { setTheirs([]); return; }
    let alive = true;
    Promise.all(list.map((sh) => loadShareItems(sh).then((xs) => xs.filter((x) => !x.broken).map((x) => ({ ...x, theirs: sh.owner.email })), () => [] as Item[])))
      .then((parts) => { if (alive) setTheirs(parts.flat()); });
    return () => { alive = false; };
  }, [partnerOn, shares]);
  // an unnamed group's key can change when the faces are grouped again: then it is found by its cover face
  const person = view.n === "person" ? people.all.find((g) => g.key === view.key) ?? people.all.find((g) => !!view.cover && g.faces.includes(view.cover)) : undefined;
  // trips and year recaps (memories/auto.tsx), with "On this day" under the Memories setting: worked out in this
  // browser, the place file loaded once Albums or a recap is opened
  const memOn = useMemoriesOn();
  const [tripsWanted, setTripsWanted] = useState(false);
  // a year's story (memories/storyplayer.tsx), over the page it was opened from; closed when the page changes
  const [story, setStory] = useState<number | null>(null);
  useEffect(() => setStory(null), [page]);
  useEffect(() => { if (view.n === "albums" || view.n === "trip" || view.n === "recap" || story !== null) setTripsWanted(true); }, [view.n, story]);
  // the newest trips are cards in the memories row too: the place file is read a moment after the timeline is shown
  const hasItems = !!items?.length;
  useEffect(() => {
    if (tripsWanted || !memOn || view.n !== "timeline" || !hasItems) return;
    const t = setTimeout(() => setTripsWanted(true), 1500);
    return () => clearTimeout(t);
  }, [tripsWanted, memOn, view.n, hasItems]);
  const trips = useTrips(items, memOn && tripsWanted);
  const trip = view.n === "trip" ? trips?.find((t) => t.key === view.key) : undefined;
  const recapPeople = useMemo<RecapPerson[]>(() => people.all.filter((g) => g.person?.name && !g.person.hidden).map((g) => ({ key: g.key, name: g.person!.name, items: g.items, cover: g.cover })), [people.all]);
  const shown = useMemo(() => {
    if (view.n === "trash") return trash ?? [];
    if (!items) return [];
    if (view.n === "favorites") return items.filter((i) => i.favorite);
    if (view.n === "archive") return archived(items);
    if (view.n === "locked") return lockedOpen && folders ? folders.locked : [];
    if (view.n === "person") { const ids = new Set(person?.items ?? []); return items.filter((i) => ids.has(i.id)); }
    if (view.n === "trip") return trip?.items ?? [];
    if (view.n === "recap") return [];
    if (!album) return items;
    const ids = new Set(album.itemIds);
    return items.filter((i) => ids.has(i.id));
  }, [items, album, person, trip, trash, view.n, lockedOpen, folders]);

  const patch = (key: number, p: Partial<Job>) => setJobs((js) => js.map((j) => (j.key === key ? { ...j, ...p } : j)));
  // Several files at once: a single stream is limited by round trips, not by bandwidth or CPU.
  const FILES_IN_FLIGHT = 3;
  const runJob = async (j: Job) => {
    if (mem.me?.user.id !== j.owner) { patch(j.key, { state: "error", error: new SignedOut().message, retryable: false }); return; }
    patch(j.key, { state: "working", error: undefined });
    try {
      // progress at most 4 times a second: each update renders the upload list
      let shown = 0;
      const pair = j.pair && !j.pair.stop.cancelled ? j.pair : undefined;
      const link: UploadLink = { pair: pair?.file };
      if (pair) patch(pair.key, { state: "working" });
      let id: string;
      try {
        id = await uploadFile(j.file, (done, total) => { const now = Date.now(); if (now - shown >= 250 || done >= total) { shown = now; patch(j.key, { done, total }); } }, j.stop, link);
      } catch (e) {
        // the photo didn't go up: its MOV waits for it (Try again takes both), unless the photo was cancelled
        if (pair) { patch(pair.key, { state: "queued" }); if (e instanceof Cancelled) pump([{ ...pair, pairedTo: undefined }]); }
        throw e;
      }
      // the MOV went up with its photo, or goes up on its own now, as an ordinary video
      if (pair && link.pairDone) patch(pair.key, { state: "done", done: pair.file.size, total: pair.file.size });
      else if (pair) { patch(pair.key, { state: "queued" }); pump([{ ...pair, pairedTo: undefined }]); }
      patch(j.key, { state: "done", done: j.file.size, total: j.file.size });
      if (j.after) await j.after(id).catch((e) => setError(msg(e))); // in the library either way
      // reloading the whole list after every file would grow quadratically on a big import: at most every 5 seconds
      if (Date.now() - lastRefresh.current > 5000) { lastRefresh.current = Date.now(); await refreshItems(); refreshUsage(); }
    } catch (e) {
      if (e instanceof Cancelled) { discardUpload(j.file, j.owner); return; }
      // a network failure (or the phone pausing the page) is worth retrying by itself; a full quota is not
      const retryable = !(e instanceof SignedOut) && (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 408 || e.status === 429);
      patch(j.key, { state: "error", error: msg(e), retryable });
    }
  };
  // bound to the account signed in when the library opened; closed when it leaves the screen (sign-out, lock), so a
  // file still waiting never starts under the next session in this tab
  const queue = useRef<ReturnType<typeof uploadQueue<Job>> | null>(null);
  queue.current ??= uploadQueue<Job>(mem.me!.user.id, FILES_IN_FLIGHT, runJob, async () => { lastRefresh.current = Date.now(); await refreshItems(); refreshUsage(); });
  useEffect(() => () => queue.current!.close(), []);
  const pump = (list: Job[]) => queue.current!.push(list);
  /** Stops a file (at its next part), throws away what it sent, and drops it from the list. */
  const cancel = (keys: number[]) => {
    const drop = new Set(keys);
    for (const j of jobsRef.current) if (drop.has(j.key)) {
      j.stop.cancelled = true;
      if (j.state === "error") discardUpload(j.file, j.owner);
      // a photo's waiting Live Photo MOV goes up on its own then
      if (j.state !== "working" && j.pair && !drop.has(j.pair.key)) pump([{ ...j.pair, pairedTo: undefined }]);
    }
    setJobs((js) => js.filter((j) => !drop.has(j.key)));
  };
  const add = (files: FileList | File[], after?: (id: string) => Promise<void>) => {
    const fresh: Job[] = Array.from(files).map((file) => ({ key: nextKey.current++, owner: mem.me!.user.id, name: file.name, file, done: 0, total: file.size || 1, state: "queued", stop: { cancelled: false }, after }));
    setJobs((js) => [...js, ...fresh]);
    // Live Photos chosen together go up as one (docs/MOTION.md): each MOV with its photo; reading what pairs them takes
    // a moment, only for batches with both HEIC/JPEG photos and MOVs
    livePairs(fresh.map((j) => j.file)).then((pairs) => {
      for (const [p, v] of pairs) { fresh[p].pair = fresh[v]; fresh[v].pairedTo = fresh[p].key; }
      if (pairs.length) setJobs((js) => js.map((j) => fresh.find((x) => x.key === j.key) ?? j));
      pump(fresh.filter((j) => j.pairedTo === undefined));
    }, () => pump(fresh));
  };

  const toggleOne = (id: string) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  // click toggles in select mode; shift-click selects a range; ctrl/cmd-click adds one and starts select mode
  const pick = (id: string, m?: Mods) => {
    if (theirIds.has(id)) return; // a partner's photo in the timeline: only opened, never selected (partner.ts)
    const list = listed().filter((i) => !i.theirs).map((i) => i.id);
    setSelectMode(true);
    if (m?.range && lastSel.current && list.includes(lastSel.current) && list.includes(id)) {
      const a = list.indexOf(lastSel.current), b = list.indexOf(id);
      setSelected((s) => { const n = new Set(s); for (const x of list.slice(Math.min(a, b), Math.max(a, b) + 1)) n.add(x); return n; });
    } else if (selected.size === 1 && selected.has(id)) {
      // the last one deselected: select mode ends, as it began with the first one
      setSelected(new Set()); setSelectMode(false); setPicker(false); setConfirmPurge(null);
    } else toggleOne(id);
    lastSel.current = id;
  };
  /** A day's heading check: the whole day, or none of it when all of it was selected. */
  const pickDay = (ids: string[]) => {
    const next = toggleGroup(selected, ids.filter((id) => !theirIds.has(id)));
    setSelected(next);
    setSelectMode(next.size > 0 || selectMode);
    if (!next.size) { setSelectMode(false); setPicker(false); setConfirmPurge(null); }
    lastSel.current = ids[ids.length - 1] ?? lastSel.current;
  };
  const rangeFrom = () => lastSel.current;
  const endSelect = () => { setSelectMode(false); setSelected(new Set()); setPicker(false); setConfirmPurge(null); };
  const go = (v: Page) => { endSelect(); setPage(v); requestAnimationFrame(() => document.querySelector<HTMLElement>(".pagetitle")?.focus()); };
  const openPerson = (key: string) => { const g = people.all.find((x) => x.key === key); go({ n: "person", key, cover: g?.cover?.key }); };

  const pickedItems = () => shown.filter((i) => selected.has(i.id));
  // the locked folder closes when it is left, and when this tab is hidden: its pictures (and a video's decrypted parts)
  // leave memory, and the next visit asks for the password again; a collage or animation being made from its photos
  // closes with it
  const closeLocked = () => {
    setLockedOpen(false); forgetLocked(); clearPlayer(); setLb(null); setShow(null);
    setCreating((c) => (c && holdsLocked(c.items) ? null : c)); setCreateMenu(null);
  };
  useEffect(() => { if (page.n !== "locked" && lockedOpen) closeLocked(); }, [page.n]);
  useEffect(() => {
    if (!lockedOpen) return;
    const hide = () => { if (document.visibilityState === "hidden") closeLocked(); };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [lockedOpen]);
  useEffect(() => () => forgetLocked(), []);
  const guard = async (fn: () => Promise<void>) => { setError(""); setNote(null); try { await fn(); } catch (e) { setError(msg(e)); } };
  const moveToTrash = (ids: string[]) => guard(async () => { await trashItems(ids); await Promise.all([refreshItems(), refreshAlbums(), refreshTrash()]); endSelect(); setNote({ text: `${ids.length} moved to the trash. Restore within ${retention} days.`, undo: () => { restore(ids); } }); });
  const restore = (ids: string[]) => guard(async () => { await restoreItems(ids); await Promise.all([refreshItems(), refreshAlbums(), refreshTrash()]); endSelect(); setNote({ text: `${ids.length} restored.` }); });
  const purge = (ids: string[]) => guard(async () => { await purgeTrash(ids); await refreshTrash(); await refreshItems(); refreshUsage(); endSelect(); setConfirmPurge(null); });
  // archive and locked folder (edit/folders.ts): the folder is written into each item's encrypted metadata
  const hiddenIds = useMemo(() => new Set([...(folders?.locked ?? []), ...(trashSplit?.locked ?? [])].map((i) => i.id)), [folders, trashSplit]);
  const allById = useMemo(() => new Map((allItems ?? []).map((i) => [i.id, i])), [allItems]);
  const [moving, setMoving] = useState("");
  // the selection bar's further actions (archive, locked folder): a menu, so the bar stays one row on a phone
  const [selMore, setSelMore] = useState<{ x: number; y: number } | null>(null);
  // a collage or animation from the selection (edit/creator.tsx): only photos that qualify, never from the trash
  const [creating, setCreating] = useState<{ kind: CreateKind; items: Item[] } | null>(null);
  const [createMenu, setCreateMenu] = useState<{ x: number; y: number } | null>(null);
  const startCreate = (kind: CreateKind) => {
    const list = pickedItems();
    const why = refusal(list, kind);
    const { min, max } = LIMITS[kind];
    if (why === "unusable") setNote({ text: `Only photos can go into ${kind === "collage" ? "a collage" : "an animation"}. Videos, and items that couldn't be verified, can't.` });
    else if (why) setNote({ text: `Choose ${min} to ${max} photos for ${kind === "collage" ? "a collage" : "an animation"}.` });
    else setCreating({ kind, items: list });
  };
  const createItems: MenuItem[] = [
    { label: "Make a collage…", icon: "collage", run: () => startCreate("collage") },
    { label: "Make an animation…", icon: "video", run: () => startCreate("animation") },
  ];
  const move = (ids: string[], to: Folder, undo = true) => guard(async () => {
    const list = ids.map((id) => allById.get(id)).filter((i): i is Item => !!i);
    if (!list.length) return;
    const from = new Map(list.map((i) => [i.id, (i.meta?.locked ? "locked" : i.meta?.archived ? "archive" : "library") as Folder]));
    setMoving(to === "locked" ? "Moving to the locked folder…" : to === "archive" ? "Archiving…" : "Moving…");
    try {
      const { moved, failed, notOwned } = await moveToFolder(list, to);
      // nothing of an item that went into the locked folder stays in this tab's caches
      if (to === "locked") await dropStored(list.filter((i) => moved.includes(i.id)));
      await refreshItems();
      endSelect(); setConfirmPurge(null);
      const n = moved.length, one = n === 1;
      const text = to === "archive" ? (one ? "Archived." : `${n} archived.`)
        : to === "locked" ? (one ? "Moved to the locked folder." : `${n} moved to the locked folder.`)
        : [...from.values()].includes("locked") ? (one ? "Moved out of the locked folder." : `${n} moved out of the locked folder.`)
        : (one ? "Back in the timeline." : `${n} back in the timeline.`);
      const more = (failed ? ` ${failed === 1 ? "1 item couldn't" : `${failed} items couldn't`} be moved; try again.` : "")
        + (notOwned ? ` ${notOwned === 1 ? "1 item wasn't" : `${notOwned} items weren't`} moved: this browser can't confirm that you added ${notOwned === 1 ? "it" : "them"}. Move ${notOwned === 1 ? "it" : "them"} on the device that uploaded ${notOwned === 1 ? "it" : "them"}.` : "");
      // undo puts each back where it was; nothing goes back into the locked folder without its check
      const back = (f: Folder) => moved.filter((id) => from.get(id) === f);
      setNote({ text: text + more, undo: undo && n && to !== "locked" && ![...from.values()].includes("locked") ? () => { for (const f of ["library", "archive"] as Folder[]) if (back(f).length) move(back(f), f, false); } : undefined });
    } finally { setMoving(""); }
  });
  /** Deletes items of the locked folder for good (the trash never shows them): to the trash and out of it at once. */
  const deleteLocked = (ids: string[]) => guard(async () => {
    await trashItems(ids);
    await purgeTrash(ids);
    await Promise.all([refreshItems(), refreshTrash(), refreshAlbums()]); refreshUsage();
    endSelect(); setConfirmPurge(null);
    setNote({ text: ids.length === 1 ? "Deleted." : `${ids.length} deleted.` });
  });
  /** Marks or unmarks as favorites; on screen at once, put back if the server says no. */
  const favorite = (ids: string[], on: boolean) => {
    const set = new Set(ids);
    const mark = (v: boolean) => setItems((xs) => xs && xs.map((i) => (set.has(i.id) ? { ...i, favorite: v } : i)));
    mark(on);
    setFavorite(ids, on).then(() => setNote({ text: on ? (ids.length === 1 ? "Added to favorites." : `${ids.length} added to favorites.`) : (ids.length === 1 ? "Removed from favorites." : `${ids.length} removed from favorites.`) }), (e) => { mark(!on); setError(msg(e)); });
  };
  const zip = (list: Item[], name: string) => guard(async () => { await downloadItems(list, name); setNote({ text: "Download starting." }); });

  // photos going into a shared album: first the question about places and videos (share/ui.tsx AddDialog)
  const [addShared, setAddShared] = useState<{ share: Share; items: Item[] } | null>(null);
  const toShared = (sh: Share, ids: string[]) => {
    const list = ids.map((id) => byId.get(id)).filter((i): i is Item => !!i);
    if (list.length) setAddShared({ share: sh, items: list });
  };
  const addIdsToAlbum = async (a: Album, ids: string[]) => {
    if (!ids.length) return;
    const sh = ownShare(a.id);
    if (sh) { toShared(sh, ids); return; }
    try { await addToAlbum(a.id, ids); await refreshAlbums(); endSelect(); setNote({ text: `Added ${ids.length} to “${a.name}”.` }); } catch (e) { setError(msg(e)); }
  };
  const addSelected = (a: Album) => addIdsToAlbum(a, [...selected]);
  // Share from the viewer or the selection: the photos into a shared album (or an own album shared then), or by link
  const [sharePhotos, setSharePhotos] = useState<Item[] | null>(null);
  // Share on an own album not shared yet (a shared one has its Share dialog on its page): invite people, or links
  const [shareAlbumFor, setShareAlbumFor] = useState<Album | null>(null);
  // An album just shared: its people panel opens at once for the first invitation.
  const [inviteNext, setInviteNext] = useState<string | null>(null);
  // let go of once the person goes elsewhere (else the panel closing lets go of it, share/ui.tsx)
  // (the album's own page counts as staying: it turns into the shared one once the shares list has it)
  useEffect(() => { if (inviteNext && !((view.n === "shared" || view.n === "album") && view.id === inviteNext)) setInviteNext(null); }, [view]);
  const [shareOwn, setShareOwn] = useState<{ album: { id: string; name: string }; items: Item[] } | null>(null);
  const shareOwnAlbum = async (a: { id: string; name: string }, add: string[]) => {
    setSharePhotos(null);
    try {
      const al = albums.find((x) => x.id === a.id);
      const missing = add.filter((id) => !al?.itemIds.includes(id));
      if (missing.length) await addToAlbum(a.id, missing);
      await refreshAlbums();
      const ids = new Set([...(al?.itemIds ?? []), ...add]);
      setShareOwn({ album: a, items: (items ?? []).filter((i) => ids.has(i.id)) });
    } catch (e) { setError(msg(e)); }
  };
  /** Share on an own album: a shared one opens its page with its Share dialog (people and links), one not shared yet
   *  the Share dialog that invites people or makes a link. */
  const shareAlbum = (al: Album) => {
    if (ownShare(al.id)) { setInviteNext(al.id); go({ n: "shared", id: al.id }); return; }
    // not before the library is loaded: sharing it (inviting, or its first link) adds the album's photos
    if (!items) { setNote({ text: "Your library is still loading. Try again in a moment." }); return; }
    setShareAlbumFor(al);
  };
  /** Invite people from the Share dialog of an album not shared yet: the album is shared first (the question about
   *  places when it holds photos, as always), then its Share dialog opens on its page with the invitation form. */
  const inviteToAlbum = (al: Album) => guard(async () => {
    setShareAlbumFor(null);
    if (!items) return;
    const ids = new Set(al.itemIds);
    const inAlbum = (items ?? []).filter((i) => ids.has(i.id));
    if (inAlbum.length) { setShareOwn({ album: al, items: inAlbum }); return; }
    const sh = await shareAlbumNow(al);
    await refreshAlbums();
    setInviteNext(sh.id); go({ n: "shared", id: sh.id });
  });
  /** A suggested trip becomes an ordinary encrypted album, named like the trip. */
  const saveTrip = async () => {
    if (!trip) return;
    setError(""); setNote(null);
    try {
      const a = await createAlbum(tripTitle(trip));
      await addToAlbum(a.id, trip.items.map((i) => i.id));
      await refreshAlbums();
      setNote({ text: `Saved as the album “${a.name}”.` });
    } catch (e) { setError(msg(e)); }
  };
  const removeIds = async (al: Album, ids: string[]) => {
    try { for (const id of ids) await removeFromAlbum(al.id, id); await refreshAlbums(); endSelect(); } catch (e) { setError(msg(e)); }
  };
  const removeSelected = () => { if (album) removeIds(album, [...selected]); };
  const dragIds = (id: string) => (selectMode && selected.has(id) ? [...selected] : [id]);

  // Drag and drop: files from the desktop upload; tiles dragged onto an album (or the trash) file them there.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
    const over = (e: DragEvent) => { if (hasFiles(e)) { e.preventDefault(); setFileDrag(true); } };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setFileDrag(false); };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setFileDrag(false);
      const files = Array.from(e.dataTransfer!.files).filter(isMedia);
      if (files.length) add(files);
    };
    const start = (e: DragEvent) => { if ((e.target as Element | null)?.closest?.(".tile")) { tileDragging.current = true; setTileDrag(true); } };
    const end = () => { setTileDrag(false); setTimeout(() => { tileDragging.current = false; }); }; // after a drop handler ran
    window.addEventListener("dragenter", over);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("dragstart", start);
    window.addEventListener("dragend", end);
    return () => {
      window.removeEventListener("dragenter", over); window.removeEventListener("dragover", over); window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop); window.removeEventListener("dragstart", start); window.removeEventListener("dragend", end);
    };
  }, []);
  const dropTarget = (act: (ids: string[]) => void) => ({
    onDragOver: (e: DragEvent) => { if (e.dataTransfer?.types.includes(DRAG_TYPE)) { e.preventDefault(); e.stopPropagation(); (e.currentTarget as HTMLElement).classList.add("over"); } },
    onDragLeave: (e: DragEvent) => (e.currentTarget as HTMLElement).classList.remove("over"),
    onDrop: (e: DragEvent) => {
      e.preventDefault(); e.stopPropagation(); (e.currentTarget as HTMLElement).classList.remove("over"); setTileDrag(false);
      // only a drag that started on a tile in this page, and only items this library has loaded: a drag from another
      // window or site carrying the same data type is ignored
      if (!tileDragging.current) return;
      tileDragging.current = false;
      act(readDragIds(e).filter((id) => byId.has(id)));
    },
  });

  const active = jobs.filter((j) => j.state !== "done");
  const uploading = active.some((j) => j.state === "working" || j.state === "queued");

  // Phones stop a page that goes to the background or a screen that turns off, and with it the upload. While
  // files upload: keep the screen on, ask before the tab is closed, and pick stopped files up again when the
  // page comes back (finished parts are skipped, so this is cheap).
  useEffect(() => {
    if (!uploading) return;
    let lock: { release: () => Promise<void> } | null = null;
    const wake = async () => {
      try { if (document.visibilityState === "visible" && "wakeLock" in navigator) lock = await (navigator as any).wakeLock.request("screen"); } catch { /* refused or unsupported */ }
    };
    const leave = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const back = () => { if (document.visibilityState === "visible") wake(); };
    wake();
    window.addEventListener("beforeunload", leave);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("beforeunload", leave);
      document.removeEventListener("visibilitychange", back);
      lock?.release().catch(() => {});
    };
  }, [uploading]);
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      const stopped = jobsRef.current.filter((j) => j.state === "error" && j.retryable);
      for (const j of stopped) patch(j.key, { state: "queued", error: undefined });
      if (stopped.length) pump(stopped);
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    // the server can be gone while the network is fine (a restart, an update): no event says it is back, so look again
    const again = setInterval(resume, 15000);
    return () => { document.removeEventListener("visibilitychange", resume); window.removeEventListener("online", resume); clearInterval(again); };
  }, []);
  const [unfinished, setUnfinished] = useState<string[]>(() => unfinishedUploads());
  useEffect(() => { if (!uploading) setUnfinished(unfinishedUploads().filter((n) => !active.some((j) => j.name === n))); }, [uploading]);
  const empty = items && items.length === 0 && active.length === 0;
  const libraryView = page.n === "timeline" || page.n === "favorites" || page.n === "archive" || page.n === "locked" || page.n === "albums" || page.n === "album" || page.n === "people" || page.n === "person" || page.n === "map" || page.n === "trash" || page.n === "trip";
  const title = page.n === "trip" ? (trip ? tripTitle(trip) : "Trip") : page.n === "recap" ? `${page.year} in review` : page.n === "timeline" ? "Timeline" : page.n === "favorites" ? "Favorites" : page.n === "archive" ? "Archive" : page.n === "locked" ? "Locked folder" : page.n === "albums" ? "Albums" : page.n === "trash" ? "Trash" : page.n === "people" ? "People" : page.n === "map" ? "Map" : page.n === "person" ? person?.person?.name || "Not named yet" : page.n === "account" ? "Account" : page.n === "duplicates" ? "Duplicates and similar photos" : page.n === "admin" ? { users: "Users", reports: "Reports", storage: "Storage", defaults: "Defaults", server: "Server", activity: "Activity", sso: "Sign-in with SSO" }[adminSection] : page.n === "shared" ? (sharedNow?.problem ? "Shared album" : sharedNow?.name ?? "Shared album") : album?.name ?? "Album";
  const pct = usage && !usage.unlimited && usage.quota_bytes ? Math.min(100, Math.round((usage.used_bytes / usage.quota_bytes) * 100)) : 0;
  const storeCard = usage && (
    <div class="storecard" role="img" aria-label={usage.unlimited ? `${fmtGB(usage.used_bytes)} used` : `${fmtGB(usage.used_bytes)} of ${fmtGB(usage.quota_bytes)} used`}>
      <div class="lockline"><Icon name="lock" size={16} />Private to you</div>
      {!usage.unlimited && <div class="meterbar"><div style={{ width: `${pct}%` }} /></div>}
      <span>{fmtGB(usage.used_bytes)}{usage.unlimited ? " used" : ` of ${fmtGB(usage.quota_bytes)}`}</span>
    </div>
  );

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
    import("./map/locations").then((m) => Promise.all([m.placeWords(these), m.placeNames(these)]))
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
  /** A view's grid in a search: its results, then the photos the image model ranks below its close matches, behind a
   *  button, or at once with "No close matches" when nothing else is found. */
  const results = (list: Item[]) => {
    const grid = (part: Item[]) => part.length > 0 && <Timeline items={part} flat={!!ranked} selectMode={selectMode} selected={selected} onToggle={pick} onToggleDay={pickDay} rangeFrom={rangeFrom} onContext={(id, e) => { if (!theirIds.has(id)) setCtx({ x: e.clientX, y: e.clientY, kind: "item", id }); }} dragIds={dragIds} onOpen={(id) => openLb(list.findIndex((i) => i.id === id))} />;
    if (!ranked) return grid(list);
    const close = Math.min(cutAll.close, list.length), more = cutAll.items.length - cutAll.close;
    return (
      <>
        {grid(list.slice(0, close))}
        {more > 0 && (close === 0
          ? <p class="small similarnote" role="status">No close matches for “{searched.trim()}”. These are the most similar photos.</p>
          : <button class="btn secondary similarbtn" aria-expanded={similarOpen} onClick={() => setSimilarOpen((o) => !o)}>{similarOpen ? "Hide similar photos" : `More similar photos (${more})`}</button>)}
        {similarShown && grid(list.slice(close))}
      </>
    );
  };
  const [mapList, setMapList] = useState<Item[]>([]);
  // "On this day" (memories/): worked out here from the capture dates, again when the library or the day changes
  const today = todayKey();
  const memories = useMemo(() => (memOn && items ? findMemories(mainGrid(items)) : []), [items, memOn, today]);
  // a memory's photos while the viewer shows them; dropped when it closes
  const [memList, setMemList] = useState<Item[] | null>(null);
  useEffect(() => { if (lb === null) setMemList(null); }, [lb]);
  const openMemory = (m: Memory<Item>) => { setMemList(m.items); openLb(0); };

  // custom reviews (memories/custom.ts): a saved search played as a story; the search runs here like the search box
  const reviews = useReviews();
  const [reviewMenu, setReviewMenu] = useState<Review | "new" | "list" | null>(null);
  const [playing, setPlaying] = useState<{ r: Review; picked?: Item[]; total: number } | null>(null);
  useEffect(() => { const f = () => { go({ n: "timeline" }); setReviewMenu("list"); }; window.addEventListener("cf-reviews-menu", f); return () => window.removeEventListener("cf-reviews-menu", f); }, []);
  /** What a review's search finds now: its close matches, like the search box shows them. */
  const findFor = async (query: string): Promise<Item[]> => {
    const list = (items ?? []).filter((i) => !i.broken && !i.trashed_at && i.meta?.locked !== true);
    let words = placeWords, idx = placeIdx;
    if (!idx && list.length) {
      const m = await import("./map/locations");
      [words, idx] = await Promise.all([m.placeWords(list), m.placeNames(list)]);
    }
    const pq = parse(query.trim().toLowerCase(), { people: personNames, today: localDay(Date.now()), place: (f) => (f.length >= 3 ? idx?.names.get(f) : undefined) });
    const ranked = pq.clip.length >= 2 && vectorCount(family) && !askedLater(family) ? await contentSearch(pq.clip, family, searchFiltered()).catch(() => null) : null;
    const r = findIn(list, pq, buildFacts(named, idx?.byItem), words === placeWords ? hay : buildHay(list, albums, named, words), textOf, ranked);
    return r.items.slice(0, r.close);
  };
  const playReview = (r: Review) => {
    setReviewMenu(null);
    setPlaying({ r, total: 0 });
    const now = new Date();
    findFor(r.query).then((found) => {
      const doc = reviews.doc;
      const period = periodOf(r.every, now);
      const picked = (doc && replayed(doc, r.id, period, found)) ?? pickReview(found, r.count, doc?.shown[r.id]?.ids ?? [], seedOf(r.id, period));
      setPlaying((x) => (x?.r.id === r.id ? { r, picked, total: found.length } : x));
      if (picked.length) watched(r, picked.map((i) => i.id), now).catch(() => {});
    }, () => setPlaying((x) => (x?.r.id === r.id ? { r, picked: [], total: 0 } : x)));
  };
  const lbList = memList ?? (view.n === "timeline" ? timelineItems : view.n === "trash" ? trashItemsShown : view.n === "map" ? mapList : shownItems);
  // after an edit the photo may move (a new date) or leave the list (its place removed on the map): the viewer stays on it
  const follow = useRef<{ id: string; old?: Item } | null>(null);
  useEffect(() => {
    const f = follow.current;
    if (!f || lb === null) return;
    const i = lbList.findIndex((x) => x.id === f.id);
    if (i >= 0 && lbList[i] !== f.old) { follow.current = null; if (i !== lb) setLb(i); }
    else if (i < 0) { follow.current = null; if (lb >= lbList.length) closeLb(); }
  }, [lbList]);
  /** The photos on screen, in order: what select all, a range and the selection work on. */
  function listed() { return view.n === "trash" ? trashItemsShown : view.n === "album" || view.n === "person" || view.n === "favorites" || view.n === "trip" || view.n === "archive" || view.n === "locked" ? shownItems : view.n === "timeline" ? timelineItems : []; }
  const selectAll = () => { setSelectMode(true); setSelected(new Set(listed().filter((i) => !i.theirs).map((i) => i.id))); };

  // what is selected must be what is on screen: narrowing the search or changing the view drops the rest
  const visibleIds = listed().map((i) => i.id).join(",");
  useEffect(() => {
    const vis = new Set(visibleIds ? visibleIds.split(",") : []);
    setSelected((s) => (s.size && [...s].some((id) => !vis.has(id)) ? new Set([...s].filter((id) => vis.has(id))) : s));
    if (!visibleIds && view.n !== "albums" && view.n !== "people") setSelectMode(false); // nothing left to select
  }, [visibleIds]);
  const adminPage = page.n === "admin";

  const menuKeys = (e: KeyboardEvent) => {
    const items = [...document.querySelectorAll<HTMLButtonElement>(".menu .menuitem")];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    else if (e.key === "Tab") setMenuOpen(false);
  };
  useEffect(() => { if (menuOpen) requestAnimationFrame(() => document.querySelector<HTMLElement>(".menu .menuitem")?.focus()); }, [menuOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: Event) => { if (!(e.target as Element | null)?.closest?.(".menuwrap")) setMenuOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setMenuOpen(false); avatarBtn.current?.focus(); } };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", esc); };
  }, [menuOpen]);

  useEffect(() => { document.title = `${title} · Cipherfilm`; }, [title]);
  useEffect(() => { setAnnounce(selectMode ? `Select mode on. ${selected.size} selected.` : ""); }, [selectMode, selected.size]);
  useEffect(() => {
    if (!note) return;
    setAnnounce(note.text);
    const t = setTimeout(() => setNote((n) => (n === note ? null : n)), note.undo ? 12000 : 6000);
    return () => clearTimeout(t);
  }, [note]);

  // the albums others share with this account that it can add to
  const joinedTargets = (shares ?? []).filter((x) => x.state === "joined" && x.canAdd && !x.problem);
  const ctxItems = (): MenuItem[] => {
    if (!ctx) return [];
    if (ctx.kind === "album") {
      const al = albums.find((a) => a.id === ctx.id);
      if (!al) return [];
      const inAlbum = (items ?? []).filter((i) => al.itemIds.includes(i.id));
      return [
        { label: "Open album", icon: "albums", run: () => go({ n: "album", id: al.id }) },
        ...(inAlbum.length ? [{ label: "Download as ZIP", icon: "download", run: () => zip(inAlbum, al.name) } as MenuItem] : []),
        { label: "Share…", icon: "share", run: () => shareAlbum(al) },
      ];
    }
    const ids = selected.has(ctx.id) ? [...selected] : [ctx.id];
    const many = ids.length > 1;
    const lbl = (t: string) => (many ? `${t} (${ids.length})` : t);
    const list = listed();
    const it = list.find((i) => i.id === ctx.id);
    const open: MenuItem[] = many ? [] : [{ label: "Open", icon: "expand", run: () => openLb(list.findIndex((i) => i.id === ctx.id)) }];
    const select: MenuItem = { label: selected.has(ctx.id) ? "Deselect" : "Select", icon: "select", run: () => pick(ctx.id) };
    if (view.n === "trash") {
      return [...open, select,
        { label: lbl("Restore"), icon: "restore", run: () => restore(ids) },
        { label: lbl("Delete forever…"), icon: "trash", danger: true, run: () => { setSelectMode(true); setSelected(new Set(ids)); setConfirmPurge("selected"); } }];
    }
    if (view.n === "locked") {
      return [...open, select,
        { label: many ? `Download as ZIP (${ids.length})` : "Download original", icon: "download", run: () => (many ? zip(list.filter((i) => ids.includes(i.id)), "Cipherfilm") : guard(async () => { if (it) await downloadOriginal(it); })) },
        { label: lbl("Move out of locked folder"), icon: "lock", run: () => move(ids, "library") } as MenuItem,
        { label: lbl("Delete forever…"), icon: "trash", danger: true, run: () => { setSelectMode(true); setSelected(new Set(ids)); setConfirmPurge("selected"); } } as MenuItem];
    }
    const albumSub: MenuItem[] = [...albums.map((a): MenuItem => ({ label: a.name, icon: ownShare(a.id) ? "users" : "albums", run: () => addIdsToAlbum(a, ids) })),
      ...joinedTargets.map((sh): MenuItem => ({ label: sh.name, icon: "users", run: () => toShared(sh, ids) }))];
    const folderItems: MenuItem[] = [
      view.n === "archive" ? { label: lbl("Unarchive"), icon: "archive", run: () => move(ids, "library") } : { label: lbl("Archive"), icon: "archive", run: () => move(ids, "archive") },
      { label: lbl("Move to locked folder"), icon: "lock", run: () => move(ids, "locked") },
    ];
    return [...open, select,
      ...(albumSub.length ? [{ label: lbl("Add to album"), icon: "folderPlus", sub: albumSub } as MenuItem] : []),
      (ids.every((id) => byId.get(id)?.favorite)
        ? { label: lbl("Remove from favorites"), icon: "heart", run: () => favorite(ids, false) }
        : { label: lbl("Add to favorites"), icon: "heart", run: () => favorite(ids.filter((id) => !byId.get(id)?.favorite), true) }),
      ...(view.n === "album" && album ? [{ label: lbl("Remove from album"), icon: "x", run: () => removeIds(album, ids) } as MenuItem] : []),
      ...folderItems,
      { label: many ? `Download as ZIP (${ids.length})` : "Download original", icon: "download", run: () => (many ? zip(list.filter((i) => ids.includes(i.id)), "Cipherfilm") : guard(async () => { if (it) await downloadOriginal(it); })) },
      { label: lbl("Move to trash"), icon: "trash", danger: true, run: () => moveToTrash(ids) }];
  };

  // keyboard shortcuts; the handler is swapped each render so it always sees current state
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e) => {
    const t = e.target as HTMLElement | null;
    if (t?.closest?.("input, textarea, select, [contenteditable='true']")) return;
    if (lb !== null || help || ctx || show) return; // dialogs (the slideshow too) and menus handle their own keys
    const k = e.key;
    if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === "a" && libraryView && view.n !== "albums" && view.n !== "people") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (gPending.current && Date.now() - gPending.current < 1500) {
      gPending.current = 0;
      const dest: Record<string, Page> = { t: { n: "timeline" }, f: { n: "favorites" }, a: { n: "albums" }, d: { n: "trash" }, ...(hasIndex() ? { p: { n: "people" } as Page } : {}) };
      const d = dest[k.toLowerCase()];
      if (d) { e.preventDefault(); go(d); if (d.n === "trash") refreshTrash(); return; }
    }
    switch (k) {
      case "?": e.preventDefault(); setHelp(true); break;
      case "/": e.preventDefault(); document.querySelector<HTMLInputElement>(".search input")?.focus(); break;
      case "u": case "U": input.current?.click(); break;
      case "s": case "S": if (libraryView && view.n !== "albums" && view.n !== "people") { selectMode ? endSelect() : setSelectMode(true); } break;
      case "g": case "G": gPending.current = Date.now(); break;
      case "Escape": if (menuOpen) setMenuOpen(false); else if (selectMode) endSelect(); break;
      case "Delete": case "Backspace":
        if (e.repeat) break; // a held key must not trash twice
        if (selectMode && selected.size > 0) { e.preventDefault(); if (view.n === "trash" || view.n === "locked") setConfirmPurge("selected"); else moveToTrash([...selected]); }
        break;
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  const picks = (
    <div class="actions">
      {(page.n === "timeline" ? items && items.length > 0 : page.n === "trash" ? trash && trash.length > 0 : (page.n === "album" || page.n === "person" || page.n === "favorites" || page.n === "trip" || page.n === "archive" || page.n === "locked") && shown.length > 0) && !selectMode && (
        <button class="btn secondary" aria-label="Select" onClick={() => setSelectMode(true)}><Icon name="select" /><span class="lbl">Select</span></button>
      )}
      {(page.n === "album" || page.n === "person" || page.n === "favorites" || page.n === "trip" || page.n === "archive" || page.n === "locked") && shownItems.length > 0 && !selectMode && (
        <button class="btn secondary" aria-label="Slideshow" onClick={() => startShow(shownItems)}><Icon name="slideshow" /><span class="lbl">Slideshow</span></button>
      )}
      {(page.n === "album" || page.n === "person" || page.n === "favorites" || page.n === "archive" || page.n === "locked") && shownItems.length > 1 && !selectMode && (
        <button class="btn secondary" aria-label="Select all" onClick={selectAll}><Icon name="check" /><span class="lbl">Select all</span></button>
      )}
    </div>
  );

  return (
    <div class="shell">
      <header class="topbar">
        <div class="brandrow"><Logo /><span class="brandname">Cipherfilm</span></div>
        {adminPage ? <div /> : <div class="search">
          <Icon name="search" size={18} />
          <input type="text" aria-label="Search your photos" placeholder={narrow ? "Search" : "Search name, date, camera, album"} autocomplete="off" value={query}
            onInput={(e) => { setQuery((e.target as HTMLInputElement).value); if (!libraryView || page.n === "locked") go({ n: "timeline" }); }} />
        </div>}
        <div class="topactions">
          {!adminPage && <button class="btn" aria-label="Upload photos and videos" onClick={() => input.current?.click()}><Icon name="upload" /><span class="lbl">Upload</span></button>}
          <input ref={input} class="sr" type="file" multiple accept="image/*,video/*,.heic,.heif" tabIndex={-1} aria-label="Choose photos and videos"
            onChange={(e) => { const t = e.target as HTMLInputElement; if (t.files?.length) add(t.files); t.value = ""; }} />
          <NoticesButton account={mem.me!.user.id} notices={notices} onAct={openNotice} onRemove={dismiss} onRemoveAll={dismissAll} />
          <div class="menuwrap">
            <button class="avatarbtn" ref={avatarBtn} aria-label="Account menu" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
              <span class="avatar" aria-hidden="true">{props.email.slice(0, 1).toUpperCase()}</span>
            </button>
            {menuOpen && (
              <div class="menu" role="menu" aria-label="Account" onKeyDown={menuKeys}>
                <div class="menuhead"><span class="avatar" aria-hidden="true">{props.email.slice(0, 1).toUpperCase()}</span><span class="email">{props.email}</span></div>
                <button class="menuitem" role="menuitem" onClick={() => { setMenuOpen(false); go({ n: "account" }); }}><Icon name="user" />Account</button>
                <button class="menuitem" role="menuitem" onClick={() => { setMenuOpen(false); go({ n: "duplicates" }); }}><Icon name="copy" />Duplicates and similar</button>
                {props.admin && <button class="menuitem" role="menuitem" onClick={() => { setMenuOpen(false); go({ n: "admin" }); }}><Icon name="shield" />Admin</button>}
                <button class="menuitem" role="menuitem" onClick={() => { setMenuOpen(false); if (uploading) setError("Files are still uploading. Wait or cancel them, then lock."); else props.onLock(); }}><Icon name="lock" />Lock</button>
                <button class="menuitem kbditem" role="menuitem" onClick={() => { setMenuOpen(false); setHelp(true); }}><Icon name="keyboard" />Keyboard shortcuts</button>
                <button class="menuitem" role="menuitem" onClick={() => { setMenuOpen(false); setReport(true); }}><Icon name="info" />Report a problem</button>
                <div class="menusep" />
                <button class="menuitem" role="menuitem" onClick={() => { setMenuOpen(false); props.onSignOut(); }}><Icon name="logout" />Sign out</button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div class="body">
        <nav class="side" aria-label="Sections">
          {adminPage && <div class="sidehead">Administration</div>}
          <Places key={adminPage ? "admin" : "library"} foot={storeCard} places={adminPage ? [
            { key: "users", rank: 1, icon: "users", label: "Users", current: adminSection === "users", go: () => setAdminSection("users") },
            { key: "reports", rank: 2, icon: "flag", label: "Reports", current: adminSection === "reports", go: () => setAdminSection("reports") },
            { key: "storage", rank: 5, icon: "upload", label: "Storage", current: adminSection === "storage", go: () => setAdminSection("storage") },
            { key: "defaults", rank: 6, icon: "cloud", label: "Defaults", current: adminSection === "defaults", go: () => setAdminSection("defaults") },
            { key: "server", rank: 4, icon: "home", label: "Server", current: adminSection === "server", go: () => setAdminSection("server") },
            { key: "activity", rank: 3, icon: "restore", label: "Activity", current: adminSection === "activity", go: () => setAdminSection("activity") },
            { key: "sso", rank: 7, icon: "key", label: "Sign-in with SSO", current: adminSection === "sso", go: () => setAdminSection("sso") },
            { key: "back", rank: 8, icon: "back", label: "Back to library", current: false, go: () => go({ n: "timeline" }), sep: true },
          ] : ([
            { key: "timeline", rank: 1, icon: "photos", label: "Timeline", current: page.n === "timeline" || page.n === "recap", go: () => go({ n: "timeline" }) },
            { key: "favorites", rank: 4, icon: "heart", label: "Favorites", current: page.n === "favorites", go: () => go({ n: "favorites" }) },
            { key: "albums", rank: 2, icon: "albums", label: "Albums", current: page.n === "albums" || page.n === "album" || page.n === "trip" || page.n === "shared", go: () => go({ n: "albums" }) },
            (hasIndex() || page.n === "people" || page.n === "person") && { key: "people", rank: 5, icon: "users", label: "People", current: page.n === "people" || page.n === "person", go: () => go({ n: "people" }) },
            mem.me?.map && { key: "map", rank: 3, icon: "map", label: "Map", current: page.n === "map", go: () => go({ n: "map" }) },
            { key: "archive", rank: 6, icon: "archive", label: "Archive", current: page.n === "archive", go: () => go({ n: "archive" }) },
            { key: "locked", rank: 7, icon: "lock", label: "Locked folder", current: page.n === "locked", go: () => go({ n: "locked" }) },
            { key: "trash", rank: 8, icon: "trash", label: "Trash", badge: trash && trash.length > 0 ? trash.length : undefined, current: page.n === "trash", go: () => { go({ n: "trash" }); refreshTrash(); } },
          ] as (Place | false | undefined)[]).filter((x): x is Place => !!x)} />
          {storeCard}
        </nav>

        <main id="main" tabIndex={-1} class="content">
          {q && libraryView && view.n !== "map" && parsed.chips.length > 0 && (
            <ul class="searchchips" aria-label="Search filters">
              {parsed.chips.map((c, k) => (
                <li key={`${c.kind}${c.start}`} class="chip">
                  <Icon name={c.kind === "person" ? "user" : c.kind === "place" ? "map" : c.kind === "favorites" ? "heart" : c.kind === "date" ? "calendar" : c.kind === "videos" ? "video" : "photos"} size={14} />
                  <span dir="auto">{chipLabel(c)}</span>
                  <button class="chipx" aria-label={`Remove filter ${chipLabel(c)}`} onClick={() => { const nq = removeChip(searched.trim(), parsed.chips[k]); setQuery(nq); setSearched(nq); }}><Icon name="x" size={12} /></button>
                </li>
              ))}
            </ul>
          )}
          <div class="pagehead">
            {(page.n === "album" || page.n === "shared") && <button class="iconbtn" onClick={() => go({ n: "albums" })} aria-label="All albums"><Icon name="back" /></button>}
            {page.n === "person" && <button class="iconbtn" onClick={() => go({ n: "people" })} aria-label="All people"><Icon name="back" /></button>}
            {page.n === "trip" && <button class="iconbtn" onClick={() => go({ n: "albums" })} aria-label="All albums"><Icon name="back" /></button>}
            {page.n === "recap" && <button class="iconbtn" onClick={() => go({ n: "timeline" })} aria-label="Back to the timeline"><Icon name="back" /></button>}
            <h1 class="pagetitle" tabIndex={-1} dir="auto">{title}</h1>
            {libraryView && picks}
          </div>

          {(error || note || moving) && (
            // fixed under the top bar, so the result of an action (and its Undo) is seen however far down the page is
            <div class="toasts">
              {error && <p class="error toast" role="alert"><span>{error}</span><button class="iconbtn tiny" aria-label="Dismiss" onClick={() => setError("")}><Icon name="x" size={16} /></button></p>}
              {moving && !note && <p class="note toast" role="status"><span>{moving}</span></p>}
              {note && <p class="note toast" role="status"><span>{note.text}</span>{note.undo && <button class="link" onClick={() => { const u = note.undo!; setNote(null); u(); }}>Undo</button>}</p>}
            </div>
          )}
          {libraryView && view.n !== "trash" && view.n !== "locked" && (items ?? []).some((i) => i.broken) && (() => {
            const n = (items ?? []).filter((i) => i.broken).length;
            return (
              <p class="warning small" role="status">
                {n} {n === 1 ? "item couldn't" : "items couldn't"} be verified{showBroken ? "" : ` and ${n === 1 ? "is" : "are"} hidden`}. Your other photos are fine. <button class="link" onClick={() => setShowBroken((v) => !v)}>{showBroken ? "Hide them" : "Show them"}</button>
                {showBroken && " Open one to move it to the trash."}
              </p>
            );
          })()}
          {libraryView && !uploading && unfinished.length > 0 && (
            <p class="warning small" role="status">
              {unfinished.length === 1 ? `“${unfinished[0]}” didn't finish uploading.` : `${unfinished.length} files didn't finish uploading: ${unfinished.slice(0, 3).map((n) => `“${n}”`).join(", ")}${unfinished.length > 3 ? " and more" : ""}.`}{" "}
              Choose {unfinished.length === 1 ? "it" : "them"} again within two days to resume.{" "}
              <button class="link" onClick={() => input.current?.click()}>Choose files</button>{" · "}
              <button class="link" onClick={() => { forgetUnfinished(); setUnfinished([]); }}>Dismiss</button>
            </p>
          )}

          {page.n === "account" && <Account open={page.open} />}
          {page.n === "admin" && <Admin section={adminSection} />}
          {page.n === "duplicates" && <Duplicates items={items} retention={retention} onTrash={moveToTrash} />}

          {view.n === "timeline" && (
            <>
              {!items && <Loading label="Opening your library…" />}
              {empty && (
                <section class="panel empty">
                  <span class="emptyicon"><Icon name="photos" size={32} /></span>
                  <h2>Your library is empty</h2>
                  <p>Drag photos and videos here, or use the button. Photos are encrypted in this browser before upload. The server only stores encrypted data.</p>
                  <button class="btn" onClick={() => input.current?.click()}><Icon name="upload" />Add photos and videos</button>
                </section>
              )}
              <ModelProgress showReady={!!q} />
              {q && content.status && <Loading inline={timelineItems.length > 0} label={content.status} />}
              {q && content.need && content.q === split.content && !askedLater(content.need) && (
                <ModelConsent family={content.need} onYes={() => agreeModels(content.need!)} onLater={() => askLater(content.need!)} />
              )}
              {q && items && items.length > 0 && timelineItems.length === 0 && !content.status && <p class="small">Nothing matches “{searched.trim()}”. Search covers file names, dates (2023, March, 2019–2021), places, cameras, albums, people and text in photos{searchable ? ", and what's in them" : ""}.{!searchable && " To search by what's in photos (dog, beach), turn on search in the Android app."}</p>}
              {!q && memOn && items && (
                <MemoryRow memories={memories} reviews={reviews.doc ? { doc: reviews.doc, byId } : null} trips={trips} items={items}
                  onMemory={openMemory} onReview={playReview} onTrip={(key) => go({ n: "trip", key })} onYear={setStory} />
              )}
              {items && items.length > 0 && albums.length > 0 && !selectMode && !q && <p class="small hint desktoponly">Tip: drag photos onto an album to file them.</p>}
              {results(timelineItems)}
            </>
          )}

          {view.n === "favorites" && (!items ? <Loading label="Opening your library…" /> : shown.length === 0 ? (
            <section class="panel empty"><span class="emptyicon"><Icon name="heart" size={32} /></span><h2>No favorites yet</h2><p>Open a photo and press the heart (or F). Favorites from your phone show up here too.</p></section>
          ) : (
            <>
              {q && shownItems.length === 0 && <p class="small">No favorite matches “{searched.trim()}”.</p>}
              {results(shownItems)}
            </>
          ))}

          {view.n === "archive" && (!items ? <Loading label="Opening your library…" /> : shown.length === 0 ? (
            <section class="panel empty"><span class="emptyicon"><Icon name="archive" size={32} /></span><h2>Nothing archived</h2><p>Archive photos you want to keep but not see in the timeline, like screenshots or receipts: select them and choose Archive. They stay in search, albums and the map.</p></section>
          ) : (
            <>
              <p class="small trashnote">Not shown in the timeline or in On this day. Search, albums and the map still find them.</p>
              {q && shownItems.length === 0 && <p class="small">Nothing archived matches “{searched.trim()}”.</p>}
              {results(shownItems)}
            </>
          ))}

          {view.n === "locked" && (!lockedOpen ? <LockedGate onOpen={() => setLockedOpen(true)} /> : !items ? <Loading label="Opening the locked folder…" /> : (
            <>
              <p class="small trashnote">Only here: not in the timeline, albums, search, people, the map or On this day. The folder closes when you leave it.</p>
              {trashSplit && trashSplit.locked.length > 0 && (
                <p class="warning small" role="status">
                  {trashSplit.locked.length === 1 ? "1 item of this folder is" : `${trashSplit.locked.length} items of this folder are`} in the trash (moved there by another app).{" "}
                  {confirmLockedPurge ? (
                    <span class="moremenu"><span class="small">Delete {trashSplit.locked.length} forever?</span><button class="btn danger small" onClick={() => { setConfirmLockedPurge(false); purge(trashSplit.locked.map((i) => i.id)); }}>Delete forever</button><KeepButton label="Keep" onClick={() => setConfirmLockedPurge(false)} /></span>
                  ) : <><button class="link" onClick={() => restore(trashSplit.locked.map((i) => i.id))}>Restore</button>{" · "}<button class="link" onClick={() => setConfirmLockedPurge(true)}>Delete forever…</button></>}
                </p>
              )}
              {shown.length === 0 ? (
                <section class="panel empty"><span class="emptyicon"><Icon name="lock" size={32} /></span><h2>The locked folder is empty</h2><p>Select photos and choose Move to locked folder. They then show only here, after your password.</p></section>
              ) : (
                <Timeline items={shownItems} selectMode={selectMode} selected={selected} onToggle={pick} onToggleDay={pickDay} rangeFrom={rangeFrom} onContext={(id, e) => setCtx({ x: e.clientX, y: e.clientY, kind: "item", id })} onOpen={(id) => openLb(shownItems.findIndex((i) => i.id === id))} />
              )}
            </>
          ))}

          {view.n === "trash" && (
            <>
              <p class="small trashnote">Items are permanently deleted after {retention} days. Until then they count toward your storage.</p>
              {trash && trash.length > 0 && (
                <div class="toolbar">
                  {confirmPurge === "all" ? (
                    <div class="warning" role="alertdialog" aria-label="Empty the trash?">
                      <p><strong>Delete {trash.length === 1 ? "the 1 item" : `all ${trash.length} items`} in the trash forever?</strong>{trashItemsShown.length < trash.length && ` That includes ${trash.length - trashItemsShown.length} not shown by your search.`} This can't be undone.</p>
                      <div class="row"><button class="btn danger small" onClick={() => purge(trash.map((it) => it.id))}>Empty trash</button><KeepButton label="Keep" onClick={() => setConfirmPurge(null)} /></div>
                    </div>
                  ) : (
                    <button class="btn secondary" onClick={() => setConfirmPurge("all")}><Icon name="trash" />Empty trash…</button>
                  )}
                </div>
              )}
              {!trash ? <Loading label="Opening the trash…" /> : trash.length === 0 ? (
                <section class="panel empty"><span class="emptyicon"><Icon name="trash" size={32} /></span><h2>The trash is empty</h2><p>Items you move to the trash stay here for {retention} days.</p></section>
              ) : (
                trash && <Timeline items={trashItemsShown} selectMode={selectMode} selected={selected} onToggle={pick} onToggleDay={pickDay} rangeFrom={rangeFrom} onContext={(id, e) => setCtx({ x: e.clientX, y: e.clientY, kind: "item", id })} onOpen={(id) => openLb(trashItemsShown.findIndex((i) => i.id === id))} />
              )}
            </>
          )}

          {view.n === "albums" && !albumsLoaded && <Loading label="Opening your albums…" />}
          {view.n === "albums" && <SigKeyWarning onOpen={() => go({ n: "account", open: "sharing" })} />}
          {view.n === "albums" && shares && <Invitations shares={shares} onOpen={(id) => go({ n: "shared", id })} setNote={(text) => setNote({ text })} />}
          {view.n === "albums" && albumsLoaded && <AlbumList shared={(id) => !!ownShare(id)} onContext={(id, e) => setCtx({ x: e.clientX, y: e.clientY, kind: "album", id })} albums={albums} items={items ?? []} hidden={hiddenIds} dropTarget={(a) => dropTarget((ids) => addIdsToAlbum(a, ids))} onOpen={(id) => go({ n: "album", id })} onCreated={(a) => { setAlbums((x) => [...x, a]); go({ n: "album", id: a.id }); }} setError={setError} />}
          {view.n === "albums" && shares && <SharedWithMe shares={shares} onOpen={(id) => go({ n: "shared", id })} />}
          {view.n === "albums" && albumsLoaded && memOn && <TripCards trips={trips} albums={albums} onOpen={(key) => go({ n: "trip", key })} />}

          {view.n === "trip" && !trip && (trips === null || !items ? <Loading label="Opening the trip…" /> : <p>This trip is no longer in your library. <button class="link" onClick={() => go({ n: "albums" })}>Back to albums</button></p>)}
          {view.n === "trip" && trip && (
            <>
              <TripHeader trip={trip} albums={albums} onSave={saveTrip} onOpenAlbum={(id) => go({ n: "album", id })} />
              {results(shownItems)}
            </>
          )}
          {view.n === "recap" && (!items ? <Loading label="Opening your library…" /> : (
            <RecapPage year={view.year} items={items} people={recapPeople} trips={trips} onOpenList={(list, i) => { setMemList(list); openLb(i); }} onOpenTrip={(key) => go({ n: "trip", key })} onOpenPerson={openPerson} />
          ))}

          {view.n === "map" && <MapPage items={items ?? []} onOpen={(list, i) => { setMapList(list); openLb(i); }} onLater={() => go({ n: "timeline" })} />}
          {view.n === "people" && <PeopleList groups={people.groups} ready={people.ready} error={people.error} byId={byId} onOpen={(key) => openPerson(key)} />}

          {view.n === "person" && !person && (people.ready && people.groups ? <p>This person is no longer in your library. <button class="link" onClick={() => go({ n: "people" })}>Back to people</button></p> : <Loading label="Loading people…" />)}
          {view.n === "person" && person && (
            <>
              <PersonHeader key={person.key} group={person} item={person.cover && byId.get(person.cover.item)} onRenamed={(key) => setPage({ n: "person", key })} />
              {results(shownItems)}
            </>
          )}

          {view.n === "shared" && !sharedNow && (shares === null ? <Loading label="Opening the album…" /> : <p>You're no longer in this album. <button class="link" onClick={() => go({ n: "albums" })}>Back to albums</button></p>)}
          {view.n === "shared" && sharedNow?.problem && (
            <section class="panel"><p class="warning" role="alert">{sharedNow.problem === "changed_key" ? `${sharedNow.owner.email}'s sharing key has changed. Verify encryption with them under Account › Sharing before you go on.` : "This album couldn't be verified: what the server sent doesn't match what its owner signed. Nothing of it is shown."}</p></section>
          )}
          {view.n === "shared" && sharedNow && !sharedNow.problem && sharedNow.state !== "invited" && (
            <SharedAlbum key={sharedNow.id} share={sharedNow} library={items} locked={folders?.locked} album={albums.find((a) => a.id === sharedNow.id)} upload={(files, after) => add(files, after)}
              invite={inviteNext === sharedNow.id} onInviteShown={() => setInviteNext(null)}
              onLeft={() => go({ n: "albums" })} onAlbumChanged={() => { refreshAlbums(); }} setNote={(text) => setNote({ text })} setError={setError} />
          )}
          {view.n === "album" && !album && !albumsLoaded && <Loading label="Opening the album…" />}
          {view.n === "album" && !album && albumsLoaded && <p>This album no longer exists. <button class="link" onClick={() => go({ n: "albums" })}>Back to albums</button></p>}
          {view.n === "album" && album && (
            <>
              <AlbumHeader album={album} count={shown.length} onZip={() => zip(shown, album.name)} onShare={() => shareAlbum(album)}
                onRename={(n) => setAlbums((x) => x.map((a) => (a.id === album.id ? { ...a, name: n } : a)))}
                onDeleted={() => { setAlbums((x) => x.filter((a) => a.id !== album.id)); go({ n: "albums" }); }} setError={setError} />
              {!items ? <Loading label="Opening the album…" /> : shown.length === 0 ? (
                <section class="panel empty"><span class="emptyicon"><Icon name="albums" size={32} /></span><h2>This album is empty</h2><p>In the timeline, choose Select, pick photos and add them to this album. Or drag photos onto the album.</p></section>
              ) : (
                results(shownItems)
              )}
            </>
          )}
          {moreLeft && <MoreResults onMore={() => setLimit((l) => l + PAGE)} />}
        </main>
      </div>

      {tileDrag && libraryView && view.n !== "locked" && (
        <div class="droptray" role="region" aria-label="Drop to file these photos">
          <span class="small">Drop on an album</span>
          {albums.filter((a) => !(album && a.id === album.id)).map((a) => <span key={a.id} class="chip" {...dropTarget((ids) => addIdsToAlbum(a, ids))}><Icon name="albums" size={18} />{a.name}</span>)}
          {view.n !== "trash" && <span class="chip danger" {...dropTarget((ids) => { if (ids.length) moveToTrash(ids); })}><Icon name="trash" size={18} />Trash</span>}
        </div>
      )}
      {fileDrag && <div class="dropveil" role="status"><Icon name="upload" size={40} /><strong>Drop to add to your library</strong><span>Photos and videos are encrypted here before they upload.</span></div>}

      {jobs.length > 0 && (
        <UploadPanel jobs={jobs} lifted={selectMode && libraryView}
          retry={(j) => { patch(j.key, { state: "queued" }); pump([j]); }}
          cancel={cancel}
          close={() => setJobs((js) => js.filter((j) => j.state !== "done"))} />
      )}

      {selectMode && libraryView && (
        <div class="selbar" role="region" aria-label="Selection">
          <button class="btn secondary small" aria-label="Done" onClick={endSelect}><Icon name="x" size={18} /><span class="lbl">Done</span><span class="lbls">Done</span></button>
          <span class="selcount" aria-live="polite">{selected.size}<span class="selword"> selected</span></span>
          {listed().length > 1 && !narrow && (selected.size < listed().length
            ? <button class="btn secondary small selall" aria-label="Select all" onClick={selectAll}><Icon name="check" size={18} /><span class="lbl">Select all</span><span class="lbls">All</span></button>
            : <button class="btn secondary small selall" aria-label="Select none" onClick={() => setSelected(new Set())}><Icon name="x" size={18} /><span class="lbl">Select none</span><span class="lbls">None</span></button>)}
          {view.n !== "trash" && view.n !== "locked" && (() => {
            const picked = pickedItems();
            const allFav = picked.length > 0 && picked.every((i) => i.favorite);
            return <button class="btn secondary small" aria-label="Favorite" aria-pressed={allFav} title={allFav ? "Remove from favorites" : "Add to favorites"} disabled={picked.length === 0}
              onClick={() => favorite(picked.filter((i) => !!i.favorite === allFav).map((i) => i.id), !allFav)}><Icon name="heart" size={18} filled={allFav} /><span class="lbl">Favorite</span><span class="lbls">Favorite</span></button>;
          })()}
          {view.n !== "trash" && view.n !== "locked" && <button class="btn small" aria-label="Add to album" disabled={selected.size === 0} onClick={() => setPicker((v) => !v)} aria-expanded={picker}><Icon name="folderPlus" size={18} /><span class="lbl">Add to album</span><span class="lbls">Album</span></button>}
          {view.n === "album" && <button class="btn secondary small" aria-label="Remove from album" disabled={selected.size === 0} onClick={removeSelected}><Icon name="x" size={18} /><span class="lbl">Remove from album</span><span class="lbls">Remove</span></button>}
          {view.n !== "trash" && view.n !== "locked" && !narrow && <button class="btn secondary small" aria-label="Download as ZIP" disabled={selected.size === 0} onClick={() => zip(pickedItems(), "Cipherfilm")}><Icon name="download" size={18} /><span class="lbl">Download</span><span class="lbls">ZIP</span></button>}
          {view.n !== "trash" && view.n !== "locked" && <button class="btn secondary small" aria-label="More" aria-haspopup="menu" disabled={selected.size === 0 || !!moving}
            onClick={(e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setSelMore({ x: r.left, y: r.top - 8 }); }}><Icon name="more" size={18} /><span class="lbl">More</span><span class="lbls">More</span></button>}
          {view.n === "locked" && <button class="btn small" aria-label="Move out of locked folder" disabled={selected.size === 0 || !!moving} onClick={() => move([...selected], "library")}><Icon name="lock" size={18} /><span class="lbl">Move out of locked folder</span><span class="lbls">Move out</span></button>}
          {view.n === "locked" && <button class="btn secondary small" aria-label="Slideshow" disabled={selected.size === 0} onClick={() => startShow(listed().filter((i) => selected.has(i.id)))}><Icon name="slideshow" size={18} /><span class="lbl">Slideshow</span><span class="lbls">Show</span></button>}
          {view.n === "locked" && <button class="btn secondary small" aria-label="Download as ZIP" disabled={selected.size === 0} onClick={() => zip(pickedItems(), "Cipherfilm")}><Icon name="download" size={18} /><span class="lbl">Download</span><span class="lbls">ZIP</span></button>}
          {view.n === "locked" && <button class="btn secondary small" aria-label="Make a collage or animation" aria-haspopup="menu" disabled={selected.size < 2}
            onClick={(e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setCreateMenu({ x: r.left, y: r.top - 8 }); }}><Icon name="collage" size={18} /><span class="lbl">Make…</span><span class="lbls">Make</span></button>}
          {view.n === "locked" && (confirmPurge === "selected" && selected.size > 0 ? (
            <span class="moremenu"><span class="small">Delete {selected.size} forever?</span><button class="btn danger small" onClick={() => deleteLocked([...selected])}>Delete forever</button><KeepButton label="Keep" onClick={() => setConfirmPurge(null)} /></span>
          ) : (
            <button class="btn secondary small warn" aria-label="Delete forever…" disabled={selected.size === 0} onClick={() => setConfirmPurge("selected")}><Icon name="trash" size={18} /><span class="lbl">Delete forever…</span><span class="lbls">Delete</span></button>
          ))}
          {view.n !== "trash" && view.n !== "locked" && <button class="btn secondary small warn" aria-label="Move to trash" disabled={selected.size === 0} onClick={() => moveToTrash([...selected])}><Icon name="trash" size={18} /><span class="lbl">Move to trash</span><span class="lbls">Trash</span></button>}
          {view.n === "trash" && <button class="btn small" aria-label="Restore" disabled={selected.size === 0} onClick={() => restore([...selected])}><Icon name="restore" size={18} /><span class="lbl">Restore</span><span class="lbls">Restore</span></button>}
          {view.n === "trash" && (confirmPurge === "selected" && selected.size > 0 ? (
            <span class="moremenu"><span class="small">Delete {selected.size} forever?</span><button class="btn danger small" onClick={() => purge([...selected])}>Delete forever</button><KeepButton label="Keep" onClick={() => setConfirmPurge(null)} /></span>
          ) : (
            <button class="btn secondary small warn" aria-label="Delete forever…" disabled={selected.size === 0} onClick={() => setConfirmPurge("selected")}><Icon name="trash" size={18} /><span class="lbl">Delete forever…</span><span class="lbls">Delete</span></button>
          ))}
          {picker && (
            <AlbumPicker albums={albums} others={joinedTargets} onOther={(sh) => { setPicker(false); toShared(sh, [...selected]); }} onPick={addSelected} setError={setError}
              onCreated={async (a) => { setAlbums((x) => [...x, a]); await addSelected(a); }} />
          )}
        </div>
      )}

      {selMore && selectMode && libraryView && <ContextMenu x={selMore.x} y={selMore.y} title="More actions" onClose={() => setSelMore(null)} items={[
        view.n === "archive" ? { label: "Unarchive", icon: "archive", run: () => move([...selected], "library") } : { label: "Archive", icon: "archive", run: () => move([...selected], "archive") },
        { label: "Move to locked folder", icon: "lock", run: () => move([...selected], "locked") },
        { label: "Slideshow", icon: "slideshow", run: () => startShow(listed().filter((i) => selected.has(i.id))) },
        // on a phone the bar has no room for Download as well: it is here then
        ...(narrow ? [{ label: "Download as ZIP", icon: "download", run: () => zip(pickedItems(), "Cipherfilm") } as MenuItem] : []),
        { label: "Share…", icon: "share", run: () => setSharePhotos(pickedItems()) },
        ...createItems,
      ]} />}
      {createMenu && selectMode && view.n === "locked" && <ContextMenu x={createMenu.x} y={createMenu.y} title="Make" onClose={() => setCreateMenu(null)} items={createItems} />}
      {creating && <Creator kind={creating.kind} items={creating.items} onClose={() => setCreating(null)}
        onCreated={async (_id, locked) => {
          endSelect();
          await refreshItems(); refreshUsage();
          const what = creating.kind === "collage" ? "Collage" : "Animation";
          setNote({ text: locked ? `${what} added to the locked folder.` : `${what} added to your library.` });
        }} />}
      {shareAlbumFor && (
        <ShareAlbumDialog album={{ id: shareAlbumFor.id, name: shareAlbumFor.name }} items={(items ?? []).filter((i) => shareAlbumFor.itemIds.includes(i.id))}
          onInvite={() => inviteToAlbum(shareAlbumFor)} onClose={() => setShareAlbumFor(null)} />
      )}
      {ctx && libraryView && <ContextMenu x={ctx.x} y={ctx.y} title={ctx.kind === "album" ? "Album actions" : "Photo actions"} items={ctxItems()} onClose={() => setCtx(null)} />}
      {addShared && (
        <AddDialog share={addShared.share} items={addShared.items} onClose={() => setAddShared(null)}
          onDone={async ({ plan, places }) => {
            let n: number;
            try { n = await addToShared(addShared.share, plan, places); } catch (e) {
              if (e instanceof KeyRenewing) { setAddShared(null); setNote({ text: e.message }); return; } // a wait, not an error
              throw e;
            }
            await refreshAlbums(); endSelect(); setAddShared(null); setNote({ text: n ? `Added ${n} to “${addShared.share.name}”.` : "Nothing was added." }); }} />
      )}
      {sharePhotos && (
        <SharePhotosDialog items={sharePhotos} shares={shares}
          // only where there is somewhere to add them: a shared album that takes them, or an own album to share
          albums={sharingOn() && (addTargets(shares).length || albums.some((a) => !ownShare(a.id))) ? albums : false}
          onClose={() => setSharePhotos(null)}
          onShared={(sh) => { const list = sharePhotos; setSharePhotos(null); toShared(sh, list.map((i) => i.id)); }}
          onAlbum={(a) => void shareOwnAlbum(a, sharePhotos.map((i) => i.id))} />
      )}
      {shareOwn && (
        <AddDialog share={{ id: shareOwn.album.id, name: shareOwn.album.name } as Share} items={shareOwn.items} sharing onClose={() => setShareOwn(null)}
          onDone={async ({ plan, places }) => {
            const sh = await shareAlbumNow(shareOwn.album, plan, places);
            setShareOwn(null); closeLb(); await refreshAlbums();
            setInviteNext(sh.id); go({ n: "shared", id: sh.id });
          }} />
      )}
      {help && <ShortcutsHelp onClose={() => setHelp(false)} />}
      {report && <ReportDialog serverVersion={mem.me?.server_version} onClose={() => setReport(false)} />}

      {reviewMenu !== null && (
        <ReviewsDialog doc={reviews.doc} error={reviews.error} start={reviewMenu === "list" ? undefined : reviewMenu}
          count={async (query) => (await findFor(query)).length} onPlay={playReview} onClose={() => setReviewMenu(null)} />
      )}
      {playing && items && (
        <ReviewStory review={playing.r} picked={playing.picked} total={playing.total} covered={lb !== null} onClose={() => setPlaying(null)}
          onEdit={() => { const r = playing.r; setPlaying(null); setReviewMenu(r); }} onOpenPhoto={(list, i) => { setMemList(list); openLb(i); }} />
      )}
      {story !== null && items && (
        <Story year={story} items={items} people={recapPeople} trips={trips} covered={lb !== null} onClose={() => setStory(null)}
          onOpenPhoto={(list, i) => { setMemList(list); openLb(i); }} onOpenPerson={(key) => { setStory(null); openPerson(key); }}
          onAllHighlights={() => { const year = story; setStory(null); go({ n: "recap", year }); }} />
      )}
      {lb !== null && libraryView && lbList[lb] && (
        <Lightbox found={view.n === "locked" ? undefined : textFound} items={lbList} index={lb} onIndex={setLb} onClose={closeLb} onPerson={(key) => { closeLb(); openPerson(key); }}
          onEdited={view.n === "trash" || view.n === "locked" ? undefined : (id) => { follow.current = { id, old: lbList.find((x) => x.id === id) }; refreshItems(); }}
          onFavorite={view.n === "trash" || view.n === "locked" ? undefined : (it) => favorite([it.id], !it.favorite)}
          onMap={view.n === "locked" ? undefined : () => { closeLb(); go({ n: "map" }); }}
          people={view.n === "locked" ? undefined : people}
          onSlideshow={view.n === "trash" ? undefined : (i) => startShow(lbList, lbList[i]?.id, true)}
          onShare={view.n === "trash" || view.n === "locked" || !sharingOn() ? undefined : (it) => setSharePhotos([it])}
          action={view.n === "locked"
            ? { label: "Move out of locked folder", icon: "lock", run: async (it) => { await move([it.id], "library"); closeLb(); } }
            : view.n === "trash"
            ? { label: "Restore", run: async (it) => { await restore([it.id]); closeLb(); setTimeout(() => document.getElementById("main")?.focus(), 60); } }
            : { label: "Move to trash", run: async (it) => { await moveToTrash([it.id]); closeLb(); setTimeout(() => document.getElementById("main")?.focus(), 60); } }}
          canAct={(it) => !it.theirs}
          keep={theirs.length ? { can: (it) => !!it.theirs && !!mem.me && keepable(it, mem.me.user.id), run: async (it) => { await saveToLibrary(it); setNote({ text: "Saved to your library." }); await refreshItems(); } } : undefined} />
      )}
      {show && libraryView && (
        <Slideshow items={show.list} start={show.start} locked={show.locked} onClose={(last) => {
          // started in the viewer: it comes back on the photo the show ended on
          if (show.fromLb && last && lb !== null) { const i = lbList.findIndex((x) => x.id === last); if (i >= 0) setLb(i); }
          if (history.state?.cfShow) history.back(); else setShow(null);
        }} />
      )}
    </div>
  );
}

/** The end of a page of search results: the next page comes when it scrolls into view (or on the button). */
function MoreResults(p: { onMore: () => void }) {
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

const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const duration = (sec: number) => (sec < 60 ? "under a minute" : sec < 3600 ? `about ${Math.round(sec / 60)} min` : `about ${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min`);
const ROWS = 60; // a big import lists the files that matter now, not thousands of rows

/** Uploads in a corner window, as in other apps: one line with the overall state, the files below, collapsible.
 *  Built for long runs: speed and time left come from the last half minute, and any file can be cancelled. */
function UploadPanel(p: { jobs: Job[]; lifted: boolean; retry: (j: Job) => void; cancel: (keys: number[]) => void; close: () => void }) {
  const [open, setOpen] = useState(true);
  const samples = useRef<{ t: number; b: number }[]>([]);
  const unfinished = p.jobs.filter((j) => j.state !== "done");
  const running = unfinished.filter((j) => j.state !== "error");
  const failed = unfinished.filter((j) => j.state === "error");
  const done = p.jobs.length - unfinished.length;
  const total = p.jobs.reduce((a, j) => a + j.file.size, 0);
  const sent = p.jobs.reduce((a, j) => a + (j.state === "done" ? j.file.size : Math.min(j.done, j.file.size)), 0);

  // bytes per second over the last 30 seconds
  const now = Date.now();
  const sm = samples.current;
  if (!sm.length || sm[sm.length - 1].b !== sent) sm.push({ t: now, b: sent });
  while (sm.length > 2 && now - sm[0].t > 30_000) sm.shift();
  const rate = running.length && sm.length > 1 && now - sm[0].t > 3000 ? (sent - sm[0].b) / ((now - sm[0].t) / 1000) : 0;
  const left = rate > 0 ? (total - sent) / rate : 0;

  // when everything finished cleanly, the window goes away by itself after a moment
  useEffect(() => {
    if (unfinished.length || !done) return;
    const t = setTimeout(p.close, 6000);
    return () => clearTimeout(t);
  }, [unfinished.length, done]);

  const title = running.length
    ? `Uploading ${running.length === 1 ? "1 file" : `${running.length} files`}`
    : failed.length ? `${failed.length === 1 ? "1 upload" : `${failed.length} uploads`} stopped` : `${done === 1 ? "1 file" : `${done} files`} uploaded`;
  const detail = running.length
    ? [`${bytes(sent)} of ${bytes(total)}`, rate > 0 && `${bytes(rate)}/s`, rate > 0 && `${duration(left)} left`].filter(Boolean).join(" · ")
    : done ? "Encrypted and uploaded" : "";
  const pct = total ? Math.round((sent / total) * 100) : 0;
  const rows = [...unfinished.filter((j) => j.state === "working"), ...failed, ...unfinished.filter((j) => j.state === "queued")];

  return (
    <section class={"uploadpanel" + (p.lifted ? " lifted" : "") + (open ? "" : " closed")} aria-label="Uploads">
      <header class="uphead">
        <div class="uptitle">
          <strong>{title}</strong>
          {detail && <span class="small">{detail}</span>}
        </div>
        <button class="iconbtn" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-label={open ? "Collapse uploads" : "Show uploads"}><span class={"upchev" + (open ? "" : " up")}><Icon name="chevdown" size={20} /></span></button>
        {running.length ? (
          <button class="iconbtn" onClick={() => p.cancel(unfinished.map((j) => j.key))} aria-label="Cancel all uploads" title="Cancel all"><Icon name="x" size={20} /></button>
        ) : (
          <button class="iconbtn" onClick={() => (failed.length ? p.cancel(failed.map((j) => j.key)) : p.close())} aria-label="Close" title="Close"><Icon name="x" size={20} /></button>
        )}
      </header>
      {running.length > 0 && (
        <div class="track uptrack" role="progressbar" aria-label="Upload progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><div class="fill" style={{ width: `${pct}%` }} /></div>
      )}
      {open && unfinished.length > 0 && (
        <ul class="jobs">
          {rows.slice(0, ROWS).map((j) => {
            const jp = Math.round((j.done / j.total) * 100);
            return (
              <li key={j.key}>
                <div class="jobhead">
                  <span class="jobname" dir="auto" title={j.name}>{j.name}</span>
                  <button class="iconbtn tiny" onClick={() => p.cancel([j.key])} aria-label={`Cancel ${j.name}`} title="Cancel"><Icon name="x" size={16} /></button>
                </div>
                <span class="small jobstate">
                  {j.state === "queued" ? `Waiting · ${bytes(j.file.size)}` : j.state === "error" ? "Stopped" : `Encrypting and uploading · ${bytes(Math.min(j.done, j.file.size))} of ${bytes(j.file.size)}`}
                </span>
                {j.state !== "queued" && (
                  <div class="track" role="progressbar" aria-label={`Upload progress for ${j.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={jp}>
                    <div class={"fill" + (j.state === "error" ? " err" : "")} style={{ width: `${jp}%` }} />
                  </div>
                )}
                {j.error && <p class="error" role="alert">{j.error}{j.retryable ? " It continues by itself once the server is reachable." : ""} <button class="link" onClick={() => p.retry(j)}>Try again</button></p>}
              </li>
            );
          })}
          {rows.length > ROWS && <li class="jobnote small">and {rows.length - ROWS} more waiting</li>}
          {running.length > 0 && <li class="jobnote small">Keep this page open until uploads finish. A stopped upload resumes where it left off.</li>}
        </ul>
      )}
    </section>
  );
}

function NewAlbumForm(p: { onCreated: (a: Album) => void; setError: (m: string) => void; label?: string }) {
  const [name, setName] = useState("");
  const { busy, error, run } = useAction();
  return (
    <form class="inline" onSubmit={(e) => { e.preventDefault(); if (!name.trim()) return; run(async () => { p.onCreated(await createAlbum(name)); setName(""); }); }}>
      <Field label="New album name" id={"new-album-" + (p.label ?? "x")} value={name} onInput={setName} autocomplete="off" required={false} />
      {error && <p class="error" role="alert">{error}</p>}
      <Submit busy={busy} label="Create album" busyLabel="Creating…" />
    </form>
  );
}

function AlbumList(p: { shared: (id: string) => boolean; onContext: (id: string, e: MouseEvent) => void; albums: Album[]; items: Item[]; hidden: Set<string>; dropTarget: (a: Album) => Record<string, unknown>; onOpen: (id: string) => void; onCreated: (a: Album) => void; setError: (m: string) => void }) {
  const byId = useMemo(() => new Map(p.items.map((i) => [i.id, i])), [p.items]);
  return (
    <div>
      {p.albums.length === 0 ? (
        <section class="panel empty fit"><span class="emptyicon"><Icon name="albums" size={32} /></span><h2>No albums yet</h2><p>Album names are encrypted too. A photo can be in many albums.</p></section>
      ) : (
        <ul class="albums" aria-label="Albums">
          {p.albums.map((a) => {
            const cover = a.itemIds.map((id) => byId.get(id)).find((i) => i && !i.broken);
            // the locked folder's items stay in the album but aren't shown, nor counted
            const n = a.itemIds.filter((id) => !p.hidden.has(id)).length;
            return (
              <li key={a.id}>
                <button class="albumcard" onClick={() => p.onOpen(a.id)} onContextMenu={(e) => { e.preventDefault(); p.onContext(a.id, e); }} {...(p.dropTarget(a) as object)}>
                  <span class="cover">{cover ? <Tile plain item={cover} selectMode={false} selected={false} onOpen={() => {}} onToggle={() => {}} /> : <span class="ph" aria-hidden="true" />}</span>
                  <span class="aname" dir="auto">{a.name}</span>
                  <span class="small">{p.shared(a.id) && <><Icon name="users" size={14} /><span class="sr">Shared. </span></>}{n} {n === 1 ? "item" : "items"}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <section class="panel"><h2>Create an album</h2><NewAlbumForm onCreated={p.onCreated} setError={p.setError} label="list" /></section>
    </div>
  );
}

function AlbumPicker(p: { albums: Album[]; others: Share[]; onOther: (s: Share) => void; onPick: (a: Album) => void; onCreated: (a: Album) => void; setError: (m: string) => void }) {
  return (
    <div class="picker">
      {p.albums.length + p.others.length > 0 && (
        <ul class="pickerlist" aria-label="Choose an album">
          {p.albums.map((a) => <li key={a.id}><button class="btn secondary small" onClick={() => p.onPick(a)}>{a.name}</button></li>)}
          {p.others.map((s) => <li key={s.id}><button class="btn secondary small" onClick={() => p.onOther(s)}><Icon name="users" size={16} />{s.name}</button></li>)}
        </ul>
      )}
      <NewAlbumForm onCreated={p.onCreated} setError={p.setError} label="picker" />
    </div>
  );
}

function AlbumHeader(p: { album: Album; count: number; onZip: () => void; onShare: () => void; onRename: (n: string) => void; onDeleted: () => void; setError: (m: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(p.album.name);
  const [confirm, setConfirm] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <header class="albumhead">
      {editing ? (
        <form class="inline" onSubmit={(e) => { e.preventDefault(); run(async () => { p.onRename(await renameAlbum(p.album.id, name)); setEditing(false); requestAnimationFrame(() => document.querySelector<HTMLElement>(".pagetitle")?.focus()); }); }}>
          <Field label="Album name" id="rename-album" value={name} onInput={setName} autocomplete="off" autofocus />
          {error && <p class="error" role="alert">{error}</p>}
          <div class="row"><Submit busy={busy} label="Save name" busyLabel="Saving…" /><button type="button" class="btn secondary" onClick={() => { setEditing(false); setName(p.album.name); }}>Cancel</button></div>
        </form>
      ) : (
        <>
          <div class="row">
            <button class="btn secondary small" onClick={p.onShare}><Icon name="share" size={18} />Share…</button>
            {p.count > 0 && <button class="btn secondary small" onClick={p.onZip}><Icon name="download" size={18} />Download as ZIP</button>}
            <MoreActions label="More album actions" items={[
              { label: "Rename", icon: "edit", run: () => setEditing(true) },
              { label: "Delete album…", icon: "trash", danger: true, run: () => setConfirm(true) },
            ]} />
          </div>
        </>
      )}
      {confirm && (
        <div class="warning" role="alertdialog" aria-label="Delete this album?">
          <p><strong>Delete “{p.album.name}”?</strong> The photos and videos stay in your library.</p>
          <div class="row">
            <button class="btn danger small" onClick={async () => { try { await deleteAlbum(p.album.id); p.onDeleted(); } catch (e) { p.setError(msg(e)); } }}>Delete album</button>
            <KeepButton label="Keep it" onClick={() => setConfirm(false)} />
          </div>
        </div>
      )}
    </header>
  );
}

