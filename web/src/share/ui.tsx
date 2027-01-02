// Shared albums on screen (docs/SHARING.md §3, §7.2): invitations, the albums others share with this account, a shared
// album's page (its photos, adding, leaving, the owner's people panel), Verify encryption (verify.tsx), and the question before
// photos go in (places off by default, §3.6). The store is shares.ts; the people's keys are pinned in contacts.ts.
// Links (WP5): the owner's Share dialog (PeoplePanel) shows them in their own section (links.tsx, loaded lazily), so
// a shared album has one Share dialog for its people and its links.
import { errMsg as msg, plural } from "../shared/format";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, ApiError } from "../api";
import { Icon, type IconName } from "../icons";
import { Loading } from "../loader";
import { lazy } from "../lazy";
import { ErrorLine, Field, KeepButton, Submit, useAction } from "../components";
import { Timeline } from "../grid";
import { MoreActions } from "../ctxmenu";
import { loadItems, type Item } from "../items";
import { mainGrid } from "../edit/folders";
import { downloadItems } from "../downloads";
import { addToAlbum, removeFromAlbum, deleteAlbum, renameAlbum } from "../albums";
import { mem } from "../state";
import { onSigState, sigState } from "../sigkey";
import { ROLE, type Role } from "../crypto/share";
import { MAX_PARTNER_MEMBERS } from "../partner";
import { keepable, saveAllToLibrary, saveToLibrary } from "./keep";
import { partnerInTimeline, setPartnerInTimeline } from "./partnertimeline";
import type { Identity, PublicKeys } from "../crypto/contacts";
import { checkIdentity, pinContact } from "../contacts";
import { VerifyPanel } from "./verify";
import {
  accept, addPlanned, createShare, invite, KeyRenewing, leave, loadShareItems, loadShares, missingFromShare, onShares, withoutLocked, placesDefault, planAdd, rememberPlaces,
  removeFromShare, removeMember, renameShare, rotate, setRole, sharesNow, stopSharing, addable, keepPicked, type AddPlan, type Member, type Share,
} from "../shares";
import { blockedInvite } from "./safety";
import { ReportForm, usePersonSafety, type AfterBlock } from "./safetyui";
import { AlbumComments, socialFor } from "./comments";
import { restoreFocus } from "../focus";

const Lightbox = lazy(() => import("../lightbox").then((m) => m.Lightbox), () => <div class="lightbox lbwait"><Loading stage label="Opening the viewer…" /></div>);
const Slideshow = lazy(() => import("../slideshow").then((m) => m.Slideshow), () => <div class="lightbox lbwait"><Loading stage label="Opening the slideshow…" /></div>);
const roleText = (r: Role | "owner" | "view" | "add") => (r === "owner" ? "Owner" : r === ROLE.add || r === "add" ? "Can view and add" : "Can view");

/** The album's links in the owner's people panel (links.tsx, loaded when the panel opens). */
const AlbumLinksPanel = lazy(() => import("./links").then((m) => m.AlbumLinksPanel), () => <Loading inline label="Loading links…" />);

/** Whether the server has sharing (an older one doesn't send /api/me's "sharing"), and it is on for the account. */
export const sharingHere = () => mem.me?.sharing !== undefined;
export const sharingOn = () => mem.me?.sharing === true;

/** The shares, kept current: loaded on first use and when another device changes them ("shares" live update). */
export function useShares(): { shares: Share[] | null; error: string; reload: () => Promise<void> } {
  const [shares, setShares] = useState<Share[] | null>(() => sharesNow());
  const [error, setError] = useState("");
  const reload = () => (sharingHere() ? loadShares().then(() => setError(""), (e) => setError(msg(e))) : Promise.resolve());
  useEffect(() => {
    const off = onShares(() => setShares(sharesNow()));
    if (!sharesNow()) void reload();
    return off;
  }, []);
  return { shares, error, reload };
}

// ---- dialogs ----

/** A sharing dialog: a centred dialog on a desktop (cols: two columns side by side), a sheet from the bottom on a phone. */
export function Dialog(p: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean; cols?: boolean; icon?: IconName; class?: string }) {
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dlg.current!.showModal();
    return () => setTimeout(() => { if (opener?.isConnected) restoreFocus(opener); });
  }, []);
  return (
    <dialog ref={dlg} class={"helpdlg sharedlg sheet" + (p.wide ? " wide" : p.cols ? " cols" : "") + (p.class ? " " + p.class : "")} aria-label={p.title} onCancel={(e) => { e.preventDefault(); p.onClose(); }}>
      <div class="helphead"><h2><Icon name={p.icon ?? "users"} />{p.title}</h2><button class="iconbtn" aria-label="Close" onClick={p.onClose}><Icon name="x" /></button></div>
      {p.children}
    </dialog>
  );
}

/** Verify encryption with one person (§2.6, verify.tsx) in a dialog of its own. */
export function VerifyDialog(p: { id: Identity | null; email: string; onClose: () => void; onVerified?: () => void; why?: "new" }) {
  return (
    <Dialog title="Verify encryption" icon="shield" class="verifydlg" onClose={p.onClose}>
      <VerifyPanel id={p.id} email={p.email} why={p.why} onVerified={p.onVerified} onClose={p.onClose} />
    </Dialog>
  );
}

// ---- invitations ----

export function Invitations(p: { shares: Share[]; onOpen: (id: string) => void; setNote: (t: string) => void }) {
  const list = p.shares.filter((s) => s.state === "invited");
  const [comparing, setComparing] = useState<Share | null>(null);
  const [busyId, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!list.length) return null;
  const act = async (s: Share, f: () => Promise<void>) => { setBusy(s.id); setError(""); try { await f(); } catch (e) { setError(msg(e)); } finally { setBusy(""); } };
  return (
    <section class="panel invitations" aria-labelledby="inv-share-h">
      <h2 id="inv-share-h"><Icon name="bell" />{list.length === 1 ? "An invitation" : "Invitations"}</h2>
      <ErrorLine text={error} />
      <ul class="people">
        {list.map((s) => <InvitationRow key={s.id} s={s} busy={busyId === s.id} act={act} onCompare={() => setComparing(s)} onOpen={p.onOpen} setNote={p.setNote} />)}
      </ul>
      {comparing?.owner.id && <VerifyDialog id={comparing.owner.id} email={comparing.owner.email} onClose={() => setComparing(null)} onVerified={() => { void loadShares(); }} />}
    </section>
  );
}

function InvitationRow(p: { s: Share; busy: boolean; act: (s: Share, f: () => Promise<void>) => Promise<void>; onCompare: () => void; onOpen: (id: string) => void; setNote: (t: string) => void }) {
  const { s } = p;
  // blocking the person declines their invitation (the server does it, as a decline): it leaves the list
  const safety = usePersonSafety({ userId: s.owner.userId, email: s.owner.email, shareId: s.id, setNote: p.setNote, onBlocked: () => { void loadShares(); } });
  return (
    <li class="person">
      <span class="avatar" aria-hidden="true">{s.owner.email.slice(0, 1).toUpperCase()}</span>
      <div class="pmain">
        {s.problem === "unverified" ? (
          <p class="warning small" role="alert">An invitation from <strong class="email">{s.owner.email}</strong> couldn't be verified: it may not come from them. Decline it, and ask them another way.</p>
        ) : s.problem === "changed_key" ? (
          <p class="warning small" role="alert"><strong class="email">{s.owner.email}</strong>'s sharing key has changed since you last shared. Verify the new key before you accept.</p>
        ) : (
          s.kind === "partner" ? (
            <>
              <strong><span class="email">{s.owner.email}</span>'s library</strong>
              <span class="small"><span class="email">{s.owner.email}</span> wants to share their library with you. You can view it; it doesn't count toward your storage.{s.owner.compared ? " Verified in person." : ""}</span>
            </>
          ) : (
          <>
            <strong dir="auto">“{s.name}”</strong>
            <span class="small"><span class="email">{s.owner.email}</span> invited you. {roleText(s.role)}.{s.owner.compared ? " Verified in person." : ""}</span>
          </>
          )
        )}
        {safety.panel}
      </div>
      <div class="pactions">
        {(s.problem === "changed_key" || (!s.problem && !s.owner.compared)) && s.owner.id && <button class="btn secondary small" onClick={p.onCompare}><Icon name="shield" size={18} />Verify encryption</button>}
        {!s.problem && <button class="btn small" disabled={p.busy} onClick={() => p.act(s, async () => { await accept(s); p.setNote(s.kind === "partner" ? `You can now see ${s.owner.email}'s library.` : `You joined “${s.name}”.`); p.onOpen(s.id); })}><Icon name="check" size={18} />Accept</button>}
        <button class="btn secondary small" disabled={p.busy} onClick={() => p.act(s, async () => { await leave(s); p.setNote("Invitation declined."); })}><Icon name="x" size={18} />Decline</button>
        <MoreActions label={`More for ${s.owner.email}`} items={safety.items} />
      </div>
    </li>
  );
}

/** The albums others share with this account (joined), as cards. */
export function SharedWithMe(p: { shares: Share[]; onOpen: (id: string) => void }) {
  const list = p.shares.filter((s) => s.state === "joined" && (s.kind === "album" || s.kind === "partner"));
  if (!list.length) return null;
  return (
    <section aria-labelledby="shared-h">
      <h2 class="sethead" id="shared-h">Shared with you</h2>
      <ul class="albums" aria-label="Shared with you">
        {list.map((s) => (
          <li key={s.id}>
            <button class="albumcard" onClick={() => p.onOpen(s.id)}>
              <span class="cover"><span class="ph" aria-hidden="true"><Icon name="users" size={28} /></span></span>
              <span class="aname" dir="auto">{s.problem ? "Album that couldn't be verified" : s.kind === "partner" ? `${s.owner.email}'s library` : s.name}</span>
              <span class="small">{s.problem ? s.owner.email : `${s.owner.email} · ${plural(s.itemCount, "item")}`}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---- adding photos ----

/** The photos about to go into a share, each shown and picked (docs/SHARING.md §3.4): the list may come from the
 *  server's album list, which isn't authenticated, so only the photos the person keeps selected here go in. All are
 *  selected at first; a click leaves one out. `items`: those that can go in (addable). */
export function PickPhotos(p: { items: Item[]; picked: Set<string>; onPicked: (s: Set<string>) => void; label: string }) {
  const toggle = (id: string) => { const n = new Set(p.picked); n.has(id) ? n.delete(id) : n.add(id); p.onPicked(n); };
  const all = p.picked.size === p.items.length;
  return (
    <div class="pickphotos" role="group" aria-label={p.label}>
      <div class="row pickhead">
        <span class="small">{all ? `All ${plural(p.items.length, "photo")} selected. Click a photo to leave it out.` : `${p.picked.size} of ${plural(p.items.length, "photo")} selected.`}</span>
        <button type="button" class="link" onClick={() => p.onPicked(all ? new Set() : new Set(p.items.map((i) => i.id)))}>{all ? "Deselect all" : "Select all"}</button>
      </div>
      <div class="pickgrid"><Timeline items={p.items} selectMode selected={p.picked} onToggle={(id) => toggle(id)} onOpen={(id) => toggle(id)} /></div>
    </div>
  );
}

/** PickPhotos' state: the addable photos of `items`, all selected when the dialog opens; a later change of the list
 *  keeps what the person left out, and photos new to it start unselected (keepPicked). */
export function usePicked(items: Item[]): { choosable: Item[]; picked: Set<string>; setPicked: (s: Set<string>) => void; chosen: Item[] } {
  const choosable = useMemo(() => items.filter((i) => !i.broken && addable(i)), [items]);
  const ids = choosable.map((i) => i.id).join(",");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(choosable.map((i) => i.id)));
  const first = useRef(ids);
  useEffect(() => { if (first.current !== ids) { first.current = ids; setPicked((prev) => keepPicked(prev, choosable.map((i) => i.id))); } }, [ids]);
  const chosen = useMemo(() => choosable.filter((i) => picked.has(i.id)), [choosable, picked]);
  return { choosable, picked, setPicked, chosen };
}

/** The question before own photos go into a shared album (§3.6): which photos (each shown, all selected, any can be
 *  left out), places off by default (remembered in this browser), what that means for the originals, and for videos
 *  whose file holds a place, share or leave out. Only the photos still selected are planned and added. */
export function AddDialog(p: { share: Share; items: Item[]; uploads?: { videos: boolean }; sharing?: boolean; onDone: (r: { plan: AddPlan; places: boolean; videos: "share" | "leave" }) => Promise<void>; onClose: () => void }) {
  const [places, setPlaces] = useState(placesDefault);
  const [videos, setVideos] = useState<"share" | "leave">("leave");
  const { choosable, picked, setPicked, chosen } = usePicked(p.items);
  const plan = useMemo(() => ({ ...planAdd(chosen, places, videos), skipped: p.items.length - choosable.length }), [chosen, choosable, p.items, places, videos]);
  const { busy, error, run } = useAction();
  const n = p.uploads ? 0 : plan.add.length;
  const askVideos = !places && (p.uploads ? p.uploads.videos : plan.videosWithPlace > 0);
  return (
    <Dialog title={p.sharing ? `Share “${p.share.name}”` : `Add to “${p.share.name}”`} wide={!p.uploads && choosable.length > 0} onClose={p.onClose}>
      <p>{p.uploads ? "New photos are encrypted here, added to your library, and then to this album." : `${plural(n, "photo")} will be ${p.sharing ? "shared" : "added"}.`} Everyone in the album can see them.</p>
      {!p.uploads && choosable.length > 0 && <PickPhotos items={choosable} picked={picked} onPicked={setPicked} label={p.sharing ? "Photos to share" : "Photos to add"} />}
      <label class="check">
        <input type="checkbox" checked={places} onChange={(e) => setPlaces((e.target as HTMLInputElement).checked)} />
        <span><strong>Include places</strong><span class="small"> Where each photo was taken. Off: the album shows no places.</span></span>
      </label>
      {!places && !p.uploads && plan.withoutOriginal > 0 && <p class="hint">{plural(plan.withoutOriginal, "photo")} {plan.withoutOriginal === 1 ? "goes" : "go"} in as a full-size copy without the original file, which may hold the place.</p>}
      {!places && p.uploads && <p class="hint">Photos that may hold a place in their file go in as a full-size copy without it.</p>}
      {askVideos && (
        <fieldset class="choice">
          <legend>{p.uploads ? "Videos with a place" : `${plural(plan.videosWithPlace, "video")} that may hold a place`}</legend>
          <p class="small">A video can't be shared without its file, and the file may hold the place.</p>
          <label class="check"><input type="radio" name="vids" checked={videos === "share"} onChange={() => setVideos("share")} /><span>Share {p.uploads || plan.videosWithPlace > 1 ? "them" : "it"} anyway, with the place</span></label>
          <label class="check"><input type="radio" name="vids" checked={videos === "leave"} onChange={() => setVideos("leave")} /><span>Leave {p.uploads || plan.videosWithPlace > 1 ? "them" : "it"} out</span></label>
        </fieldset>
      )}
      {!p.uploads && plan.skipped > 0 && <p class="small">{plural(plan.skipped, "item")} can't be added: locked, unreadable, or not yours.</p>}
      <ErrorLine text={error} />
      <div class="row">
        <button class="btn" disabled={busy || (!p.uploads && n === 0)} onClick={() => run(async () => { rememberPlaces(places); await p.onDone({ plan, places, videos }); })}>{busy ? (p.sharing ? "Sharing…" : "Adding…") : p.uploads ? "Choose files" : p.sharing ? "Share" : "Add"}</button>
        <button class="btn secondary" onClick={p.onClose}>Cancel</button>
      </div>
    </Dialog>
  );
}

/** Adds as planned, and, in the owner's own album, to the album too (a video left out stays out of both). */
export async function addToShared(share: Share, plan: AddPlan, places: boolean): Promise<number> {
  const n = await addPlanned(share, plan, places);
  if (share.state === "owner" && n) await addToAlbum(share.id, plan.add.map((a) => a.it.id));
  return n;
}

/** The shared albums a photo can go into from the viewer: own shared albums and those this account joined with the
 *  right to add (view-only ones are left out), not one that failed its checks. */
export const addTargets = (shares: Share[] | null): Share[] =>
  (shares ?? []).filter((s) => s.kind === "album" && !s.problem && s.canAdd && (s.state === "owner" || s.state === "joined"))
    .sort((a, b) => a.name.localeCompare(b.name));

/** Where photos can go from the Share dialog (share/sharedlg.tsx): a shared album to add to, or one of the own albums
 *  that isn't shared yet (then the whole album is shared, and people are invited next). */
export function ShareTargets(p: { shares: Share[] | null; albums: { id: string; name: string }[]; onShared: (s: Share) => void; onAlbum: (a: { id: string; name: string }) => void }) {
  const targets = addTargets(p.shares);
  const shared = new Set((p.shares ?? []).map((s) => s.id));
  const own = p.albums.filter((a) => !shared.has(a.id)).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div class="targets">
      <section aria-labelledby="tg-shared">
        <h4 id="tg-shared">Shared albums</h4>
        {targets.length === 0 ? <p class="small">No shared albums you can add to yet.</p> : (
          <ul class="targetlist">
            {targets.map((s) => (
              <li key={s.id}><button class="target" onClick={() => p.onShared(s)}>
                <Icon name="users" size={20} />
                <span class="tmain"><strong dir="auto">{s.name}</strong><span class="small">{s.state === "owner" ? `Yours · ${plural(s.members.filter((m) => m.state === "joined").length, "person", "people")}` : <>Shared by <span class="email">{s.owner.email}</span></>}</span></span>
              </button></li>
            ))}
          </ul>
        )}
      </section>
      {own.length > 0 && (
        <section aria-labelledby="tg-own">
          <h4 id="tg-own">Share one of your albums</h4>
          <p class="small">The album and everything in it is shared, then you choose whom to invite.</p>
          <ul class="targetlist">
            {own.map((a) => (
              <li key={a.id}><button class="target" onClick={() => p.onAlbum(a)}>
                <Icon name="albums" size={20} />
                <span class="tmain"><strong dir="auto">{a.name}</strong></span>
              </button></li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Picks own photos from the library for a shared album. */
function LibraryPicker(p: { library: Item[]; exclude: Set<string>; onPick: (items: Item[]) => void; onClose: () => void }) {
  const list = useMemo(() => mainGrid(p.library).filter((i) => !i.broken && !p.exclude.has(i.id)), [p.library, p.exclude]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <Dialog title="Choose from your library" wide onClose={p.onClose}>
      {list.length === 0 ? <p>Everything in your library is in this album already.</p> : (
        <div class="pickgrid"><Timeline items={list} selectMode selected={sel} onToggle={(id) => toggle(id)} onOpen={(id) => toggle(id)} /></div>
      )}
      <div class="row">
        <button class="btn" disabled={!sel.size} onClick={() => p.onPick(list.filter((i) => sel.has(i.id)))}>{sel.size ? `Next (${sel.size})` : "Next"}</button>
        <button class="btn secondary" onClick={p.onClose}>Cancel</button>
      </div>
    </Dialog>
  );
}

// ---- the owner's people panel ----

/** What to offer after blocking someone in an album: a block takes no one out of it. */
function afterBlock(share: Share, email: string, removeThem: () => void, onLeft: () => void, setNote: (t: string) => void): AfterBlock {
  return share.state === "owner"
    ? { label: "Remove from this album", text: `Blocking doesn't take ${email} out of this album. Remove them to stop them seeing it.`, run: async () => removeThem() }
    : { label: "Leave this album", text: `Blocking doesn't take ${email} out of this album. Leave it to stop seeing what they add.`, run: async () => { await leave(share); setNote(`You left “${share.name}”.`); onLeft(); } };
}

function MemberRow(p: { share: Share; m: Member; onCompare: (id: Identity, changed: boolean) => void; onChanged: () => void; setNote: (t: string) => void; added: number; onLeft: () => void }) {
  const { m, share } = p;
  const owner = share.state === "owner";
  const [confirm, setConfirm] = useState(false);
  const [progress, setProgress] = useState("");
  const { busy, error, run } = useAction();
  const safety = usePersonSafety({ userId: m.userId, email: m.email, shareId: share.id, setNote: p.setNote, after: m.state === "left" ? undefined : afterBlock(share, m.email, () => setConfirm(true), p.onLeft, p.setNote) });
  return (
    <li class="person">
      <span class="avatar" aria-hidden="true">{m.email.slice(0, 1).toUpperCase()}</span>
      <div class="pmain">
        <strong class="email">{m.email}{m.self ? " (you)" : ""}</strong>
        <span class="pmeta">
          {/* the owner changes the role in the menu beside, which already shows it */}
          {!(owner && !m.self && m.state !== "left" && share.kind !== "partner") && <span class="pill">{roleText(m.role)}</span>}
          {m.state === "invited" && <span class="pill invited">Invited</span>}
          {m.state === "left" && <span class="pill disabled">Left</span>}
          {m.status === "unverified" && <span class="pill disabled">Key not verified</span>}
          {m.status === "changed" && <span class="pill disabled">Key changed</span>}
          {m.compared && m.status !== "changed" && <span class="pill active">Verified</span>}
          {!m.self && safety.blocked && <span class="pill disabled">Blocked</span>}
        </span>
        {m.status === "changed" && <p class="warning small">Their sharing key isn't the one you shared with. Verify the new key; to share with it, remove them and invite them again.</p>}
        {confirm && (
          <div class="warning" role="alertdialog" aria-label={`Remove ${m.email}?`}>
            <p><strong>Remove {m.email}?</strong> {p.added ? `${m.email}'s ${plural(p.added, "photo")} will leave the album. ` : ""}{m.email} keeps anything they already downloaded. The {share.kind === "partner" ? "library" : "album"} gets a new key, so they can't open anything added later.</p>
            <ErrorLine text={error} />
            {progress && <p class="small" role="status">{progress}</p>}
            <div class="row">
              <button class="btn danger small" disabled={busy} onClick={() => run(async () => {
                await removeMember(share, m.userId, (d, t) => setProgress(`Making the album's new key: ${d} of ${t}…`));
                p.setNote(`${m.email} was removed.`); setConfirm(false); p.onChanged();
              })}>Remove</button>
              <KeepButton label="Keep" onClick={() => setConfirm(false)} />
            </div>
          </div>
        )}
        {!confirm && <ErrorLine text={error} />}
        {!m.self && !confirm && safety.panel}
      </div>
      <div class="pactions">
        {!m.self && m.id && <button class="btn secondary small" onClick={() => p.onCompare(m.id!, m.status === "changed")}><Icon name="shield" size={18} />Verify<span class="sr"> encryption with {m.email}</span></button>}
        {owner && !m.self && m.state !== "left" && !confirm && share.kind !== "partner" && (
          <label class="selectwrap small">
            <span class="sr">Role of {m.email}</span>
            <select value={String(m.role)} disabled={busy} onChange={(e) => run(async () => { await setRole(share, m.userId, Number((e.target as HTMLSelectElement).value) as Role); p.onChanged(); })}>
              <option value={String(ROLE.view)}>Can view</option>
              <option value={String(ROLE.add)}>Can view and add</option>
            </select>
          </label>
        )}
        {/* the rarer actions under More: Remove (owner), and Report and Block (not for someone only invited, who did
            nothing to block or report; server/safety.go related) */}
        {!m.self && !confirm && <MoreActions label={`More for ${m.email}`} items={[
          ...(owner && m.state !== "left" ? [{ label: "Remove…", icon: "x" as const, danger: true, run: () => setConfirm(true) }] : []),
          ...(m.state !== "invited" ? safety.items : []),
        ]} />}
      </div>
    </li>
  );
}

/** Looks a person up by e-mail and checks their identity; then the invitation, with Verify encryption at hand (and
 *  required first when their key changed). */
function InviteForm(p: { share: Share; onInvited: () => void; setNote: (t: string) => void; focus?: boolean }) {
  const [email, setEmail] = useState("");
  const [role, setRoleV] = useState<Role>(ROLE.view);
  const partner = p.share.kind === "partner"; // a shared library: always "can view" (docs/SHARING.md §19)
  const [found, setFound] = useState<{ id: Identity; state: "new" | "same" | "changed" } | null>(null);
  const [verifying, setVerifying] = useState(false);
  const { busy, error, run } = useAction();
  const look = () => run(async () => {
    let k: PublicKeys;
    try {
      k = await api<PublicKeys>("GET", `/api/users/lookup?email=${encodeURIComponent(email.trim())}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new Error("There's no account with this e-mail on this server, or it can't share yet (it needs to sign in with a current app once).");
      if (e instanceof ApiError && e.code === "sharing_off") throw new Error("Sharing is turned off for this account or the other one.");
      throw e;
    }
    if (k.user_id === mem.me!.user.id) throw new Error("That's you.");
    const c = await checkIdentity(k);
    if (!c) throw new Error("This account's keys couldn't be verified. Nothing was shared.");
    setFound({ id: c.id, state: c.state });
    setVerifying(c.state === "changed");
  });
  if (found) {
    return (
      <div class="inviteconfirm">
        {/* Verify encryption opens over the people panel, full size, not squeezed into this column. */}
        {verifying && (
          <VerifyDialog id={found.id} email={found.id.email} why={found.state === "new" ? "new" : undefined}
            onVerified={() => setFound({ ...found, state: "same" })}
            onClose={() => { if (found.state === "changed") setFound(null); setVerifying(false); }} />
        )}
        {found.state === "changed"
          ? <p class="warning small"><strong class="email">{found.id.email}</strong>'s sharing key has changed. Verify encryption with them before you invite them.</p>
          : <p><strong class="email">{found.id.email}</strong> has an account here{found.state === "same" ? " and is verified" : ""}. {found.state !== "same" && <><button class="link" onClick={() => setVerifying(true)}>Verify encryption first</button> (optional, but the only way to be sure the key is theirs).</>}</p>}
        {found.state !== "changed" && (
          <>
            <ErrorLine text={error} />
            <div class="row">
              <button class="btn" disabled={busy} onClick={() => run(async () => {
                await pinContact(found.id);
                try { await invite(p.share, found.id, role); } catch (e) {
                  if (blockedInvite(e)) throw new Error("You blocked this person. Unblock them in Account › Sharing first.");
                  throw e;
                }
                p.setNote(`${found.id.email} was invited.`); setFound(null); setEmail(""); p.onInvited();
              })}>Invite {found.id.email}{partner ? "" : ` (${roleText(role).toLowerCase()})`}</button>
              <button class="btn secondary" onClick={() => setFound(null)}>Cancel</button>
            </div>
          </>
        )}
      </div>
    );
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); look(); }}>
      <Field label="Their e-mail" id="share-invite-email" type="email" value={email} onInput={setEmail} autocomplete="off" autofocus={p.focus} hint="They need an account on this server." />
      {!partner && <div class="field">
        <label for="share-invite-role">They can</label>
        <select id="share-invite-role" value={String(role)} onChange={(e) => setRoleV(Number((e.target as HTMLSelectElement).value) as Role)}>
          <option value={String(ROLE.view)}>View</option>
          <option value={String(ROLE.add)}>View and add photos</option>
        </select>
      </div>}
      {partner && <p class="small">They can view your library. They can't add to it, share it further or change it.</p>}
      <ErrorLine text={error} />
      <Submit busy={busy} label="Next" busyLabel="Looking up…" />
    </form>
  );
}

/** The owner's line in the people of an album; for a member, with Report… and Block… */
function OwnerRow(p: { share: Share; onCompare: () => void; setNote: (t: string) => void; onLeft: () => void }) {
  const { share } = p;
  const owner = share.state === "owner";
  const safety = usePersonSafety({ userId: share.owner.userId, email: share.owner.email, shareId: share.id, setNote: p.setNote, after: afterBlock(share, share.owner.email, () => {}, p.onLeft, p.setNote) });
  return (
    <li class="person">
      <span class="avatar" aria-hidden="true">{share.owner.email.slice(0, 1).toUpperCase()}</span>
      <div class="pmain">
        <strong class="email">{share.owner.email}{owner ? " (you)" : ""}</strong><span class="pmeta"><span class="pill">Owner</span>{!owner && share.owner.compared && <span class="pill active">Verified</span>}{!owner && safety.blocked && <span class="pill disabled">Blocked</span>}</span>
        {!owner && safety.panel}
      </div>
      <div class="pactions">
        {!owner && share.owner.id && <button class="btn secondary small" onClick={p.onCompare}><Icon name="shield" size={18} />Verify<span class="sr"> encryption with {share.owner.email}</span></button>}
        {!owner && <MoreActions label={`More for ${share.owner.email}`} items={safety.items} />}
      </div>
    </li>
  );
}

/** The people of a shared album: the owner invites, changes roles and removes, and makes links (the album's one Share
 *  dialog, "Share…" on its page); a member sees who is in it. */
export function PeoplePanel(p: { share: Share; items: Item[]; onClose: () => void; setNote: (t: string) => void; onLeft?: () => void; invite?: boolean }) {
  const [comparing, setComparing] = useState<{ id: Identity; changed: boolean } | null>(null);
  const [, tick] = useState(0);
  const share = sharesNow()?.find((x) => x.id === p.share.id) ?? p.share;
  useEffect(() => onShares(() => tick((n) => n + 1)), []);
  const owner = share.state === "owner";
  const addedBy = useMemo(() => { const m = new Map<string, number>(); for (const i of p.items) if (i.addedBy) m.set(i.addedBy, (m.get(i.addedBy) ?? 0) + 1); return m; }, [p.items]);
  const [rotating, setRotating] = useState("");
  const [rotError, setRotError] = useState("");
  const pending = owner && share.keyDue;
  return (
    <Dialog title={comparing ? "Verify encryption" : owner ? (share.kind === "album" ? `Share “${share.name}”` : "People") : share.kind === "partner" ? "Who sees this library" : "In this album"} icon={comparing ? "shield" : undefined} cols={owner && !comparing} class={comparing ? "verifydlg" : undefined} onClose={p.onClose}>
      {comparing ? (
        <VerifyPanel id={comparing.id} email={comparing.id.email} onVerified={() => { void loadShares(); }} onClose={() => setComparing(null)} />
      ) : (
        <>
          {pending && (
            <div class="warning small" role="alert">
              <p>Someone lost access to this {share.kind === "partner" ? "library" : "album"}. It needs a new key before anyone can be invited.</p>
              {rotating && <p role="status">{rotating}</p>}
              <ErrorLine text={rotError} />
              <button class="btn small" disabled={!!rotating} onClick={async () => { setRotError(""); setRotating("Making the new key…"); try { const r = await rotate(share, (d, t) => setRotating(`Making the new key: ${d} of ${t}…`)); if (r.droppedLinks) p.setNote(`The album has a new key. ${plural(r.droppedLinks, "link with a password")} made by an older version had to be revoked; make ${r.droppedLinks === 1 ? "it" : "them"} again if needed.`); else if (r.droppedRows) p.setNote(`The album has a new key. ${plural(r.droppedRows, "photo")} that couldn't be opened ${r.droppedRows === 1 ? "was" : "were"} taken out of it.`); } catch (e) { setRotError(msg(e)); } finally { setRotating(""); } }}>Make the new key</button>
            </div>
          )}
          <div class={owner ? "sharecols" : undefined}>
          <section class="colmain" aria-label="People in this album">
          <ul class="people">
            <OwnerRow share={share} onCompare={() => setComparing({ id: share.owner.id!, changed: false })} setNote={p.setNote} onLeft={() => { p.onClose(); p.onLeft?.(); }} />
            {share.members.map((m) => <MemberRow key={m.userId} share={share} m={m} added={addedBy.get(m.userId) ?? 0} onCompare={(id, changed) => setComparing({ id, changed })} onChanged={() => {}} setNote={p.setNote} onLeft={() => { p.onClose(); p.onLeft?.(); }} />)}
          </ul>
          {share.unsigned.length > 0 && <p class="warning small">The server lists {plural(share.unsigned.length, "account")} as {share.unsigned.length === 1 ? "a member" : "members"} that the owner never added. {share.unsigned.length === 1 ? "It gets" : "They get"} nothing from this device.</p>}
          </section>
          {owner && (
            <section class="colside" aria-label="Invite and links">
              {!share.frozen && !pending && !(share.kind === "partner" && share.raw.members.length >= MAX_PARTNER_MEMBERS) && (<><h3><Icon name="user" size={18} />Invite someone</h3><InviteForm share={share} onInvited={() => {}} setNote={p.setNote} focus={p.invite} /></>)}
              {share.kind === "partner" && share.raw.members.length >= MAX_PARTNER_MEMBERS && <p class="small">Your library can be shared with up to {MAX_PARTNER_MEMBERS} people.</p>}
              {share.frozen && <p class="small">Sharing is turned off on this server, so no one can be invited.</p>}
              {share.kind === "album" && <AlbumLinksPanel album={{ id: share.id, name: share.name }} onChanged={() => {}} />}
            </section>
          )}
          </div>
        </>
      )}
    </Dialog>
  );
}

// ---- a shared album's page ----

interface SharedAlbumProps {
  /** Just shared: open the people panel with the invitation form ready. */
  invite?: boolean;
  onInviteShown?: () => void;
  share: Share;
  /** the account's own library (what can be added from) */
  library: Item[] | null;
  /** the library's locked items: the account's own photos among them aren't shown here (withoutLocked) */
  locked?: Item[];
  /** the owner's own album with the same id (its photos as the server lists them) */
  album?: { itemIds: string[] };
  /** uploads new files into the library, then calls added with each new item's id */
  upload: (files: File[], added: (id: string) => Promise<void>) => void;
  onLeft: () => void;
  /** the owner's own album with the same id: renamed or deleted with the share */
  onAlbumChanged: () => void;
  setNote: (t: string) => void;
  setError: (t: string) => void;
}

export function SharedAlbum(p: SharedAlbumProps) {
  const share = p.share;
  const owner = share.state === "owner";
  const partner = share.kind === "partner"; // a shared library (docs/SHARING.md §19): view only, no album of its own
  const title = partner ? `${share.owner.email}'s library` : share.name;
  const [saving, setSaving] = useState("");
  const [inTimeline, setInTimeline] = useState(partnerInTimeline);
  const [items, setItems] = useState<Item[] | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [lb, setLb] = useState<number | null>(null);
  // a slideshow from the viewer (slideshow.tsx); the viewer comes back on the photo it ended on
  const [show, setShow] = useState<string | null>(null);
  // Just shared: the people panel opens at once, ready for the first invitation; the request is let go of when the
  // panel closes.
  const [people, setPeople] = useState(!!p.invite && owner);
  // (the request can also come a moment after the page opened: the album's own page turns into this one as soon as
  // the shares list has the new share, while its photos are still being added)
  useEffect(() => { if (p.invite && owner) setPeople(true); }, [p.invite]);
  const closePeople = () => { setPeople(false); if (p.invite) p.onInviteShown?.(); };
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState<{ items: Item[] } | { uploads: true } | null>(null);
  const [confirm, setConfirm] = useState<"leave" | "stop" | "delete" | null>(null);
  const [reporting, setReporting] = useState<"form" | "blocked" | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(share.name);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadChoice = useRef<{ places: boolean; videos: "share" | "leave" } | null>(null);
  const { busy, error, run } = useAction();
  const self = mem.me!.user.id;
  const refresh = () => loadShareItems(share).then((l) => { setItems(l); setLoadErr(""); }, (e) => setLoadErr(msg(e)));
  useEffect(() => { setItems(null); void refresh(); }, [share.id, share.epoch]);
  useEffect(() => onShares(() => { void refresh(); }), [share.id]);
  const emails = useMemo(() => new Map<string, string>([[share.owner.userId, share.owner.email], ...share.members.map((m) => [m.userId, m.email] as [string, string])]), [share]);
  // own photos moved into the locked folder show only there; members still see them
  const visible = useMemo(() => (items ? withoutLocked(items, p.locked ?? []) : null), [items, p.locked]);
  const shown = useMemo(() => (visible ?? []).filter((i) => !i.broken), [visible]);
  const inShare = useMemo(() => new Set((items ?? []).map((i) => i.id)), [items]);
  // own album photos not in the share (an older app put them in the album): offered, never added without asking
  const missing = useMemo(() => (items && p.library && p.album ? missingFromShare(share, p.album, p.library, items) : []), [items, p.library, p.album, share]);
  const canRemove = (it: Item) => !partner && (owner || it.addedBy === self);
  const others = useMemo(() => shown.filter((i) => keepable(i, self)), [shown]);
  const saveAll = () => run(async () => {
    setSaving(`Saving 0 of ${others.length}…`);
    try {
      const r = await saveAllToLibrary(others, self, (d, t) => setSaving(`Saving ${d} of ${t}…`));
      p.setNote(r.saved ? `${plural(r.saved, "item")} saved to your library.` : "Everything here is saved to your library already.");
    } finally { setSaving(""); }
  });
  // hearts and comments in the viewer (share/comments.tsx), made once per album so the viewer keeps their state
  const shareRef = useRef(share);
  shareRef.current = share;
  const social = useMemo(() => socialFor(shareRef, p.setNote), [share.id]);
  const removeOne = async (it: Item) => {
    await removeFromShare(share, it.id);
    if (owner) await removeFromAlbum(share.id, it.id).catch(() => {}); // the owner's album and the share stay one list
    await refresh();
    setLb(null);
    p.setNote("Removed from the album. It's still in its owner's library.");
  };
  const added = async (plan: AddPlan, places: boolean) => {
    let n: number;
    try { n = await addToShared(share, plan, places); } catch (e) {
      if (e instanceof KeyRenewing) { p.setNote(e.message); return; } // a wait, not an error
      throw e;
    }
    await refresh();
    p.setNote(n ? `Added ${plural(n, "photo")} to “${share.name}”.` : "Nothing was added.");
    if (owner) p.onAlbumChanged();
  };
  const onFiles = (files: File[]) => {
    const choice = uploadChoice.current ?? { places: false, videos: "leave" as const };
    p.upload(files, async (id) => {
      const it = (await loadItems()).items.find((i) => i.id === id);
      if (!it) return;
      const plan = planAdd([it], choice.places, choice.videos);
      if (plan.add.length) await added(plan, choice.places);
      else if (plan.leftOut.length) p.setNote(`${it.meta?.name ?? "A video"} is in your library, not in the album: its file holds a place.`);
    });
  };
  return (
    <>
      <header class="albumhead sharehead">
        {renaming ? (
          <form class="inline" onSubmit={(e) => { e.preventDefault(); run(async () => { const n = await renameAlbum(share.id, name); await renameShare(share, n); p.onAlbumChanged(); setRenaming(false); }); }}>
            <Field label="Album name" id="rename-shared" value={name} onInput={setName} autocomplete="off" autofocus />
            <ErrorLine text={error} />
            <div class="row"><Submit busy={busy} label="Save name" busyLabel="Saving…" /><button type="button" class="btn secondary" onClick={() => { setRenaming(false); setName(share.name); }}>Cancel</button></div>
          </form>
        ) : (
          <>
            {partner && <h2 class="sharetitle"><span class="email">{share.owner.email}</span>'s library</h2>}
            <p class="small sharedby"><Icon name="users" size={16} />{owner ? (share.members.length ? `Shared with ${plural(share.members.length, "person", "people")}` : "Shared, no one invited yet") : `Shared by ${share.owner.email}`} · {roleText(share.role)}</p>
            {partner && !owner && <p class="small">These photos are {share.owner.email}'s. They don't count toward your storage. Save a copy to your library to keep, edit or share one yourself.</p>}
            {partner && !owner && (
              <label class="check">
                <input type="checkbox" checked={inTimeline} onChange={(e) => { const on = (e.target as HTMLInputElement).checked; setInTimeline(on); setPartnerInTimeline(on); }} />
                <span><strong>Show in my timeline</strong><span class="small"> Marked as {share.owner.email}'s, in this browser.</span></span>
              </label>
            )}
            {share.frozen && <p class="hint">Sharing is turned off on this server: the album can be viewed, but nothing can be added.</p>}
            {missing.length > 0 && (
              <p class="hint">{plural(missing.length, "photo")} of your album {missing.length === 1 ? "isn't" : "aren't"} shared yet. <button class="link" onClick={() => setAdding({ items: missing })}>Review and add</button></p>
            )}
            <div class="row">
              <button class="btn secondary small" onClick={() => setPeople(true)}><Icon name={owner && !partner ? "share" : "users"} size={18} />{owner ? (partner ? "People" : "Share…") : "Who's in it"}</button>
              <AlbumComments share={share} setNote={p.setNote} Dialog={Dialog} />
              {share.canAdd && <button class="btn small" onClick={() => setPicking(true)}><Icon name="plus" size={18} />Add from library</button>}
              {share.canAdd && <button class="btn secondary small" onClick={() => setAdding({ uploads: true })}><Icon name="upload" size={18} />Upload</button>}
              {shown.length > 0 && <button class="btn secondary small" onClick={() => run(async () => { await downloadItems(shown, title); p.setNote("Download starting."); })}><Icon name="download" size={18} />Download as ZIP</button>}
              <MoreActions label={partner ? "More library actions" : "More album actions"} items={owner ? [
                ...(!partner ? [{ label: "Rename", icon: "edit" as const, run: () => setRenaming(true) }] : []),
                { label: "Stop sharing…", icon: "slash", run: () => setConfirm("stop") },
                ...(!partner ? [{ label: "Delete album…", icon: "trash" as const, danger: true, run: () => setConfirm("delete") }] : []),
              ] : [
                // rare, so under More like the rest (the head keeps one row); its progress shows under the row
                ...(others.length > 0 && !saving ? [{ label: "Save all to my library", icon: "copy" as const, run: saveAll }] : []),
                { label: partner ? "Stop seeing this library…" : "Leave album…", icon: "logout", run: () => setConfirm("leave") },
                ...(!reporting ? [{ label: "Report album…", icon: "flag" as const, run: () => setReporting("form") }] : []),
              ]} />
            </div>
            {saving && <p class="small" role="status">{saving}</p>}
            {reporting === "form" && <ReportForm userId={share.owner.userId} email={share.owner.email} shareId={share.id} onCancel={() => setReporting(null)}
              onDone={(alsoBlocked) => { p.setNote(alsoBlocked ? `Sent to the administrators of this server. ${share.owner.email} is blocked.` : "Sent to the administrators of this server."); setReporting(alsoBlocked ? "blocked" : null); }} />}
            {reporting === "blocked" && (
              <div class="choice safetybox" role="status">
                <p>Blocking doesn't take you out of this album. Leave it to stop seeing what {share.owner.email} adds.</p>
                <div class="row"><button class="btn secondary small" onClick={() => { setReporting(null); setConfirm("leave"); }}>Leave this album…</button><button class="btn secondary small" onClick={() => setReporting(null)}>Not now</button></div>
              </div>
            )}
            {!confirm && <ErrorLine text={error} />}
          </>
        )}
        {confirm && (
          <div class="warning" role="alertdialog" aria-label="Confirm">
            {confirm === "leave" && (partner ? <p><strong>Stop seeing {share.owner.email}'s library?</strong> Copies you saved to your library stay. {share.owner.email} would have to invite you again.</p> : <p><strong>Leave “{share.name}”?</strong> The photos you added leave the album too. They stay in your library.</p>)}
            {confirm === "stop" && <p><strong>Stop sharing “{share.name}”?</strong> Members lose the album. Their photos stay in their libraries. It stays here as your private album.</p>}
            {confirm === "delete" && <p><strong>Delete “{share.name}”?</strong> Members will lose this album. Their photos stay in their libraries. Your photos stay in your library.</p>}
            <ErrorLine text={error} />
            <div class="row">
              <button class="btn danger small" disabled={busy} onClick={() => run(async () => {
                if (confirm === "leave") { await leave(share); p.setNote(partner ? `You no longer see ${share.owner.email}'s library.` : `You left “${share.name}”.`); p.onLeft(); return; }
                await stopSharing(share);
                if (confirm === "delete") { await deleteAlbum(share.id); p.setNote("Album deleted."); p.onLeft(); }
                else p.setNote("Sharing stopped.");
                p.onAlbumChanged();
              })}>{confirm === "leave" ? "Leave" : confirm === "stop" ? "Stop sharing" : "Delete album"}</button>
              <KeepButton label="Keep" onClick={() => setConfirm(null)} />
            </div>
          </div>
        )}
      </header>
      {loadErr && <p class="error" role="alert">{loadErr} <button class="link" onClick={() => void refresh()}>Try again</button></p>}
      {!items && !loadErr ? <Loading label="Opening the album…" /> : shown.length === 0 && !loadErr ? (
        <section class="panel empty"><span class="emptyicon"><Icon name="users" size={32} /></span><h2>{partner ? "Nothing shared yet" : "Nothing in this album yet"}</h2><p>{share.canAdd ? "Add photos from your library or upload new ones. Places are left out unless you include them." : partner && owner ? "Your photos are added by your devices while you use Cipherfilm. Change what is shared in Account › Sharing." : "Photos show up here when they are added."}</p></section>
      ) : (
        <Timeline items={shown} selectMode={false} selected={new Set()} onToggle={() => {}} onOpen={(id) => setLb(shown.findIndex((i) => i.id === id))} />
      )}
      {(visible?.length ?? 0) > shown.length && <p class="small">{plural((visible?.length ?? 0) - shown.length, "item")} in this album couldn't be opened.</p>}
      {lb !== null && shown[lb] && (
        <Lightbox items={shown} index={lb} onIndex={setLb} onClose={() => setLb(null)}
          addedBy={(it) => (it.addedBy === self ? "You" : emails.get(it.addedBy ?? "") ?? "A former member")}
          canAct={canRemove} action={{ label: "Remove from album", icon: "x", run: removeOne }} onSlideshow={(i) => setShow(shown[i]?.id ?? null)}
          social={social}
          keep={{ can: (it) => keepable(it, self), run: async (it) => { await saveToLibrary(it); p.setNote("Saved to your library."); } }} />
      )}
      {show !== null && <Slideshow items={shown} start={show} onClose={(last) => { const i = shown.findIndex((x) => x.id === last); if (i >= 0 && lb !== null) setLb(i); setShow(null); }} />}
      {people && <PeoplePanel share={share} items={items ?? []} onClose={closePeople} setNote={p.setNote} onLeft={p.onLeft} invite={!!p.invite} />}
      {picking && p.library && <LibraryPicker library={p.library} exclude={inShare} onClose={() => setPicking(false)} onPick={(list) => { setPicking(false); setAdding({ items: list }); }} />}
      {adding && "items" in adding && <AddDialog share={share} items={adding.items} onClose={() => setAdding(null)} onDone={async ({ plan, places }) => { await added(plan, places); setAdding(null); }} />}
      {adding && "uploads" in adding && <AddDialog share={share} items={[]} uploads={{ videos: true }} onClose={() => setAdding(null)} onDone={async ({ places, videos }) => { uploadChoice.current = { places, videos }; setAdding(null); fileInput.current?.click(); }} />}
      <input ref={fileInput} type="file" multiple accept="image/*,video/*,.heic,.heif" hidden onChange={(e) => { const f = Array.from((e.target as HTMLInputElement).files ?? []); (e.target as HTMLInputElement).value = ""; if (f.length) onFiles(f); }} />
    </>
  );
}

/** Makes the share of an own album and adds what the album holds as planned (AddDialog, places off by default); a
 *  video left out leaves the album, since the album and the share are one list. Invite people in the Share dialog
 *  (share/sharedlg.tsx) ends here, then the album's Share dialog opens for the first invitation. */
export async function shareAlbumNow(album: { id: string; name: string }, plan?: AddPlan, places = false): Promise<Share> {
  const sh = await createShare(album);
  if (plan?.add.length) await addPlanned(sh, plan, places);
  for (const v of plan?.leftOut ?? []) await removeFromAlbum(album.id, v.id).catch(() => {});
  return sh;
}

/** The server's copy of this account's signing key isn't the one its devices make (sigkey.ts): said on the albums
 *  page, where sharing happens; Account › Sharing puts the right one back. */
export function SigKeyWarning(p: { onOpen: () => void }) {
  const [state, setState] = useState(sigState());
  useEffect(() => onSigState(() => setState(sigState())), []);
  if (state !== "mismatch") return null;
  return <p class="warning small" role="alert">Your sharing key on the server isn't the one your devices make. Don't share until you've put yours back. <button class="link" onClick={p.onOpen}>Open Account › Sharing</button></p>;
}
