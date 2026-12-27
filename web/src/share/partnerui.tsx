// Account › Sharing › Share your library (docs/SHARING.md §19): the owner's partner share, its settings and its
// people. Inviting goes through the people panel of any shared album (look the person up, Verify encryption, invite),
// always "can view".
import { useEffect, useState } from "preact/hooks";
import { Icon } from "../icons";
import { ErrorLine, KeepButton, useAction } from "../components";
import { loadPeople, type Person } from "../people/people";
import { MAX_PARTNER_PEOPLE as MAX_CHOSEN } from "../crypto/partner";
import {
  createPartnerShare, loadPartnerSettings, onPartner, ownPartnerShare, partnerSettingsNow, partnerStatus, savePartnerSettings, stopPartner, type SettingsState,
} from "../partner";
import { loadShares, onShares, sharesNow } from "../shares";
import { PeoplePanel } from "./ui";

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const dayOf = (ms: number) => (ms > 0 ? new Date(ms).toISOString().slice(0, 10) : "");
/** A date field's day as the start of that day here. */
const msOf = (day: string) => { if (!day) return 0; const [y, m, d] = day.split("-").map(Number); const t = new Date(y, m - 1, d).getTime(); return Number.isFinite(t) ? t : 0; };

/** What is shared: from a date, only some people, places. Used to start and to change. */
function Choice(p: { since: number; people: string[]; places: boolean; named: Person[]; busy: boolean; submit: string; onSubmit: (c: { since: number; people: string[]; places: boolean }) => void; onCancel?: () => void }) {
  const [since, setSince] = useState(dayOf(p.since));
  const [onlyPeople, setOnlyPeople] = useState(p.people.length > 0);
  const [people, setPeople] = useState<Set<string>>(new Set(p.people));
  const [places, setPlaces] = useState(p.places);
  const toggle = (id: string) => setPeople((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const chosen = onlyPeople ? [...people].filter((id) => p.named.some((x) => x.id === id)) : [];
  const ok = !onlyPeople || chosen.length > 0;
  return (
    <form class="stack" onSubmit={(e) => { e.preventDefault(); if (ok) p.onSubmit({ since: msOf(since), people: chosen, places }); }}>
      <div class="field">
        <label for="partner-since">Photos taken from</label>
        <input id="partner-since" type="date" value={since} max={dayOf(Date.now())} onInput={(e) => setSince((e.target as HTMLInputElement).value)} />
        <p class="hint">Leave empty to share your whole library.</p>
      </div>
      <label class="check">
        <input type="checkbox" checked={onlyPeople} disabled={!p.named.length} onChange={(e) => setOnlyPeople((e.target as HTMLInputElement).checked)} />
        <span><strong>Only photos of certain people</strong><span class="small">{p.named.length ? " People you named in the Android app." : " Name people in the Android app to choose them here."}</span></span>
      </label>
      {onlyPeople && (
        <fieldset class="peoplepick">
          <legend class="sr">People</legend>
          {p.named.map((x) => (
            <label key={x.id} class="check"><input type="checkbox" checked={people.has(x.id)} disabled={!people.has(x.id) && people.size >= MAX_CHOSEN} onChange={() => toggle(x.id)} /><span dir="auto">{x.name}</span></label>
          ))}
        </fieldset>
      )}
      <label class="check">
        <input type="checkbox" checked={places} onChange={(e) => setPlaces((e.target as HTMLInputElement).checked)} />
        <span><strong>Include places</strong><span class="small"> Without places, the location is left out, and videos that may hold one are shared as a still.</span></span>
      </label>
      <div class="row">
        <button class="btn small" type="submit" disabled={p.busy || !ok}>{p.submit}</button>
        {p.onCancel && <KeepButton label="Cancel" onClick={p.onCancel} />}
      </div>
    </form>
  );
}

export function PartnerPanel(p: { setNote: (t: string) => void }) {
  const [, tick] = useState(0);
  const [st, setSt] = useState<SettingsState | null>(partnerSettingsNow());
  const [named, setNamed] = useState<Person[]>([]);
  const [mode, setMode] = useState<"" | "start" | "change" | "people" | "stop">("");
  const { busy, error, run } = useAction();
  useEffect(() => {
    const a = onShares(() => tick((n) => n + 1));
    const b = onPartner(() => { setSt(partnerSettingsNow()); tick((n) => n + 1); });
    loadPeople().then((d) => setNamed(d.people.filter((x) => x.name && !x.hidden).sort((x, y) => x.name.localeCompare(y.name))), () => {});
    const settingsToo = () => { if (ownPartnerShare(sharesNow())) loadPartnerSettings().then(setSt, () => {}); };
    if (sharesNow()) settingsToo(); else loadShares().then(settingsToo, () => {});
    return () => { a(); b(); };
  }, []);
  const share = ownPartnerShare(sharesNow());
  const status = partnerStatus();
  const settings = st?.state === "ok" && share && st.settings.s === share.id ? st.settings : null;
  const joined = share ? share.members.filter((m) => m.state === "joined").length : 0;
  const invited = share ? share.members.filter((m) => m.state === "invited").length : 0;
  const nameOf = (id: string) => named.find((x) => x.id === id)?.name ?? "someone not named here";

  return (
    <section class="partner">
      <h3><Icon name="users" size={18} />Share your library</h3>
      {!share && mode !== "start" && (
        <>
          <p>Let one or a few people see your photos and videos as you take them, without making an album. They can view and download; they can't change anything or share it further. It doesn't count toward their storage.</p>
          <button class="btn small" onClick={() => setMode("start")}>Share your library…</button>
        </>
      )}
      {!share && mode === "start" && (
        <Choice since={0} people={[]} places={false} named={named} busy={busy} submit="Next: choose people"
          onCancel={() => setMode("")}
          onSubmit={(c) => run(async () => { await createPartnerShare(c); setMode("people"); p.setNote("Your library is ready to share. Invite someone."); })} />
      )}
      {share && (
        <>
          <p class="small">
            {joined ? `Shared with ${plural(joined, "person", "people")}` : "No one has joined yet"}{invited ? ` · ${plural(invited, "invitation")} open` : ""} · {plural(share.itemCount, "item")} shared
            {status.running ? " · Catching up…" : ""}
          </p>
          {settings && (
            <p class="small">
              {settings.since ? `Photos taken from ${new Date(settings.since).toLocaleDateString()}` : "Your whole library"}
              {settings.people.length ? `, only with ${settings.people.map(nameOf).join(", ")}` : ""}
              {settings.places ? ", with places" : ", without places"}. Archived photos and the locked folder are never shared.
            </p>
          )}
          {!settings && st && st.state !== "none" && <p class="warning small" role="alert">{st.state === "rolled_back" ? "The server sent older settings than this browser has seen." : "Your settings for sharing your library couldn't be read."} Nothing new is added until you save them again.</p>}
          {!settings && st?.state === "none" && <p class="warning small" role="alert">Your settings for sharing your library are missing. Nothing new is added until you save them again.</p>}
          <p class="small">New photos from your phone's backup are added the next time you open Cipherfilm with your password, here or on your phone.</p>
          {status.error && <p class="warning small" role="status">The last update didn't finish: {status.error}</p>}
          <ErrorLine text={error} />
          {mode === "change" ? (
            <Choice since={settings?.since ?? 0} people={settings?.people ?? []} places={settings?.places ?? false} named={named} busy={busy} submit="Save"
              onCancel={() => setMode("")}
              onSubmit={(c) => run(async () => { await savePartnerSettings({ s: share.id, ...c }); setMode(""); p.setNote("Saved. Your shared library is updated in a moment."); })} />
          ) : mode === "stop" ? (
            <div class="warning" role="alertdialog" aria-label="Stop sharing your library?">
              <p><strong>Stop sharing your library?</strong> Everyone loses access at once. Copies they saved or downloaded stay with them.</p>
              <div class="row">
                <button class="btn danger small" disabled={busy} onClick={() => run(async () => { await stopPartner(share); setMode(""); p.setNote("You stopped sharing your library."); })}>Stop sharing</button>
                <KeepButton label="Keep" onClick={() => setMode("")} />
              </div>
            </div>
          ) : (
            <div class="row wrap">
              <button class="btn secondary small" onClick={() => setMode("people")}><Icon name="user" size={18} />People…</button>
              <button class="btn secondary small" onClick={() => setMode("change")}><Icon name="edit" size={18} />Change what is shared…</button>
              <button class="btn secondary small warn" onClick={() => setMode("stop")}><Icon name="x" size={18} />Stop sharing…</button>
            </div>
          )}
          {mode === "people" && <PeoplePanel share={share} items={[]} onClose={() => setMode("")} setNote={p.setNote} />}
        </>
      )}
    </section>
  );
}
