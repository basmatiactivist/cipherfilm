// Account: its panels in order (the profile, storage, photos, security, devices, sharing, about) and the Acc fold
// the panels sit in (also pairui.tsx, ssosettings.tsx).
import { Icon, IconName } from "../icons";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { copySecret } from "../clipboard";
import * as auth from "../auth";
import { mem } from "../state";
import { mapProvider, mapProviderLong, PRIVACY_URL, setMapOn, useMapOn } from "../map/consent";
import { setMemoriesOn, useMemoriesOn } from "../memories/setting";
import { setMotionAutoplay, useMotionAutoplay } from "../motion/web";
import { keepOn, onKeepChange } from "../keep";
import { openReviewsMenu } from "../memories/reviews";
import { browserAlertsPossible, setBrowserAlerts, useBrowserAlerts } from "../noticeAlerts";
import { Loader, Loading } from "../loader";
import { MyStorage } from "../storageui";
import { type AccountStorage, type StorageDevice, backupById, staleText, uploadLine } from "../storage";
import { explicitChosen, indexChecked, loadPeople, refreshIndex, setExplicit } from "../people/people";
import {
  forgetContentModels, loadModel, oldCount, useModelDownload, useModelOnDevice, vectorCount,
} from "../search/content";
import { adoptCached, agreeModels, downloaded, modelsAgreed, useModelConsent } from "../search/consent";
import { fmtMB as mb } from "../shared/format";
import { ModelConsent, ModelProgress } from "../search/consentui";
import { FAMILY as family, TEXT_MODELS, TOKENIZER } from "../search/rank";
import * as tf from "../twofactor";
import { IDLE_CHOICES, IDLE_DEFAULT, idleDaysOf, idleLabel, unusedButton, unusedDevices } from "../devices";
import { SharedLinksPanel } from "../share/links";
import { BlockedList } from "../share/safetyui";
import { lazy } from "../lazy";
import { ErrorLine, Field, NewPasswordFields, Submit, VersionLine, passwordProblem, useAction } from "../components";
import { onSigState, replaceSigKey, sigState } from "../sigkey";
import { PairPanel } from "../pairui";
import {
  contactList, contactsBlocked, contactsRolledBack, loadContacts, onContacts, ownFingerprint, startContactsAgain,
} from "../contacts";
import { RecoveryKey } from "./onboarding";
import { PasskeysPanel, ProofForm, TwoFactorPanel, useSecondStep } from "./security";

// single sign-on (sso.ts): its own chunk, shown only on servers that have it
const SsoPanel = lazy(() => import("../ssosettings").then((m) => m.SsoPanel), () => null);

/** open: the panel a notice led to ("devices", "2fa", "passkeys" (or "signin", as before), "password" or "recovery"). */
export function Account({ open }: { open?: string }) {
  const [kit, setKit] = useState<auth.PendingKey | null>(null);
  // a password change shows its new recovery key first, and is stored with it on Continue
  const [pwKit, setPwKit] = useState<auth.PendingKey | null>(null);
  const [changed, setChanged] = useState(false);
  if (kit) return <RecoveryKey pending={kit} title="Save your new recovery key" replacing onDone={() => setKit(null)} />;
  if (pwKit) {
    return <RecoveryKey pending={pwKit} title="Save your new recovery key" replacing onDone={() => { setPwKit(null); setChanged(true); }} onRestart={() => setPwKit(null)}
      lead="Your new password comes with a new recovery key. Once you continue, the password changes and your old recovery key stops working." />;
  }
  return (
    <div class="settings">
      <section class="panel profile" aria-label="You">
        <span class="avatar" aria-hidden="true">{mem.me!.user.email.slice(0, 1).toUpperCase()}</span>
        <div><strong class="email">{mem.me!.user.email}</strong><p class="small">{mem.me!.user.role === "admin" ? "Administrator" : "Member"}. Only you can see your photos.</p></div>
      </section>
      {/* grouped as Android's Account: how much at the top; then the library, then security; about, and deleting
          the account last. Each device's last upload is under Devices, not repeated under Storage. */}
      <StoragePanel />
      <h2 class="sethead">Photos</h2>
      <SearchPanel />
      <MemoriesPanel />
      <MotionPanel />
      {mem.me!.map && <MapPanel />}
      <SharedLinksPanel />
      <h2 class="sethead">Security</h2>
      <TwoFactorPanel open={open === "2fa"} />
      <PasskeysPanel open={open === "passkeys" || open === "signin"} />
      <SsoPanel />
      <RecoveryKeyPanel onNew={setKit} open={open === "recovery"} />
      <ChangePassword open={open === "password" || changed} changed={changed} onKey={(k) => { setChanged(false); setPwKit(k); }} />
      <ReloadPanel />
      <DevicesPanel open={open === "devices"} />
      <PairPanel />
      {mem.me!.sharing !== undefined && <SharingPanel open={open === "sharing"} />}
      <h2 class="sethead">About</h2>
      <VersionLine server={mem.me!.server_version} />
      {/* the sources ask to be named: GeoNames (CC BY 4.0) for the place names, always used; OpenStreetMap (ODbL) for the map */}
      <p class="hint small">
        Place names: GeoNames (geonames.org), CC BY 4.0.
        {mem.me!.map ? (mapProvider() === "OpenFreeMap" ? " Map data © OpenStreetMap contributors, © OpenMapTiles, drawn with MapLibre GL JS (BSD-3-Clause)." : " Map drawn with MapLibre GL JS (BSD-3-Clause); its data is credited on the map.") : ""}
      </p>
      <DeleteAccount />
    </div>
  );
}

function MapPanel() {
  const on = useMapOn();
  return (
    <Acc icon="map" title="Map" sub={on ? "On in this browser" : "Off"}>
      <label class="check"><input type="checkbox" checked={on} onChange={(e) => setMapOn((e.target as HTMLInputElement).checked)} /> Show the map and the small maps in a photo's details</label>
      <p class="hint">Your photos on a map. Map images from {mapProviderLong()}; what it sees is in the <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">privacy policy</a>.</p>
    </Acc>
  );
}

function MemoriesPanel() {
  const on = useMemoriesOn();
  return (
    <Acc icon="photos" title="Memories" sub={on ? "On in this browser" : "Off in this browser"}>
      <label class="check"><input type="checkbox" checked={on} onChange={(e) => setMemoriesOn((e.target as HTMLInputElement).checked)} /> Show “On this day”, year recaps and trips</label>
      <p class="hint">This day in earlier years, each year in review, and trips in Albums. Worked out in this browser; the server learns nothing.</p>
      <h3>Custom reviews</h3>
      <p class="hint">A saved search played as a story, daily, weekly or monthly. Encrypted, like your photos.</p>
      <div class="row"><button class="btn secondary" onClick={openReviewsMenu}>Custom reviews…</button></div>
    </Acc>
  );
}

/** Motion photos and Live Photos (docs/MOTION.md): whether they play once when opened. For this browser only. */
function MotionPanel() {
  const on = useMotionAutoplay();
  return (
    <Acc icon="live" title="Motion photos" sub={on ? "Play when opened" : "Play only when asked"}>
      <label class="check"><input type="checkbox" checked={on} onChange={(e) => setMotionAutoplay((e.target as HTMLInputElement).checked)} /> Play motion photos once when they open</label>
      <p class="hint">Photos marked Live move for a moment. Otherwise they play when you point at them or choose Live. Nothing plays by itself when your device asks for less motion.</p>
    </Acc>
  );
}

/** Staying unlocked across a reload of the tab (keep.ts): off unless chosen, for this browser only. */
function ReloadPanel() {
  const [on, setOn] = useState(keepOn);
  useEffect(() => onKeepChange(() => setOn(keepOn())), []);
  return (
    <Acc icon="lock" title="Reload" sub={on ? "Stays unlocked in this browser" : "Asks for the password"}>
      <label class="check"><input type="checkbox" checked={on} onChange={(e) => void auth.setStayUnlocked((e.target as HTMLInputElement).checked)} /> Stay unlocked when this tab reloads</label>
      <p class="hint">Otherwise a reload asks for your password again. While on, the browser stores your key, encrypted, on this computer; leave it off on a shared computer. Only this browser, not your other devices.</p>
    </Acc>
  );
}

/** The new password and a new recovery key go together: the key is shown next (onKey), and both are stored once it is
 *  saved, with the second step while two-step sign-in is on. */
function ChangePassword({ open, changed, onKey }: { open?: boolean; changed?: boolean; onKey: (k: auth.PendingKey) => void }) {
  const [cur, setCur] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const { busy, error, setError, run } = useAction();
  const go = () => {
    const p = passwordProblem(pw, pw2);
    if (p) return setError(p);
    run(async () => onKey(await auth.changePassword(cur, pw)));
  };
  return (
    <Acc icon="lock" title="Change password" sub="Signs out your other devices" open={open}>
      <p>Your photos stay as they are. Your other devices are signed out, and you get a new recovery key: the old one stops working.</p>
      <form onSubmit={(e) => { e.preventDefault(); go(); }}>
        <Field label="Current password" id="current" type="password" value={cur} onInput={setCur} autocomplete="current-password" />
        <NewPasswordFields label="New password" pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        <ErrorLine text={error} />
        {changed && <p class="ok" role="status">Password changed. Your new recovery key is saved.</p>}
        <Submit busy={busy} label="Change password" busyLabel="Creating keys…" />
      </form>
    </Acc>
  );
}

/** Deletes the account and everything in it from this server, permanently (Google Play's account deletion rule, too). */
function DeleteAccount() {
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState("");
  const [sure, setSure] = useState(false);
  const { busy, error, run } = useAction();
  const step = useSecondStep();
  const go = (withPasskey = false) => run(() => step.send(async (sec) => { await auth.deleteAccount(cur, sec); window.dispatchEvent(new Event("cf-account-deleted")); }, withPasskey));
  return (
    <Acc icon="trash" title="Delete account" sub="Delete your account and all your photos">
      <p class="warning">Deletes your account and <strong>all your photos, videos, albums, people and search data</strong> from this server right away. Not even an administrator can bring them back. All your devices are signed out and delete what they keep.</p>
      <p>Download anything you want to keep first. Server backups an administrator made expire on their own schedule.</p>
      {mem.me!.user.role === "admin" && <p class="hint">If you are the only administrator, make someone else an administrator first.</p>}
      {!open ? (
        <button class="btn secondary warn" onClick={() => setOpen(true)}>Delete my account…</button>
      ) : (
        <form onFocusIn={step.warm} onSubmit={(e) => { e.preventDefault(); go(); }}>
          <Field label="Your password" id="del-password" type="password" value={cur} onInput={setCur} autocomplete="current-password" autofocus />
          {step.field}
          <label class="check"><input type="checkbox" checked={sure} onChange={(e) => setSure((e.target as HTMLInputElement).checked)} /> I understand my photos and videos are deleted permanently</label>
          <ErrorLine text={error} />
          <div class="row">
            <button type="submit" class="btn danger" disabled={busy || !sure || !cur}>{busy ? <><Loader />Deleting…</> : "Delete account"}</button>
            {step.passkey && <button type="button" class="btn secondary" disabled={busy || !sure || !cur} onClick={() => go(true)}>Delete account with a passkey</button>}
            <button type="button" class="btn secondary" onClick={() => { setOpen(false); setCur(""); setSure(false); step.setCode(""); }}>Cancel</button>
          </div>
        </form>
      )}
    </Acc>
  );
}

/** Two-step sign-in: a code from an authenticator app, or a passkey, at every new sign-in. Unlocking this browser again
 *  doesn't ask. Its passkeys are added and removed under Passkeys (PasskeysPanel), with the account's other ones. */
export type TfMode = "" | "setup" | "qr" | "off" | "new" | "codes" | "removeapp";

/** The recovery codes, shown once: when two-step sign-in comes on, and when new ones are made. */
export function RecoveryCodes(p: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const email = mem.me!.user.email;
  return (
    <>
      <p>Each of these codes signs you in once instead of a code from your app or a passkey, for when your phone is lost. <strong>They're shown only now.</strong></p>
      <ol class="words codes" aria-label="Recovery codes">{p.codes.map((c) => <li key={c}><code>{c}</code></li>)}</ol>
      <div class="row">
        <button class="btn secondary" onClick={() => copySecret(p.codes.join("\n")).then(() => setCopied(true), () => setCopied(false))}>{copied ? "Copied" : "Copy"}</button>
        <a class="btn secondary" download="cipherfilm-recovery-codes.txt" href={"data:text/plain;charset=utf-8," + encodeURIComponent(tf.codesFile(email, p.codes))}>Download</a>
      </div>
      <label class="check"><input type="checkbox" checked={saved} onChange={(e) => setSaved((e.target as HTMLInputElement).checked)} /> I've saved these codes somewhere safe</label>
      <button class="btn" disabled={!saved} onClick={p.onDone}>Done</button>
    </>
  );
}


function RecoveryKeyPanel({ onNew, open: shown }: { onNew: (k: auth.PendingKey) => void; open?: boolean }) {
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState("");
  const { busy, error, run } = useAction();
  return (
    <Acc icon="key" title="Recovery key" sub="The only way back in if you forget your password" open={shown || undefined}>
      <p>Keep it somewhere safe, like a password manager or a printed copy. It can't be shown again, but you can make a new one. <strong>The old key stops working once you save the new one.</strong></p>
      {!open ? (
        <button class="btn secondary" onClick={() => setOpen(true)}>Make a new recovery key…</button>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => onNew(await auth.rotateRecoveryKey(cur))); }}>
          <Field label="Your password" id="rk-password" type="password" value={cur} onInput={setCur} autocomplete="current-password" autofocus />
          <ErrorLine text={error} />
          <div class="row">
            <Submit busy={busy} label="Make new recovery key" busyLabel="Creating…" />
            <button type="button" class="btn secondary" onClick={() => { setOpen(false); setCur(""); }}>Cancel</button>
          </div>
        </form>
      )}
    </Acc>
  );
}


function StoragePanel() {
  return (
    <Acc icon="cloud" title="Storage" sub="How much you use, and what takes the space">
      <MyStorage />
    </Acc>
  );
}

interface Device { id: string; device: string; created_at: number; last_seen: number; current: boolean; indexer: boolean }

const seenAgo = (sec: number) => {
  const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
  if (m < 2) return "active now";
  if (m < 60) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return h === 1 ? "an hour ago" : `${h} hours ago`;
  return new Date(sec * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
};

/** Every device signed in to this account (docs/SEARCH.md "Devices"): sign out one that is lost or not yours. It
 *  deletes what it keeps of the library the next time it reaches the server. */
function DevicesPanel({ open }: { open?: boolean }) {
  const [list, setList] = useState<Device[] | null>(null);
  const [idle, setIdle] = useState(IDLE_DEFAULT);
  const [ask, setAsk] = useState<Device | "others" | "unused" | null>(null);
  // each device's last upload, from the storage overview (an older server has none)
  const [backup, setBackup] = useState<Map<string, StorageDevice>>(new Map());
  const { busy, error, run } = useAction();
  const load = () => Promise.all([
    api<{ sessions: Device[]; idle_days?: number }>("GET", "/api/me/sessions").then((r) => { setList(r.sessions); setIdle(idleDaysOf(r.idle_days)); }, () => setList([])),
    api<AccountStorage>("GET", "/api/me/storage").then((a) => setBackup(backupById(a)), () => {}),
  ]);
  useEffect(() => { load(); }, []);
  const others = list?.filter((d) => !d.current).length ?? 0;
  const unused = list ? unusedDevices(list, idle, Date.now() / 1000).length : 0;
  const choose = (days: number) => run(async () => {
    const r = await api<{ idle_days: number }>("PUT", "/api/me/device-idle", { days });
    setIdle(idleDaysOf(r.idle_days));
    setAsk(null);
  });
  return (
    <Acc icon="shield" title="Devices" sub="Where you're signed in, and when each last uploaded" open={open}>
      {!list ? <Loading inline label="Checking…" /> : (
        <ul class="devices">
          {list.map((d) => {
            const up = backup.get(d.id);
            const warn = up ? staleText(up) : "";
            const upload = uploadLine(up);
            return (
            <li key={d.id} class={warn ? "stale" : undefined}>
              <div class="devtext">
                <strong>{d.device || "Unknown device"}</strong>
                <span class="small">
                  {d.current ? "This browser" : seenAgo(d.last_seen)}{upload && ` · ${upload}`} · signed in {new Date(d.created_at * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}
                  {d.indexer && " · indexes your photos for search"}
                </span>
                {warn && <span class="warnline" role="note"><Icon name="info" size={16} />{warn}</span>}
              </div>
              {!d.current && (ask === d ? (
                <span class="row">
                  <button class="btn danger small" disabled={busy} onClick={() => run(async () => { await api("DELETE", `/api/me/sessions/${d.id}`); setAsk(null); await load(); })}>Sign out</button>
                  <button class="btn secondary small" onClick={() => setAsk(null)}>Cancel</button>
                </span>
              ) : <button class="btn secondary small" onClick={() => setAsk(d)}>Sign out…</button>)}
            </li>
            );
          })}
        </ul>
      )}
      {ask && ask !== "others" && ask !== "unused" && <p class="hint">{ask.device || "This device"} must sign in again, and deletes what it keeps of your library (thumbnails, search) the next time it reaches the server.</p>}
      {others > 1 && (ask === "others" ? (
        <div class="row">
          <button class="btn danger" disabled={busy} onClick={() => run(async () => { await api("POST", "/api/me/sessions/end-others"); setAsk(null); await load(); })}>Sign out {others} devices</button>
          <button class="btn secondary" onClick={() => setAsk(null)}>Cancel</button>
        </div>
      ) : <button class="btn secondary" onClick={() => setAsk("others")}>Sign out all other devices…</button>)}
      <fieldset class="idle">
        <legend>Sign out devices not used for</legend>
        <div class="row">
          {IDLE_CHOICES.map((d) => (
            <label key={d} class="check"><input type="radio" name="device-idle" checked={idle === d} disabled={busy} onChange={() => choose(d)} /> {idleLabel(d)}</label>
          ))}
        </div>
        <p class="hint">A device signed out this way must sign in again, and deletes what it keeps of your library the next time it reaches the server.</p>
      </fieldset>
      {unused > 0 && (ask === "unused" ? (
        <>
          <p class="hint">{unused === 1 ? "1 device hasn't" : `${unused} devices haven't`} been used for more than {idleLabel(idle)}. They must sign in again, and delete what they keep of your library the next time they reach the server.</p>
          <div class="row">
            <button class="btn danger" disabled={busy} onClick={() => run(async () => { await api("POST", "/api/me/sessions/end-unused"); setAsk(null); await load(); })}>{unusedButton(unused)}</button>
            <button class="btn secondary" onClick={() => setAsk(null)}>Cancel</button>
          </div>
        </>
      ) : <button class="btn secondary" onClick={() => setAsk("unused")}>Sign out unused devices now ({unused})…</button>)}
      <p class="hint">Search: one device indexes your photos and stores the index encrypted; the others use it. To change which one, open Search and people in that app and choose “Index here”.</p>
      <BrowserAlerts />
      <ErrorLine text={error} />
    </Acc>
  );
}

/** Notices as this browser's notifications while the tab is hidden (noticeAlerts.ts): off unless turned on here. */
function BrowserAlerts() {
  const on = useBrowserAlerts();
  const [refused, setRefused] = useState(false);
  if (!on && !browserAlertsPossible()) return <p class="hint">This browser doesn't allow notifications from Cipherfilm. The banner still shows a new sign-in when you come back.</p>;
  return (
    <>
      <label class="check"><input type="checkbox" checked={on} onChange={async (e) => {
        const want = (e.target as HTMLInputElement).checked;
        setRefused(want && !(await setBrowserAlerts(want))); // the browser's own question, on this click
        if (!want) await setBrowserAlerts(false);
      }} /> Notify me in this browser about a new sign-in while this tab is in the background</label>
      <p class="hint">{refused ? "The browser didn't allow notifications." : "Only while this tab is open. The notification's title says only “New sign-in to Cipherfilm”; the text names the device and the time, as the banner does."}</p>
    </>
  );
}

/** Search by what is in a photo: what this browser can find, and (if an admin allows it) explicit search. */
function SearchPanel() {
  const [, setTick] = useState(0);
  const [explicit, setExplicitState] = useState<boolean | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => {
    let alive = true;
    Promise.all([refreshIndex(true), loadPeople()]).then(() => alive && setExplicitState(explicitChosen()), () => alive && setExplicitState(explicitChosen()));
    return () => { alive = false; };
  }, []);
  const allowed = !!mem.me?.user.nsfw;
  const n = vectorCount(family), other = oldCount();
  // the search model from Hugging Face: asked before it is downloaded, shown when it is here (search/consent.ts)
  useModelConsent();
  const [adopted, setAdopted] = useState(false);
  useEffect(() => { adoptCached().then(() => setAdopted(true)); }, []);
  const [ask, setAsk] = useState(false);
  const model = useAction();
  const got = downloaded();
  const agreed = modelsAgreed(family);
  // what is really in this browser, not only agreed to; and a download running (also one a search started)
  const here = useModelOnDevice(family);
  const dl = useModelDownload();
  const fetchModel = () => model.run(async () => { await loadModel(family); });
  const yes = () => { agreeModels(family); setAsk(false); fetchModel(); };
  const off = () => model.run(async () => { await forgetContentModels(); setAsk(false); });
  const busyDl = dl.phase === "downloading";
  return (
    <Acc icon="search" title="Search" sub="Find photos by what is in them">
      {!indexChecked() ? <Loading inline label="Checking…" /> : n === 0 && other === 0 ? (
        <p>To find photos by what's in them (dog, beach, birthday), <strong>turn on search in the Android app</strong> (Search and people). This browser then uses what the app found.</p>
      ) : (
        <p>{n === 1 ? "1 photo" : `${n} photos`} can be found by what is in them. Combine with a date or a name, like “beach 2023” or “Anna cake”.{other > 0 && ` ${other === 1 ? "1 more photo" : `${other} more photos`} can be found once your Android app has updated the index to the new search model.`} Runs in this browser; your search words never leave it. Needs a {mb(TEXT_MODELS[family].size + TOKENIZER.size)} model, downloaded once from the site where the models are published, after you agree.</p>
      )}
      {adopted && (agreed || got || (indexChecked() && n + other > 0)) && (
        busyDl || dl.phase === "error" ? <ModelProgress onRetry={fetchModel} /> :
        agreed && here ? (
          <>
            <p class="hint">{got?.at ? `Search model downloaded on ${new Date(got.at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}, ${mb(got.bytes)}.` : `Search model downloaded${got ? `, ${mb(got.bytes)}` : ""}.`} The site it came from saw this device's IP address, nothing of your photos.</p>
            <button class="btn secondary" disabled={model.busy} onClick={off}>Turn off and delete the model</button>
          </>
        ) : agreed && here === false ? (
          <>
            <p class="hint">Search is turned on in this browser, but the search model isn't downloaded yet.</p>
            <button class="btn" disabled={model.busy} onClick={fetchModel}>Download the model now</button>
          </>
        ) : here === null && agreed ? <Loading inline label="Checking…" /> : !ask && (
          <button class="btn" disabled={model.busy} onClick={() => setAsk(true)}>Turn on search in this browser…</button>
        )
      )}
      {ask && <ModelConsent family={family} busy={model.busy} onYes={yes} onLater={() => setAsk(false)} />}
      <ErrorLine text={dl.phase === "error" ? "" : model.error ?? ""} />
      {allowed && explicit !== null && (
        <>
          <label class="check">
            <input type="checkbox" role="switch" checked={explicit} disabled={busy}
              onChange={(e) => {
                const on = (e.target as HTMLInputElement).checked;
                setExplicitState(on); // at once; put back if saving fails
                run(async () => { try { await setExplicit(on); } catch (x) { setExplicitState(!on); throw x; } setTick((t) => t + 1); });
              }} />
            Explicit search
          </label>
          <p class="hint">Off, search leaves out photos and words it takes for explicit content. On, it finds everything. <strong>This applies to all your devices</strong> (not the Android app from the app store, which always leaves them out).</p>
          <ErrorLine text={error} />
        </>
      )}
    </Acc>
  );
}

/** Sharing (docs/SHARING.md §2): this account's fingerprint, the people whose keys it pinned, and the warnings: the
 *  server's copy of the signing key isn't this account's (put the right one back), the pins were rolled back. */
const ContactVerify = lazy(() => import("../share/verifydlg").then((m) => m.ContactVerify), () => null);
const PartnerPanel = lazy(() => import("../share/partnerui").then((m) => m.PartnerPanel), () => null);

function SharingPanel({ open }: { open?: boolean }) {
  const [verifying, setVerifying] = useState<{ userId: string; email: string } | null>(null);
  const [state, setState] = useState(sigState());
  const [, tick] = useState(0);
  const [fp, setFp] = useState<string[]>([]);
  const [fixing, setFixing] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => {
    const a = onSigState(() => setState(sigState()));
    const b = onContacts(() => tick((n) => n + 1));
    ownFingerprint().then(setFp, () => {});
    loadContacts().catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load your contacts."));
    return () => { a(); b(); };
  }, []);
  const list = contactList();
  const off = mem.me!.sharing === false;
  return (
    <Acc icon="users" title="Sharing" sub={off ? "Turned off for your account by an administrator" : state === "mismatch" || contactsBlocked() ? "Sharing needs attention" : `Shares with ${list.length} ${list.length === 1 ? "person" : "people"}`} open={open || state === "mismatch" || !!contactsBlocked() || undefined}>
      {state === "mismatch" && (
        <div class="warning" role="alert">
          <p><strong>Your sharing key on the server isn't the one your devices make.</strong> Someone with access to the server may have changed it, so people who share with you could be sending to the wrong key. Put your own key back.</p>
          {fixing ? <ProofForm intro="" submit="Put my key back" second={!!mem.me!.two_factor} passkey={false} onSubmit={async (proof) => { await replaceSigKey(proof); setFixing(false); }} onCancel={() => setFixing(false)} />
            : <button class="btn small" onClick={() => setFixing(true)}>Put my key back…</button>}
        </div>
      )}
      {contactsRolledBack() && !contactsBlocked() && <p class="warning small" role="alert">The server sent an older copy of your contacts than this browser has seen. This browser's copy is used.</p>}
      {contactsBlocked() === "account" && (
        <div class="warning" role="alert"><p><strong>Sharing is stopped.</strong> The server reports your account differently than this browser knows it. Someone with access to the server may be trying to swap keys. Ask your administrator.</p></div>
      )}
      {(contactsBlocked() === "missing" || contactsBlocked() === "unreadable") && (
        <div class="warning" role="alert">
          <p><strong>Sharing is stopped: your list of trusted keys is {contactsBlocked() === "missing" ? "missing on the server" : "unreadable"}.</strong> Someone with access to the server may have hidden it to swap the key of a person you share with. Try again later, or sign in on a device you used for sharing before.</p>
          {restarting ? (
            <>
              <p>Only start a new list if you know why the old one is gone. What this device can still read of it is kept. Afterwards, verify encryption again with everyone you share with.</p>
              <div class="row">
                <button class="btn danger small" onClick={() => { setErr(""); startContactsAgain().then(() => setRestarting(false), (e) => setErr(e instanceof Error ? e.message : "Couldn't start a new list.")); }}>Start a new list</button>
                <button class="btn secondary small" onClick={() => setRestarting(false)}>Cancel</button>
              </div>
            </>
          ) : <button class="btn secondary small" onClick={() => setRestarting(true)}>Start a new list…</button>}
        </div>
      )}
      {off && <p>An administrator turned off sharing for your account. Albums shared before can still be viewed; nothing new can be shared.</p>}
      <p>Your sharing fingerprint. To check someone's, use Verify encryption next to them in an album.</p>
      <p class="fingerprint mono" aria-label="Your fingerprint">{fp.join(" ")}</p>
      <BlockedList />
      {!off && !contactsBlocked() && state !== "mismatch" && <PartnerPanel setNote={setNote} />}
      {note && <p class="small" role="status">{note}</p>}
      <h3>People you share with</h3>
      <ErrorLine text={err} />
      {list.length === 0 ? <p class="small">No one yet. People you share with, or who share with you, show up here.</p> : (
        <ul class="people">
          {list.map((c) => (
            <li key={c.userId} class="person">
              <span class="avatar" aria-hidden="true">{c.email.slice(0, 1).toUpperCase()}</span>
              <div class="pmain"><strong class="email">{c.email}</strong><span class="pmeta">{c.compared ? <span class="pill active">Verified</span> : <span class="pill">Not verified</span>}{c.changedAt !== undefined && <span class="pill disabled">Key changed</span>}<span class="small">Since {new Date(c.at * 1000).toLocaleDateString()}</span></span></div>
              <div class="pactions"><button class="btn secondary small" onClick={() => setVerifying({ userId: c.userId, email: c.email })}><Icon name="shield" size={18} />Verify<span class="sr"> encryption with {c.email}</span></button></div>
            </li>
          ))}
        </ul>
      )}
      {verifying && <ContactVerify userId={verifying.userId} email={verifying.email} onClose={() => setVerifying(null)} />}
    </Acc>
  );
}

export function Acc(p: { icon: IconName; title: string; sub: string; children: any; open?: boolean }) {
  // opened (and shown) when a notice led here ("Review devices")
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => { if (p.open) ref.current?.scrollIntoView({ block: "start" }); }, [p.open]);
  return (
    <details class="acc" ref={ref} open={p.open || undefined}>
      <summary>
        <span class="accicon"><Icon name={p.icon} size={22} /></span>
        <span class="acctext"><strong>{p.title}</strong><span>{p.sub}</span></span>
        <span class="chev"><Icon name="chevdown" /></span>
      </summary>
      <div class="accbody">{p.children}</div>
    </details>
  );
}
