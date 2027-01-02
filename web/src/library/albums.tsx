// The library's albums: the new-album form, the list, the picker for the selection, and an album's heading.
import { useMemo, useState } from "preact/hooks";
import { Item } from "../items";
import { Album, createAlbum, deleteAlbum, renameAlbum } from "../albums";
import { Tile } from "../grid";
import { MoreActions } from "../ctxmenu";
import { Field, KeepButton, Submit, useAction } from "../components";
import { Icon } from "../icons";
import { type Share } from "../shares";
import { errMsg as msg } from "../shared/format";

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

export function AlbumList(p: { shared: (id: string) => boolean; onContext: (id: string, e: MouseEvent) => void; albums: Album[]; items: Item[]; hidden: Set<string>; dropTarget: (a: Album) => Record<string, unknown>; onOpen: (id: string) => void; onCreated: (a: Album) => void; setError: (m: string) => void }) {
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

export function AlbumPicker(p: { albums: Album[]; others: Share[]; onOther: (s: Share) => void; onPick: (a: Album) => void; onCreated: (a: Album) => void; setError: (m: string) => void }) {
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

export function AlbumHeader(p: { album: Album; count: number; onZip: () => void; onShare: () => void; onRename: (n: string) => void; onDeleted: () => void; setError: (m: string) => void }) {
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
