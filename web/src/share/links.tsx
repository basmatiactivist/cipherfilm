// The owner's link management (docs/SHARING.md section 4): a dialog to make a link for an album or for photos picked in
// the library, with an optional expiry and password; the album's links with Copy and Revoke; and the list of all of
// the account's links for Account › Shared links. The library opens <LinksDialog> for an album that isn't shared yet or
// for a selection; a shared album's owner finds AlbumLinksPanel in its people panel (share/ui.tsx loads it lazily).
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../icons";
import { Loader, Loading } from "../loader";
import { copySecret } from "../clipboard";
import type { Item } from "../items";
import { origFor } from "../crypto/share";
import {
  createAlbumLink, createSelectionLink, EXPIRY_CHOICES, linkAddress, loadMyLinks, MIN_LINK_PASSWORD, revokeLink, shareable,
  type LinkOptions, type MyLink,
} from "./linkowner";

export type LinkTarget =
  | { kind: "album"; album: { id: string; name: string }; items: Item[] }
  | { kind: "selection"; items: Item[] };

const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
const fmtDate = (sec: number) => new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" }).format(sec * 1000);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line about a link: expiry, password, use. */
export function linkFacts(l: MyLink, now = Date.now()): string {
  const parts = [l.expiresAt ? (l.expiresAt * 1000 > now ? `Works until ${fmtDate(l.expiresAt)}` : "Expired") : "No expiry"];
  if (l.hasPassword) parts.push("password");
  parts.push(l.opens ? `opened ${plural(l.opens, "time", "times")}` : "not opened yet");
  return parts.join(" · ");
}

function CopyButton({ get, label = "Copy link" }: { get: () => Promise<string>; label?: string }) {
  const [state, setState] = useState<"" | "busy" | "done" | "failed">("");
  return (
    <button class="btn secondary small" disabled={state === "busy"} onClick={async () => {
      setState("busy");
      try { await copySecret(await get()); setState("done"); setTimeout(() => setState(""), 2500); } catch { setState("failed"); }
    }}>
      {state === "busy" ? <Loader /> : <Icon name={state === "done" ? "check" : "copy"} size={18} />}
      <span>{state === "done" ? "Copied" : state === "failed" ? "Couldn't copy" : label}</span>
    </button>
  );
}

/** The links of one album (or all of the account's), each with Copy and Revoke. */
export function LinkList(p: { shareId?: string; refresh?: number; empty?: string; onChanged?: () => void }) {
  const [links, setLinks] = useState<MyLink[] | null>(null);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const load = () => loadMyLinks().then((l) => setLinks(p.shareId ? l.filter((x) => x.shareId === p.shareId) : l), (e) => setError(msg(e)));
  useEffect(() => { load(); }, [p.shareId, p.refresh]);
  const revoke = async (l: MyLink) => {
    setBusy(l.id); setError(""); setNote("");
    try {
      const r = await revokeLink(l.shareId, l.id, (t) => setNote(t));
      setNote(r.rotated ? (r.droppedLinks ? `Link revoked. The album has a new key; ${plural(r.droppedLinks, "link with a password", "links with a password")} had to go too. Make them again if needed.` : "Link revoked.")
        : `Link revoked. The album's new key couldn't be made yet${r.error ? ` (${r.error.replace(/\.$/, "")})` : ""}; it is tried again at your next unlock.`);
      setAsking("");
      await load();
      p.onChanged?.();
    } catch (e) { setError(msg(e)); } finally { setBusy(""); }
  };
  if (!links) return error ? <p class="error" role="alert">{error}</p> : <Loading inline label="Loading links…" />;
  return (
    <div class="linklist">
      {error && <p class="error" role="alert">{error}</p>}
      {note && <p class="note" role="status">{note}</p>}
      {links.length === 0 ? <p class="small">{p.empty ?? "No links yet."}</p> : (
        <ul>
          {links.map((l) => (
            <li key={l.id}>
              <div class="linkinfo">
                {!p.shareId && <strong dir="auto">{l.name}</strong>}
                <span class="small">{!p.shareId ? `${l.shareKind === "album" ? "Album" : plural(l.count, "photo", "photos")} · ` : ""}Made {fmtDate(l.createdAt)} · {linkFacts(l)}</span>
                {l.wrongRecent > 0 && <span class="small warntext">Someone tried many wrong passwords.</span>}
              </div>
              {asking === l.id ? (
                <div class="row">
                  <span class="small">Revoke? It stops working for everyone at once.</span>
                  <button class="btn danger small" disabled={busy === l.id} aria-busy={busy === l.id} onClick={() => revoke(l)}>{busy === l.id ? <><Loader />Revoking…</> : "Revoke"}</button>
                  <button class="btn secondary small" onClick={() => setAsking("")}>Keep</button>
                </div>
              ) : (
                <div class="row">
                  <CopyButton get={() => linkAddress(l.shareId, l.id)} />
                  <button class="btn secondary small" onClick={() => setAsking(l.id)}>Revoke…</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <p class="small">People keep anything they already downloaded.</p>
    </div>
  );
}

/** The form that makes a link. */
export function NewLinkForm(p: { target: LinkTarget; onMade: (url: string) => void }) {
  const [days, setDays] = useState<LinkOptions["days"]>(7);
  const [withPw, setWithPw] = useState(false);
  const [pw, setPw] = useState("");
  const [places, setPlaces] = useState(false);
  const [name, setName] = useState("Shared photos");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const usable = shareable(p.target.items);
  // the photos the "Include places" choice changes something for: a place, or a video that may hold one in its file
  const placeMatters = (i: Item) => !!i.meta && origFor(i.meta, false, i.kind) !== origFor(i.meta, true, i.kind);
  const withPlace = usable.filter(placeMatters).length;
  const left = p.target.items.length - usable.length;
  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    if (withPw && pw.length < MIN_LINK_PASSWORD) return setError(`Use at least ${MIN_LINK_PASSWORD} characters for the password.`);
    if (p.target.kind === "selection" && !usable.length) return setError("None of these photos can be shared.");
    setError(""); setBusy("Making the link…");
    const o: LinkOptions = { days, password: withPw ? pw : undefined, includePlaces: places };
    try {
      const target = p.target;
      const r = target.kind === "album"
        ? await createAlbumLink(target.album, target.items, o, setBusy)
        : await createSelectionLink(usable, name, o);
      p.onMade(r.url);
    } catch (x) { setError(msg(x)); } finally { setBusy(""); }
  };
  return (
    <form class="newlink" onSubmit={submit}>
      {p.target.kind === "selection" && (
        <div class="field">
          <label for="link-name">Name</label>
          <input id="link-name" type="text" value={name} maxLength={100} autocomplete="off" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          <p class="hint">Shown to the people you send the link to.</p>
        </div>
      )}
      <fieldset class="idle">
        <legend>Link works for</legend>
        <div class="row">
          {EXPIRY_CHOICES.map((c) => (
            <label key={c.days} class="check"><input type="radio" name="link-expiry" checked={days === c.days} onChange={() => setDays(c.days)} /> {c.label}</label>
          ))}
        </div>
      </fieldset>
      <label class="check"><input type="checkbox" checked={withPw} onChange={(e) => setWithPw((e.target as HTMLInputElement).checked)} />Ask for a password</label>
      {withPw && (
        <div class="field">
          <label for="link-pw">Password</label>
          <input id="link-pw" type="text" value={pw} autocomplete="off" autocapitalize="none" spellcheck={false} minLength={MIN_LINK_PASSWORD} required
            aria-describedby="link-pw-hint" onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
          <p class="hint" id="link-pw-hint">Send it separately from the link. It can't be shown again or changed later.</p>
        </div>
      )}
      {withPlace > 0 && (
        <>
          <label class="check"><input type="checkbox" checked={places} onChange={(e) => setPlaces((e.target as HTMLInputElement).checked)} />Include places</label>
          {!places && <p class="hint">{plural(withPlace, "photo has", "photos have")} a place. Without places, those are shared as previews, without the original file{usable.some((i) => i.kind === "video" && placeMatters(i)) ? ", and videos that may hold a place only as a still" : ""}.</p>}
        </>
      )}
      {p.target.kind === "selection" && left > 0 && <p class="hint">{plural(left, "item", "items")} can't be shared and will be left out.</p>}
      {error && <p class="error" role="alert">{error}</p>}
      <button type="submit" class="btn" disabled={!!busy} aria-busy={!!busy}>{busy ? <><Loader />{busy}</> : "Make link"}</button>
    </form>
  );
}

function MadeLink({ url, onAnother }: { url: string; onAnother?: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div class="linkbox">
      <p class="ok" role="status">The link is ready.</p>
      <label class="fieldlabel" for="made-link">Link</label>
      <input ref={ref} id="made-link" readOnly value={url} onFocus={() => ref.current?.select()} />
      <div class="row">
        <CopyButton get={async () => url} />
        {onAnother && <button class="btn secondary small" onClick={onAnother}>Make another</button>}
      </div>
      <p class="small">Anyone with this link can see these photos and download them. The key is in the link itself, so the server can't open them.</p>
    </div>
  );
}

/** The dialog: for an album, its links and a new one; for a selection, a new link. */
export function LinksDialog(p: { target: LinkTarget; onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [made, setMade] = useState("");
  const [making, setMaking] = useState(p.target.kind === "selection");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dlg.current!.showModal();
    return () => setTimeout(() => opener?.isConnected && opener.focus());
  }, []);
  const title = p.target.kind === "album" ? `Links to “${p.target.album.name}”` : `Share ${plural(p.target.items.length, "photo", "photos")} by link`;
  return (
    <dialog ref={dlg} class={"helpdlg linksdlg sheet" + (p.target.kind === "album" ? " cols" : "")} aria-labelledby="links-title" onCancel={(e) => { e.preventDefault(); p.onClose(); }}
      onClick={(e) => { if (e.target === dlg.current) p.onClose(); }}>
      <div class="helphead"><h2 id="links-title"><Icon name="link" />{title}</h2><button class="iconbtn" aria-label="Close" onClick={p.onClose}><Icon name="x" /></button></div>
      <p class="small">People without an account can view and download what a link shows. Nothing else of your library.</p>
      <div class={p.target.kind === "album" ? "sharecols" : undefined}>
        {p.target.kind === "album" && <section class="colmain" aria-label="Links"><LinkList shareId={p.target.album.id} refresh={refresh} empty="No links to this album yet." /></section>}
        <section class="colside" aria-label="New link">
          {made ? <MadeLink url={made} onAnother={p.target.kind === "album" ? () => { setMade(""); setMaking(true); } : undefined} /> :
            making ? <NewLinkForm target={p.target} onMade={(u) => { setMade(u); setMaking(false); setRefresh((n) => n + 1); }} /> :
              <div class="row"><button class="btn" onClick={() => setMaking(true)}><Icon name="plus" size={18} />New link</button></div>}
        </section>
      </div>
    </dialog>
  );
}

/** An album's links inline, for the owner's people panel of a shared album: the list, and a new link. */
export function AlbumLinksPanel(p: { album: { id: string; name: string }; items?: Item[]; onChanged?: () => void }) {
  const [made, setMade] = useState("");
  const [making, setMaking] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const target: LinkTarget = { kind: "album", album: p.album, items: p.items ?? [] };
  return (
    <section class="linkspanel" aria-labelledby={`links-${p.album.id}`}>
      <h3 id={`links-${p.album.id}`}><Icon name="link" size={18} />Links</h3>
      <p class="small">People without an account can view and download what a link shows.</p>
      <LinkList shareId={p.album.id} refresh={refresh} empty="No links to this album yet." onChanged={p.onChanged} />
      {made ? <MadeLink url={made} onAnother={() => { setMade(""); setMaking(true); }} /> :
        making ? <NewLinkForm target={target} onMade={(u) => { setMade(u); setMaking(false); setRefresh((n) => n + 1); p.onChanged?.(); }} /> :
          <div class="row"><button class="btn" onClick={() => setMaking(true)}><Icon name="plus" size={18} />New link</button></div>}
    </section>
  );
}

/** Account › Shared links: every link the account made, albums and selections. Loaded when opened (the same markup
 *  as the Account page's other accordions). */
export function SharedLinksPanel() {
  const [open, setOpen] = useState(false);
  return (
    <details class="acc" onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span class="accicon"><Icon name="link" size={22} /></span>
        <span class="acctext"><strong>Shared links</strong><span>Albums and photos you shared by link</span></span>
        <span class="chev"><Icon name="chevdown" /></span>
      </summary>
      <div class="accbody">{open && <LinkList empty="You haven't shared anything by link." />}</div>
    </details>
  );
}
