import { Icon, IconName } from "./icons";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api";
import { copySecret } from "./clipboard";
import * as auth from "./auth";
import { mem } from "./state";
import { mapProvider, mapProviderLong, PRIVACY_URL, setMapOn, useMapOn } from "./map/consent";
import { setMemoriesOn, useMemoriesOn } from "./memories/setting";
import { setMotionAutoplay, useMotionAutoplay } from "./motion/web";
import { keepOn, onKeepChange } from "./keep";
import { openReviewsMenu } from "./memories/reviews";
import { browserAlertsPossible, setBrowserAlerts, useBrowserAlerts } from "./noticeAlerts";
import { Loader, Loading } from "./loader";
import { BackupReport, backupState } from "./backup";
import { AdminStorage, MyStorage } from "./storageui";
import { type AccountStorage, type StorageDevice, backupById, staleText, uploadLine } from "./storage";
import { gbBytes, gbText, uptimeText } from "./limits";
import { explicitChosen, indexChecked, loadPeople, refreshIndex, setExplicit } from "./people/people";
import { forgetContentModels, loadModel, oldCount, useModelDownload, useModelOnDevice, vectorCount } from "./search/content";
import { adoptCached, agreeModels, downloaded, mb, modelsAgreed, useModelConsent } from "./search/consent";
import { ModelConsent, ModelProgress } from "./search/consentui";
import { FAMILY as family, TEXT_MODELS, TOKENIZER } from "./search/rank";
import * as tf from "./twofactor";
import * as pk from "./passkeys";
import { IDLE_CHOICES, IDLE_DEFAULT, idleDaysOf, idleLabel, unusedButton, unusedDevices } from "./devices";
import { SharedLinksPanel } from "./share/links";
import { AdminReports, reasonLabel } from "./share/adminreports";
import { BlockedList } from "./share/safetyui";
import { lazy } from "./lazy";
import { Card, ErrorLine, Field, KeepButton, NewPasswordFields, Submit, VersionLine, fmtGB, passwordProblem, useAction } from "./components";
import { onSigState, replaceSigKey, sigState } from "./sigkey";
import { PairPanel } from "./pairui";
import { adminUnlink as ssoUnlinkUser } from "./sso";
import { contactList, contactsBlocked, contactsRolledBack, loadContacts, onContacts, ownFingerprint, startContactsAgain } from "./contacts";

type Nav = (to: string) => void;

// single sign-on (sso.ts): its own chunk, shown only on servers that have it
const SsoPanel = lazy(() => import("./ssosettings").then((m) => m.SsoPanel), () => null);
const AdminSso = lazy(() => import("./ssosettings").then((m) => m.AdminSso));

export function Setup({ onKeys }: { onKeys: (k: auth.PendingKey) => void }) {
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const { busy, error, setError, run } = useAction();
  return (
    <Card title="Set up Cipherfilm" sealed>
      <p>Creates the administrator account. The setup token is in the server log, after <em>FIRST-TIME SETUP</em>.</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        const p = passwordProblem(pw, pw2);
        if (p) return setError(p);
        run(async () => onKeys(await auth.setup(token, email, pw)));
      }}>
        <Field label="Setup token" id="token" value={token} onInput={setToken} autocomplete="off" autofocus />
        <Field label="E-mail" id="email" type="email" value={email} onInput={setEmail} autocomplete="username" hint="Only used to sign in. Cipherfilm never sends e-mail." />
        <NewPasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        <ErrorLine text={error} />
        <Submit busy={busy} label="Create account" busyLabel="Creating keys…" />
      </form>
    </Card>
  );
}

export function Invite({ token, onKeys, nav }: { token: string; onKeys: (k: auth.PendingKey) => void; nav: Nav }) {
  const [email, setEmail] = useState<string | null>(null);
  const [bad, setBad] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const { busy, error, setError, run } = useAction();
  useEffect(() => {
    auth.inviteEmail(token).then(setEmail, () => setBad("This invite link has expired or was already used. Ask for a new one."));
  }, [token]);
  if (bad) return <Card title="Invite not valid"><p>{bad}</p><p class="aside"><a href="/" onClick={(e) => { e.preventDefault(); nav("/"); }}>Go to sign in</a></p></Card>;
  if (email === null) return <Card title="Accept your invite"><Loading inline label="Checking your invite…" /></Card>;
  return (
    <Card title="Create your account" sealed>
      <p>You've been invited to Cipherfilm. Choose a password.</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        const p = passwordProblem(pw, pw2);
        if (p) return setError(p);
        run(async () => onKeys(await auth.acceptInvite(token, email, pw)));
      }}>
        <Field label="E-mail" id="email" type="email" value={email} onInput={() => {}} readOnly autocomplete="username" />
        <NewPasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        <ErrorLine text={error} />
        <Submit busy={busy} label="Create account" busyLabel="Creating keys…" />
      </form>
    </Card>
  );
}

/** Shows a new recovery key; a replacement is stored only on Continue, after "I've saved it", so until then the
 *  previous key keeps working. A new account's key was stored with the account (auth.PendingKey). */
export function RecoveryKey({ pending, onDone, onRestart, title = "Save your recovery key", replacing = false, lead = "The only way back in if you forget your password." }:
  { pending: auth.PendingKey; onDone: () => void; onRestart?: () => void; title?: string; replacing?: boolean; lead?: string }) {
  const { words, email } = pending;
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useAction();
  // a replaced key is stored on Continue: with two-step sign-in on, the second step goes with it (a code is used up).
  // A recovery has no session: what the step can be comes with the pending key, as the server told it
  const need = pending.step;
  const step = useSecondStep(need ? { on: need.on, passkey: need.passkey && pk.passkeysSupported(), challenge: need.challenge } : replacing ? {} : { on: false });
  useEffect(() => { if (saved) step.warm(); }, [saved, step.passkey]);
  const go = (withPasskey = false) => run(() => step.send(async (sec) => { await pending.commit(sec); onDone(); }, withPasskey));
  // a password change that can't be saved any more (or was saved without the key): Continue can't help, start over
  const ended = !!onRestart && (error === auth.PASSWORD_CHANGE_ENDED || error === auth.KEY_NOT_KEPT);
  const text = words.join(" ");
  const file = `Cipherfilm recovery key for ${email}\n\n${words.map((w, i) => `${i + 1}. ${w}`).join("\n")}\n\nKeep this somewhere safe and private. Anyone with it can reset your password.\n`;
  return (
    <Card title={title} sealed wide>
      <p class="lead">{lead}</p>
      <ol class="words" aria-label="Recovery key, 24 words in order">
        {words.map((w, i) => <li key={i}><span class="n">{i + 1}</span>{w}</li>)}
      </ol>
      <div class="row no-print">
        <button class="btn secondary" onClick={async () => { try { await copySecret(text); setCopied(true); } catch { setCopied(false); } }}>{copied ? "Copied" : "Copy"}</button>
        <a class="btn secondary" download="cipherfilm-recovery-key.txt" href={"data:text/plain;charset=utf-8," + encodeURIComponent(file)}>Download</a>
        <button class="btn secondary" onClick={() => window.print()}>Print</button>
      </div>
      <p class="warning"><strong>If you lose both your password and your recovery key, your photos are lost.</strong> Not even the administrator can recover them.</p>
      {replacing && <p class="small">Server backups made before today still need your old password or old recovery key. Keep the old key until those backups are gone.</p>}
      <label class="check no-print"><input type="checkbox" checked={saved} onChange={(e) => setSaved((e.target as HTMLInputElement).checked)} /> I've saved my recovery key somewhere safe</label>
      {step.on && <div class="no-print"><p class="small">Your account uses two-step sign-in: confirm the new key with {need && !need.totp ? "a recovery code" : "a code from your app or a recovery code"}{step.passkey ? ", or a passkey" : ""}.</p>{step.field}
        {need && <p class="hint small">Lost your phone, your passkeys and your recovery codes? Ask your administrator to turn off two-step sign-in for your account.</p>}</div>}
      {error === auth.RECOVERY_ENDED ? <><ErrorLine text={error} /><a class="btn no-print" href="/recover">Start again</a></>
        : ended ? <><ErrorLine text={error} /><button class="btn no-print" onClick={onRestart}>{error === auth.KEY_NOT_KEPT ? "Back to Account" : "Start again"}</button></>
        : error && <ErrorLine text={`The new key isn't saved yet. ${error} Press Continue to try again.`} />}
      {error !== auth.RECOVERY_ENDED && !ended && <>
      <button class="btn no-print" disabled={!saved || busy || (step.on && !step.code.trim())} onClick={() => go()}>{busy ? <><Loader />Saving…</> : "Continue"}</button>
      {step.passkey && <button class="btn secondary no-print" disabled={!saved || busy} onClick={() => go(true)}>Continue with a passkey</button>}
      </>}
    </Card>
  );
}

export function Recover({ nav, onKeys }: { nav: Nav; onKeys: (k: auth.PendingKey) => void }) {
  const [email, setEmail] = useState("");
  const [words, setWords] = useState("");
  const [handle, setHandle] = useState<auth.RecoveryHandle | null>(null);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const { busy, error, setError, run } = useAction();
  const count = words.trim() ? words.trim().split(/\s+/).length : 0;
  const back = <p class="aside"><a href="/" onClick={(e) => { e.preventDefault(); nav("/"); }}>Back to sign in</a></p>;
  if (!handle) {
    return (
      <Card title="Reset your password" sealed>
        <p>Enter your e-mail and your 24-word recovery key. Your photos stay as they are.</p>
        <form onSubmit={(e) => { e.preventDefault(); run(async () => setHandle(await auth.recoverStart(email, words))); }}>
          <Field label="E-mail" id="email" type="email" value={email} onInput={setEmail} autocomplete="username" autofocus />
          <div class="field">
            <label for="words">Recovery key</label>
            <textarea id="words" name="words" rows={4} value={words} required spellcheck={false} autocapitalize="none" autocomplete="off"
              aria-describedby="words-hint" onInput={(e) => setWords((e.target as HTMLTextAreaElement).value)} />
            <p class="hint" id="words-hint">{count} of 24 words. Paste them all, separated by spaces.</p>
          </div>
          <ErrorLine text={error} />
          <Submit busy={busy} label="Check recovery key" busyLabel="Checking…" />
        </form>
        <p class="warning small">If you lose both your password and your recovery key, your photos are lost.</p>
        {back}
      </Card>
    );
  }
  return (
    <Card title="Choose a new password" sealed>
      <p>Recovery key accepted. Choose a new password. You'll get a <strong>new</strong> recovery key, and the old one stops working.</p>
      {handle.twoFactor && <p class="small">Your account uses two-step sign-in: after saving the new recovery key, you confirm the reset with {handle.totp ? "a code from your app or a recovery code" : "a recovery code"}{handle.passkey && pk.passkeysSupported() ? ", or a passkey" : ""}.</p>}
      <form onSubmit={(e) => {
        e.preventDefault();
        const p = passwordProblem(pw, pw2);
        if (p) return setError(p);
        run(async () => onKeys(await auth.recoverFinish(handle, pw)));
      }}>
        <NewPasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        <ErrorLine text={error} />
        <Submit busy={busy} label="Set new password" busyLabel="Creating keys…" />
      </form>
    </Card>
  );
}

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
type TfMode = "" | "setup" | "qr" | "off" | "new" | "codes" | "removeapp";

/** The recovery codes, shown once: when two-step sign-in comes on, and when new ones are made. */
function RecoveryCodes(p: { codes: string[]; onDone: () => void }) {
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

function TwoFactorPanel({ open }: { open?: boolean }) {
  const [st, setSt] = useState<tf.TwoFactorStatus | null>(null);
  const [keys, setKeys] = useState<pk.Passkey[]>([]);
  const [mode, setMode] = useState<TfMode>("");
  const [code, setCode] = useState("");
  const [secret, setSecret] = useState<tf.TwoFactorSetup | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [copied, setCopied] = useState("");
  // once the person worked in it, the panel stays open when a step ends (it would close and hide the new state)
  const [stay, setStay] = useState(false);
  useEffect(() => { if (mode) setStay(true); }, [mode]);
  const { busy, error, setError, run } = useAction();
  const load = () => {
    // the other panels that ask for the second step follow (useSecondStep)
    tf.status().then((s) => { setSt(s); if (mem.me) mem.me.two_factor = s.enabled; window.dispatchEvent(new Event("cf-two-factor")); }, () => {});
    pk.list().then((l) => setKeys(l.passkeys), () => setKeys([]));
  };
  useEffect(() => { load(); }, []);
  // a passkey added or removed under Passkeys can turn two-step sign-in on or off
  useEffect(() => { window.addEventListener("cf-passkeys", load); return () => window.removeEventListener("cf-passkeys", load); }, []);
  const reset = () => { setMode(""); setCode(""); setSecret(null); setError(""); setCopied(""); };
  const done = () => { reset(); load(); };
  const showCodes = (c: string[] | null) => { if (c && c.length) { setCodes(c); setMode("codes"); } else done(); };
  const copy = (what: string, text: string) => copySecret(text).then(() => setCopied(what), () => setCopied(""));
  const on = st?.enabled ?? !!mem.me!.two_factor;
  const totp = st?.totp ?? on; // an older server: on means the app
  const canPasskey = pk.passkeysSupported();
  const hereKeys = keys.filter((k) => k.here).length;
  if (st && !st.available) return null;
  const methods = [totp && "a code from your app", keys.length > 0 && "a passkey"].filter(Boolean).join(" or ");

  if (mode === "codes") {
    return (
      <Acc icon="key" title="Two-step sign-in" sub="Save your recovery codes" open>
        <RecoveryCodes codes={codes} onDone={() => { setCodes([]); done(); }} />
      </Acc>
    );
  }
  const proofFor = (intro: string, submit: string, act: (p: pk.Proof) => Promise<void>, danger = false, second = on) => (
    <ProofForm intro={intro} submit={submit} danger={danger} second={second} passkey={canPasskey && hereKeys > 0} onSubmit={act} onCancel={reset} />
  );
  return (
    <Acc icon="key" title="Two-step sign-in" sub={on ? `On: ${methods} at every new sign-in` : "Off"} open={open || stay || mode !== "" || undefined}>
      {mode === "" && !on && (
        <>
          <p>Ask for a second step when you sign in on a new device or browser: a 6-digit code from an authenticator app or password manager, or a passkey in your password manager or on a security key. Unlocking a device that is already signed in doesn't ask for it. Your password still unlocks your photos.</p>
          <div class="row">
            <button class="btn secondary" onClick={() => setMode("setup")}>Use an authenticator app…</button>
          </div>
          <p class="hint small">Or add a passkey as the second step under Passkeys.</p>
        </>
      )}
      {mode === "" && on && (
        <>
          <p>A new sign-in asks for {methods}. {st ? `${st.recovery_codes_left} of 10 recovery codes left.` : ""}</p>
          {st && st.recovery_codes_left <= 2 && <p class="warning small">Few recovery codes left. Make new ones so you aren't locked out if you lose your phone.</p>}
          <h3 class="subhead">Authenticator app</h3>
          {totp ? (
            <div class="row">
              <span class="small">On</span>
              {keys.length > 0 && <button class="btn secondary" onClick={() => setMode("removeapp")}>Remove…</button>}
            </div>
          ) : <button class="btn secondary" onClick={() => setMode("setup")}>Add an authenticator app…</button>}
          <h3 class="subhead">Passkeys</h3>
          <p class="small">{keys.length ? `${keys.length === 1 ? "One passkey is" : `${keys.length} passkeys are`} a second step.` : "None is a second step yet."} Add or remove them under Passkeys.</p>
          <h3 class="subhead">Recovery codes</h3>
          <div class="row">
            <button class="btn secondary" onClick={() => setMode("new")}>New recovery codes…</button>
            <button class="btn secondary warn" onClick={() => setMode("off")}>Turn off…</button>
          </div>
        </>
      )}
      {mode === "setup" && proofFor("", "Continue", async (p) => { setSecret(await tf.setup(p)); setMode("qr"); })}
      {mode === "qr" && secret && (() => {
        const qr = tf.qrFor(secret.uri);
        return (
          <form onSubmit={(e) => { e.preventDefault(); run(async () => { const c = await tf.enable(code); setCode(""); setSecret(null); showCodes(c); }); }}>
            <p>Scan this code with your authenticator app, or add it with the button on a phone, or type the key into it. Then enter the 6-digit code the app shows.</p>
            {/* on a phone the app is on the same device: the otpauth: address opens it (or a password manager) directly */}
            {tf.totpUri(secret.uri) && <a class="btn touch-only" href={secret.uri}>Open in authenticator app</a>}
            {/* drawn here from the key: the key never goes to a QR service */}
            {qr && <svg class="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="QR code for your authenticator app" shape-rendering="crispEdges">
              <rect width={qr.size} height={qr.size} fill="#fff" />
              <path d={qr.d} fill="#000" />
            </svg>}
            <p class="secret"><span class="small">Key</span> <code>{tf.groupSecret(secret.secret)}</code> <button type="button" class="link" onClick={() => copy("key", secret.secret)}>{copied === "key" ? "Copied" : "Copy"}</button></p>
            <Field label="Code from the app" id="tf-code" value={code} onInput={setCode} autocomplete="one-time-code" inputmode="numeric" pattern="[0-9 ]*" maxLength={7} autofocus={!tf.touchDevice()} />
            <ErrorLine text={error} />
            <div class="row">
              <Submit busy={busy} label="Turn on" busyLabel="Checking…" />
              <button type="button" class="btn secondary" onClick={reset}>Cancel</button>
            </div>
          </form>
        );
      })()}
      {mode === "off" && proofFor("Turning it off removes the authenticator app, your passkeys and recovery codes: your password alone signs in again.", "Turn off",
        async (p) => { await tf.disable(p); done(); }, true)}
      {mode === "new" && proofFor("Your old recovery codes stop working.", "Make new codes", async (p) => { setCodes(await tf.newCodes(p)); setMode("codes"); })}
      {mode === "removeapp" && proofFor("A new sign-in then asks for a passkey (or a recovery code).", "Remove the app", async (p) => { await tf.removeApp(p); done(); }, true)}
      {mode === "" && error && <ErrorLine text={error} />}
    </Acc>
  );
}

/** The second step of a change that asks for one while two-step sign-in is on (ProofForm; the password, the recovery
 *  key and deleting the account): a code from the app or a recovery code, or a passkey where this address has one.
 *  on, passkey: what the caller knows; left out, they follow the account (mem.me, the passkeys listed here), and a
 *  "second step required" answer turns the step on (two-step sign-in was turned on elsewhere). */
function useSecondStep(o: { on?: boolean; passkey?: boolean; eager?: boolean; id?: string; challenge?: () => Promise<Record<string, any>> } = {}) {
  const [known, setKnown] = useState(() => !!mem.me?.two_factor);
  const [asked, setAsked] = useState(false);
  // the server asked for the step and said a passkey of this address would do (a change without a session: recovery)
  const [askedKey, setAskedKey] = useState(false);
  const [hereKeys, setHereKeys] = useState(false);
  const [code, setCode] = useState("");
  const [changed, setChanged] = useState(0);
  const on = (o.on ?? known) || asked;
  useEffect(() => {
    if (o.on !== undefined) return;
    const f = () => { setKnown(!!mem.me?.two_factor); setAsked(false); setChanged((n) => n + 1); };
    window.addEventListener("cf-two-factor", f);
    return () => window.removeEventListener("cf-two-factor", f);
  }, []);
  useEffect(() => {
    if (o.passkey === undefined && on && pk.passkeysSupported()) pk.list().then((l) => setHereKeys(l.passkeys.some((k) => k.here)), () => setHereKeys(false));
  }, [on, changed]);
  const passkey = on && ((o.passkey ?? (pk.passkeysSupported() && hereKeys)) || (askedKey && !!o.challenge && pk.passkeysSupported()));
  // the passkey's challenge is fetched ahead, so the browser's dialog opens right on the tap (some allow it only then)
  const challenge = useRef<Promise<Record<string, any>> | null>(null);
  const fetchChallenge = o.challenge ?? (() => api<{ options: Record<string, any> }>("POST", "/api/me/2fa/passkey", {}).then((r) => r.options));
  const warm = () => { if (passkey && !challenge.current) { challenge.current = fetchChallenge(); challenge.current.catch(() => {}); } };
  useEffect(() => { if (o.eager) warm(); }, [passkey]);
  /** Runs act with the second step: the code typed (nothing while the step is off), or a passkey's answer. */
  const send = async (act: (second: tf.SecondStep) => Promise<void>, withPasskey = false) => {
    try {
      if (!withPasskey) {
        // a code check uses up a challenge fetched ahead (a recovery's does): the passkey gets a new one
        if (on) challenge.current = null;
        try { return await act(on ? { code } : {}); } catch (e) { warm(); throw e; }
      }
      const ready = challenge.current ?? fetchChallenge();
      challenge.current = null; // a challenge is answered once
      try {
        await act({ passkey: await pk.getPasskey(await ready) });
      } catch (e) { warm(); throw e; }
    } catch (e) {
      if (tf.needsStep(e)) { setAsked(true); if ((e as { body?: { passkey?: unknown } }).body?.passkey === true) setAskedKey(true); }
      throw tf.stepError(e);
    }
  };
  const field = on ? <Field label="Code from your app, or a recovery code" id={o.id ?? "step-code"} value={code} onInput={setCode} autocomplete="one-time-code" required={!passkey} /> : null;
  return { on, passkey, code, setCode, field, warm, send };
}

/** The password and, when two-step sign-in is on, a second step: a code (from the app or a recovery code) or a passkey. */
export function ProofForm(p: { intro: string; submit: string; danger?: boolean; second: boolean; passkey: boolean; onSubmit: (proof: pk.Proof) => Promise<void>; onCancel: () => void; cancel?: string }) {
  const [pw, setPw] = useState("");
  const { busy, error, run } = useAction();
  const step = useSecondStep({ on: p.second, passkey: p.second && p.passkey, eager: true, id: "tf-code" });
  // the step sends nothing when off; the endpoints of two-step sign-in itself want the code field while it is on
  const go = (withPasskey = false) => run(() => step.send(async (sec) => p.onSubmit({ current_auth: await auth.passwordProof(pw), ...(p.second && !withPasskey ? { code: step.code.trim() } : {}), ...tf.stepFields(sec) }), withPasskey));
  return (
    <form onSubmit={(e) => { e.preventDefault(); go(); }}>
      {p.intro && <p>{p.intro}</p>}
      <Field label="Your password" id="tf-password" type="password" value={pw} onInput={setPw} autocomplete="current-password" autofocus />
      {step.field}
      <ErrorLine text={error} />
      <div class="row">
        <Submit busy={busy} label={p.submit} busyLabel="Checking…" danger={p.danger} />
        {step.passkey && <button type="button" class="btn secondary" disabled={busy || !pw} onClick={() => go(true)}>{p.submit} with a passkey</button>}
        <button type="button" class="btn secondary" onClick={p.onCancel}>{p.cancel ?? "Cancel"}</button>
      </div>
    </form>
  );
}

/** Adding a passkey: a name, the password (and the second step while two-step sign-in is on), then the browser makes it. */
function AddPasskey(p: { second: boolean; passkey: boolean; onDone: (codes: string[] | null) => void; onCancel: () => void }) {
  const [name, setName] = useState(pk.suggestName(navigator.userAgent));
  const [options, setOptions] = useState<Record<string, any> | null>(null);
  const [first, setFirst] = useState("");
  const { busy, error, run } = useAction();
  // right after the password the browser's dialog opens; only a browser that wants a tap of its own for it (or a
  // dialog that was cancelled) gets the button below
  const begin = async (pr: pk.Proof) => {
    const o = await pk.beginAdd(pr);
    try {
      p.onDone(await pk.finishAdd(o, name));
    } catch (e) {
      setFirst(e instanceof Error ? e.message : String(e));
      setOptions(o);
    }
  };
  if (!options) {
    return (
      <>
        <p>A passkey lives in your password manager, your phone or computer, or on a security key. When you sign in on a new device, you confirm it instead of typing a code. Your password is still needed.</p>
        <Field label="Name" id="pk-name" value={name} onInput={setName} hint="To tell your passkeys apart, like the password manager or key it's in." />
        <ProofForm intro="" submit="Continue" second={p.second} passkey={p.passkey} onSubmit={begin} onCancel={p.onCancel} />
      </>
    );
  }
  // the browser's dialog right on this tap: some browsers allow it only then
  return (
    <>
      <p>The passkey wasn't created yet. Try again: your browser or password manager creates it.</p>
      <ErrorLine text={error || first} />
      <div class="row">
        <button class="btn" disabled={busy} onClick={() => run(async () => p.onDone(await pk.finishAdd(options, name)))}>{busy ? "Waiting…" : "Create the passkey"}</button>
        <button class="btn secondary" onClick={p.onCancel}>Cancel</button>
      </div>
    </>
  );
}

/** Passkeys: one list of the account's passkeys, each with what it is used for: signing in and unlocking without the
 *  password or a code (sign-in passkeys, server/signinpasskeys.go, each with a copy of the master key only it opens,
 *  PRF), the second step after the password (server/passkeys.go), or both. The server keeps two lists; one passkey for
 *  both is in both with the same credential id (pk.mergePasskeys). Each use is added and removed with the proof it
 *  needs: a sign-in use with the password (and the second step while two-step sign-in is on), a second-step use the
 *  same, removing a second step the password and a second step, removing a sign-in use nothing (it only takes access
 *  away). */
type PkMode = "" | "add" | "codes" | { remove: pk.AccountPasskey } | { rename: pk.AccountPasskey } | { asStep: pk.AccountPasskey }
  | { removeStep: pk.AccountPasskey; all?: boolean } | { removeSignin: pk.AccountPasskey };

function PasskeysPanel({ open }: { open?: boolean }) {
  const [keys, setKeys] = useState<pk.AccountPasskey[]>([]);
  const [available, setAvailable] = useState(true);
  const [st, setSt] = useState<tf.TwoFactorStatus | null>(null);
  const [mode, setMode] = useState<PkMode>("");
  const [codes, setCodes] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [stay, setStay] = useState(false);
  useEffect(() => { if (mode) setStay(true); }, [mode]);
  const { busy, error, setError, run } = useAction();
  const load = () => {
    const none = { passkeys: [], available: false, max: 0 };
    Promise.all([pk.signinList().catch(() => none), pk.list().catch(() => none), tf.status().catch(() => null)]).then(([a, b, s]) => {
      setKeys(pk.mergePasskeys(a.passkeys, b.passkeys)); setAvailable(a.available || b.available); setSt(s);
    });
  };
  useEffect(() => { load(); }, []);
  // two-step sign-in turned off (its passkeys go with it) or on elsewhere on this page
  useEffect(() => { window.addEventListener("cf-two-factor", load); return () => window.removeEventListener("cf-two-factor", load); }, []);
  const reset = () => { setMode(""); setError(""); };
  // two-step sign-in may have changed: its panel loads again (and tells the others)
  const done = (c?: string[] | null, text = "") => { setNote(text); if (c && c.length) { setCodes(c); setMode("codes"); } else reset(); load(); window.dispatchEvent(new Event("cf-passkeys")); };
  const canPasskey = pk.passkeysSupported();
  if (!available) return null;
  const on = st?.enabled ?? !!mem.me!.two_factor;
  const steps = keys.filter((k) => k.step);
  const hereSteps = steps.some((k) => k.step!.here);
  const totp = st?.totp ?? false;
  const proof = (intro: string, submit: string, act: (p: pk.Proof) => Promise<void>, danger = false) => (
    <ProofForm intro={intro} submit={submit} danger={danger} second={on} passkey={canPasskey && hereSteps} onSubmit={act} onCancel={reset} />
  );
  // the last second step and no authenticator app: removing it turns two-step sign-in off
  const lastStep = (k: pk.AccountPasskey) => steps.length === 1 && steps[0].key === k.key && !totp;
  const n = keys.length;
  const nSignin = keys.filter((k) => k.signin).length;
  const sub = !n ? "None yet" : `${n} passkey${n === 1 ? "" : "s"}${nSignin ? `, ${nSignin === n ? (n === 1 ? "signs" : "all sign") : `${nSignin} sign${nSignin === 1 ? "s" : ""}`} in without the password` : ", as a second step"}`;
  if (mode === "codes") {
    return (
      <Acc icon="fingerprint" title="Passkeys" sub="Save your recovery codes" open>
        <p>Two-step sign-in is on now: a new sign-in with your password also asks for a passkey or a code.</p>
        <RecoveryCodes codes={codes} onDone={() => { setCodes([]); reset(); }} />
      </Acc>
    );
  }
  const m = typeof mode === "object" ? mode : null;
  return (
    <Acc icon="fingerprint" title="Passkeys" sub={sub} open={open || stay || mode !== "" || undefined}>
      {mode === "" && (
        <>
          <p>A passkey lives in your password manager, your phone or computer, or on a security key, and is confirmed with your fingerprint, face or device PIN. Each one can sign you in without the password, be the second step after your password, or both.</p>
          {n > 0 && (
            <ul class="devices passkeys">
              {keys.map((k) => (
                <li key={k.key}>
                  <div class="devtext">
                    <strong>{k.name}</strong> <span class="pill">{pk.passkeyUse(k)}</span>
                    <p class="small">Added {new Date(k.created_at * 1000).toLocaleDateString()}{k.last_used_at > k.created_at ? `, last used ${new Date(k.last_used_at * 1000).toLocaleDateString()}` : ""}{k.here ? "" : ` · for ${k.rp_id}`}</p>
                    {k.step && !k.signin && <p class="small hint">To sign in without the password, a passkey has to be made for it: add one for signing in.</p>}
                  </div>
                  <div class="row">
                    <button class="btn secondary" onClick={() => setMode({ rename: k })}>Rename</button>
                    {k.signin && !k.step && <button class="btn secondary" onClick={() => setMode({ asStep: k })}>Also as a second step…</button>}
                    <button class="btn secondary warn" onClick={() => setMode({ remove: k })}>Remove…</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {note && <p class="hint small" role="status">{note}</p>}
          {canPasskey ? <button class="btn secondary" onClick={() => { setNote(""); setMode("add"); }}><Icon name="fingerprint" />Add a passkey…</button>
            : <p class="small">This browser can't use passkeys here{location.protocol === "https:" ? "" : " (it needs the https address)"}.</p>}
          <p class="hint small">Your password and recovery key keep working.</p>
          <ErrorLine text={error} />
        </>
      )}
      {mode === "add" && <AddAccountPasskey on={on} hereSteps={canPasskey && hereSteps} onDone={done} onCancel={reset} />}
      {m && "rename" in m && <RenamePasskey key={m.rename.key} k={{ id: m.rename.key, name: m.rename.name }} onDone={() => done()} onCancel={reset}
        save={async (_id, name) => { if (m.rename.signin) await pk.signinRename(m.rename.signin.id, name); if (m.rename.step) await pk.rename(m.rename.step.id, name); }} />}
      {m && "asStep" in m && proof(`"${m.asStep.name}" then also counts as the second step after your password, instead of a code.${on ? "" : " Two-step sign-in comes on with it."}`, "Use as a second step",
        async (p) => done(await pk.signinAsSecondStep(m.asStep.signin!.id, p)))}
      {m && "remove" in m && (m.remove.signin && m.remove.step ? (
        <>
          <p>"{m.remove.name}" signs you in and is a second step. What should it stop doing?</p>
          <div class="row">
            <button class="btn secondary warn" onClick={() => setMode({ removeSignin: m.remove })}>Stop signing in with it…</button>
            <button class="btn secondary warn" onClick={() => setMode({ removeStep: m.remove })}>Stop using it as a second step…</button>
            <button class="btn secondary warn" onClick={() => setMode({ removeStep: m.remove, all: true })}>Remove it completely…</button>
            <button class="btn secondary" onClick={reset}>Cancel</button>
          </div>
        </>
      ) : m.remove.signin ? <RemoveSignin k={m.remove} busy={busy} error={error} run={run} onDone={() => done()} onCancel={reset} />
        : proof(lastStep(m.remove) ? `Removing "${m.remove.name}", your only second step, turns two-step sign-in off.` : `Remove "${m.remove.name}"? It can't be used to sign in any more.`,
          "Remove", async (p) => { await pk.remove(m.remove.step!.id, p); done(); }, true))}
      {m && "removeSignin" in m && <RemoveSignin k={m.removeSignin} busy={busy} error={error} run={run} onDone={() => done()} onCancel={reset} />}
      {m && "removeStep" in m && proof(
        (lastStep(m.removeStep) ? `"${m.removeStep.name}" is your only second step: two-step sign-in turns off.` : `"${m.removeStep.name}" stops being a second step.`)
          + (m.all ? " It stops signing you in too." : " It still signs you in without the password."),
        m.all ? "Remove" : "Stop using as a second step",
        async (p) => { await pk.remove(m.removeStep.step!.id, p); if (m.all) await pk.signinRemove(m.removeStep.signin!.id); done(); }, true)}
    </Acc>
  );
}

/** Taking a passkey's sign-in use away: no proof needed (it only takes access away); the sessions it started end. */
function RemoveSignin(p: { k: pk.AccountPasskey; busy: boolean; error: string; run: (f: () => Promise<void>) => void; onDone: () => void; onCancel: () => void }) {
  return (
    <>
      <p>{p.k.step ? `Stop signing in with "${p.k.name}"? It stays a second step.` : `Remove "${p.k.name}"? It can't sign you in any more.`} Devices it signed in are signed out. Your password manager may keep the passkey itself: you can delete it there{p.k.step ? " once it isn't a second step either" : ""}.</p>
      <ErrorLine text={p.error} />
      <div class="row">
        <button class="btn danger" disabled={p.busy} onClick={() => p.run(async () => { await pk.signinRemove(p.k.signin!.id); p.onDone(); })}>{p.busy ? <><Loader />Removing…</> : p.k.step ? "Stop signing in with it" : "Remove"}</button>
        <button class="btn secondary" onClick={p.onCancel}>Cancel</button>
      </div>
    </>
  );
}

/** What a new passkey is for: asked first, then the steps of that kind (both: one passkey, made for signing in, stored as
 *  a second step too). */
type PasskeyFor = "step" | "signin" | "both";

function AddAccountPasskey(p: { on: boolean; hereSteps: boolean; onDone: (codes: string[] | null, note?: string) => void; onCancel: () => void }) {
  const [what, setWhat] = useState<PasskeyFor>("step");
  const [chosen, setChosen] = useState(false);
  if (chosen && what === "step") return <AddPasskey second={p.on} passkey={p.hereSteps} onDone={(c) => p.onDone(c)} onCancel={p.onCancel} />;
  if (chosen) return <AddSigninPasskey both={what === "both"} onDone={p.onDone} onCancel={p.onCancel} />;
  const opt = (v: PasskeyFor, title: string, text: string) => (
    <label class="check"><input type="radio" name="pk-for" checked={what === v} onChange={() => setWhat(v)} /><span><strong>{title}</strong><span class="small"> {text}</span></span></label>
  );
  return (
    <form onSubmit={(e) => { e.preventDefault(); setChosen(true); }}>
      <fieldset class="choice">
        <legend>What is the passkey for?</legend>
        {opt("step", "Second step", "After your password, instead of a code from an app.")}
        {opt("signin", "Signing in", "Signs you in and unlocks your photos alone: no password, no code.")}
        {opt("both", "Both", "Signs you in alone, and is the second step after your password.")}
      </fieldset>
      <div class="row">
        <button type="submit" class="btn">Continue</button>
        <button type="button" class="btn secondary" onClick={p.onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Adding a sign-in passkey: what it means, a name, the password (and the second step while two-step sign-in is on: such
 *  a passkey skips it), then the passkey is made and, on a second tap, confirmed with the secret that unlocks. both: it
 *  is stored as a second step too (the recovery codes come back when that turns two-step sign-in on). */
function AddSigninPasskey(p: { both?: boolean; onDone: (codes: string[] | null, note?: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(pk.suggestName(navigator.userAgent));
  const [options, setOptions] = useState<Record<string, unknown> | null>(null);
  const [made, setMade] = useState<{ options: Record<string, unknown>; credId: string } | null>(null);
  const [first, setFirst] = useState("");
  const { busy, error, run } = useAction();
  const on = !!mem.me?.two_factor;
  const [twoStepKeys, setTwoStepKeys] = useState(false);
  useEffect(() => { if (on && pk.passkeysSupported()) pk.list().then((l) => setTwoStepKeys(l.passkeys.some((k) => k.here)), () => {}); }, []);
  const make = async (o: Record<string, unknown>) => {
    try {
      setMade(await auth.makeSigninPasskey(o, name));
      setFirst("");
    } catch (e) {
      setFirst(e instanceof Error ? e.message : String(e));
      setOptions(o);
    }
  };
  if (made) {
    return (
      <>
        <p>One more step: confirm with the new passkey, so it can unlock your photos.</p>
        <ErrorLine text={error} />
        <div class="row">
          <button class="btn" disabled={busy} onClick={() => run(async () => {
            // a challenge is answered once: a failed try starts again from the password
            let r: Awaited<ReturnType<typeof auth.finishSigninPasskey>>;
            try { r = await auth.finishSigninPasskey(made, !!p.both); } catch (e) { setMade(null); setOptions(null); throw e; }
            p.onDone(r.codes, p.both && !r.secondStep ? "The passkey signs you in. This server can't make it a second step too yet: add one for that after the server is updated." : "");
          })}>{busy ? <><Loader />Waiting…</> : <><Icon name="fingerprint" />Confirm with the passkey</>}</button>
          <button type="button" class="btn secondary" onClick={p.onCancel}>Cancel</button>
        </div>
      </>
    );
  }
  if (options) {
    // the browser's dialog right on this tap: some browsers allow it only then
    return (
      <>
        <p>The passkey wasn't created yet. Try again: your browser or password manager creates it.</p>
        <ErrorLine text={error || first} />
        <div class="row">
          <button class="btn" disabled={busy} onClick={() => run(async () => { await make(options); })}>{busy ? "Waiting…" : "Create the passkey"}</button>
          <button class="btn secondary" onClick={p.onCancel}>Cancel</button>
        </div>
      </>
    );
  }
  return (
    <>
      <p class="warning small">Anyone who can use this passkey can open your photos, without your password. If it syncs (in a password manager, or your phone's or computer's account), that includes every device of that account.</p>
      <Field label="Name" id="sp-name" value={name} onInput={setName} hint="To tell your passkeys apart, like the password manager or key it's in." />
      <ProofForm intro="" submit="Continue" second={on} passkey={on && twoStepKeys} onSubmit={async (pr) => make(await pk.signinBegin(pr))} onCancel={p.onCancel} />
    </>
  );
}

function RenamePasskey(p: { k: { id: string; name: string }; onDone: () => void; onCancel: () => void; save?: (id: string, name: string) => Promise<unknown> }) {
  const [name, setName] = useState(p.k.name);
  const { busy, error, run } = useAction();
  return (
    <form onSubmit={(e) => { e.preventDefault(); run(async () => { await (p.save ?? pk.rename)(p.k.id, name); p.onDone(); }); }}>
      <Field label="Name" id="pk-rename" value={name} onInput={setName} autofocus />
      <ErrorLine text={error} />
      <div class="row">
        <Submit busy={busy} label="Save" busyLabel="Saving…" />
        <button type="button" class="btn secondary" onClick={p.onCancel}>Cancel</button>
      </div>
    </form>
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
const ContactVerify = lazy(() => import("./share/verifydlg").then((m) => m.ContactVerify), () => null);
const PartnerPanel = lazy(() => import("./share/partnerui").then((m) => m.PartnerPanel), () => null);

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

interface AdminUser { id: string; email: string; role: string; status: string; created_at: number; last_login_at: number; quota_bytes: number; used_bytes: number; item_count: number; nsfw: boolean; two_factor?: boolean; passkey_unlock?: number; sso?: boolean }


function Storage({ u, onSaved }: { u: AdminUser; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [gb, setGb] = useState(gbText(u.quota_bytes));
  const { busy, error, run } = useAction();
  const limit = u.quota_bytes === 0 ? "no limit" : fmtGB(u.quota_bytes);
  if (!editing) return <span>{fmtGB(u.used_bytes)}{u.quota_bytes === 0 ? " used, no limit" : ` of ${limit}`} · {u.item_count} {u.item_count === 1 ? "item" : "items"} <button class="link small" onClick={() => { setGb(gbText(u.quota_bytes)); setEditing(true); }} aria-label={`Change storage limit for ${u.email}`}>Change</button></span>;
  return (
    <form class="inline quota" onSubmit={(e) => { e.preventDefault(); run(async () => {
      const bytes = gbBytes(gb, u.quota_bytes);
      if (bytes === null) throw new Error("Enter a number of GB (0 means no limit).");
      await api("PATCH", `/api/admin/users/${u.id}`, { quota_bytes: bytes }); setEditing(false); onSaved();
    }); }}>
      <label for={`q-${u.id}`}>Limit in GB (0 = no limit)</label>
      <input id={`q-${u.id}`} type="text" inputMode="decimal" autocomplete="off" value={gb} onInput={(e) => setGb((e.target as HTMLInputElement).value)} />
      {error && <p class="error" role="alert">{error}</p>}
      <div class="row"><button class="btn small" type="submit" disabled={busy}>Save</button><button class="btn secondary small" type="button" onClick={() => setEditing(false)}>Cancel</button></div>
    </form>
  );
}
interface AdminInvite { id: string; email: string; expires_at: number; quota_bytes: number }
interface AuditEntry { at: number; actor: string; action: string; target: string; detail: string }
interface ServerStatus extends BackupReport { data_bytes: number; active_sessions: number; last_backup_at: number; uptime_seconds: number; version?: string }


// ---- Activity: the audit log as sentences, grouped by day ----

const dayLabel = (sec: number) => {
  const d = new Date(sec * 1000), today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(today) - start(d)) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
};

function byDay(list: AuditEntry[]): [string, AuditEntry[]][] {
  const out: [string, AuditEntry[]][] = [];
  for (const a of list) {
    const day = dayLabel(a.at);
    if (out.length && out[out.length - 1][0] === day) out[out.length - 1][1].push(a);
    else out.push([day, [a]]);
  }
  return out;
}

/** One audit entry as a sentence: "You made anna@… an administrator", "Server console signed out every device of …". */
function describe(a: AuditEntry, myEmail: string): { icon: IconName; text: any; warn?: boolean } {
  const person = (e: string, start = false) => (e === myEmail ? (start ? "You" : "you") : e === "server console" ? (start ? "The server console" : "the server console")
    : e === "single sign-on" ? (start ? "Single sign-on" : "single sign-on") : <strong class="email">{e}</strong>);
  const who = person(a.actor, true), t = person(a.target);
  const size = (v: string) => (v === "0" ? "no limit" : fmtGB(Number(v)));
  switch (a.action) {
    case "invited": return { icon: "plus", text: <>{who} invited {t}</> };
    case "joined": return { icon: "user", text: <>{person(a.target, true)} joined</> };
    case "invite revoked": return { icon: "x", text: <>{who} withdrew the invite for {t}</> };
    case "role changed": return { icon: "shield", text: <>{who} made {t} {a.detail === "admin" ? "an administrator" : "a regular user"}</> };
    case "explicit search allowed": return { icon: "search", text: <>{who} allowed explicit search for {t}</> };
    case "explicit search turned off": return { icon: "search", text: <>{who} turned off explicit search for {t}</> };
    case "enabled": return { icon: "check", text: <>{who} enabled {t}</> };
    case "disabled": return { icon: "slash", text: <>{who} disabled {t}</>, warn: true };
    case "deleted": return { icon: "trash", text: <>{who} deleted {t} and everything they stored</>, warn: true };
    case "storage limit changed": return { icon: "cloud", text: <>{who} set the storage limit of {t} to {size(a.detail)}</> };
    case "default limit changed": return { icon: "cloud", text: <>{who} set the default storage limit to {size(a.detail)}</> };
    case "signed out a device": return { icon: "logout", text: <>{who} signed out {a.detail ? <strong>{a.detail}</strong> : "a device"}</> };
    case "signed out other devices": return { icon: "logout", text: <>{who} signed out all other devices</> };
    case "signed out unused devices": return { icon: "logout", text: <>{who} signed out unused devices</> };
    case "two-step sign-in turned off": return { icon: "key", text: <>{who} turned off two-step sign-in for {t}</>, warn: true };
    case "turned on two-step sign-in": return { icon: "key", text: <>{who} turned on two-step sign-in</> };
    case "turned off two-step sign-in": return { icon: "key", text: <>{who} turned off two-step sign-in</> };
    case "made new recovery codes": return { icon: "key", text: <>{who} made new recovery codes for two-step sign-in</> };
    case "made a new recovery key": return { icon: "key", text: <>{who} made a new recovery key</> };
    case "strengthened the password hash": return { icon: "key", text: <>{who}'s password is now stored more strongly</> };
    case "connected a phone": return { icon: "phone", text: <>{who} connected {a.detail ? <strong>{a.detail}</strong> : "a phone"} with a code</> };
    case "reported someone": return { icon: "flag", text: <>{who} reported {t}{a.detail ? <span class="small"> ({reasonLabel(a.detail)})</span> : null}</>, warn: true };
    case "dismissed a report about": return { icon: "check", text: <>{who} dismissed a report about {t}</> };
    case "turned sharing off": return { icon: "users", text: <>{who} turned off sharing {a.target ? <>for {t}</> : "on this server"}{a.detail === "report" ? " after a report" : ""}</>, warn: true };
    case "turned sharing on": return { icon: "users", text: <>{who} turned on sharing {a.target ? <>for {t}</> : "on this server"}</> };
    case "signed in with single sign-on": return { icon: "key", text: <>{who} signed in with single sign-on</> };
    case "linked single sign-on": return { icon: "key", text: <>{who} linked {a.actor === a.target || !a.target ? (a.actor === myEmail ? "your" : "their") : <>{t}'s</>} account with single sign-on</> };
    case "unlinked single sign-on": return { icon: "key", text: <>{who} removed {a.actor === myEmail ? "your" : "their"} single sign-on link</> };
    case "single sign-on refused (groups)": return { icon: "slash", text: <>Single sign-on turned away {person(a.actor)}: not in the allowed groups</>, warn: true };
    case "joined with single sign-on": return { icon: "user", text: <>{person(a.target || a.actor, true)} joined with single sign-on{a.detail === "admin" ? " as an administrator" : ""}</> };
    case "single sign-on settings changed": return { icon: "settings", text: <>{who} changed the single sign-on settings{a.detail ? <span class="small"> ({a.detail})</span> : null}</> };
    case "single sign-on link removed": return { icon: "key", text: <>{who} removed the single sign-on link of {t}</>, warn: true };
    case "signed out every device": return { icon: "logout", text: <>{who} signed out every device of {t}{a.detail ? ", and they delete what they keep" : ""}</>, warn: !!a.detail };
  }
  return { icon: "info", text: <>{who} {a.action}{a.target ? <> · {t}</> : null}{a.detail ? <span class="small"> ({a.detail})</span> : null}</> };
}

const ago = (ts: number): string => {
  if (!ts) return "never signed in";
  const d = Math.floor((Date.now() / 1000 - ts) / 86400);
  return d <= 0 ? "active today" : d === 1 ? "active yesterday" : `active ${d} days ago`;
};

export function Admin({ section }: { section: "users" | "reports" | "storage" | "defaults" | "server" | "activity" | "sso" }) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [invites, setInvites] = useState<AdminInvite[]>([]);
  const [email, setEmail] = useState("");
  const [link, setLink] = useState<{ url: string; email: string; exp: number } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [confirm2fa, setConfirm2fa] = useState<string | null>(null);
  const [confirmSso, setConfirmSso] = useState<string | null>(null);
  const [inviteGb, setInviteGb] = useState("");
  const [defaultQuota, setDefaultQuota] = useState(0);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const { busy, error, run } = useAction();
  const load = () => api<{ users: AdminUser[]; invites: AdminInvite[]; default_quota_bytes: number }>("GET", "/api/admin/users").then((r) => { setUsers(r.users); setInvites(r.invites); setDefaultQuota(r.default_quota_bytes); setLoaded(true); });
  const loadMore = () => {
    api<{ entries: AuditEntry[] }>("GET", "/api/admin/audit").then((r) => setAudit(r.entries), () => {});
    api<ServerStatus>("GET", "/api/admin/status").then(setStatus, () => {});
  };
  useEffect(() => { load().catch(() => setLoaded(true)); loadMore(); }, []);
  const changed = () => { load(); loadMore(); };
  // a row action (delete, disable, role, revoke) that fails says so instead of doing nothing
  const [actError, setActError] = useState("");
  const [copied, setCopied] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setActError("");
    try { await fn(); } catch (e) { setActError(e instanceof Error ? e.message : "That didn't work."); }
    changed();
  };
  const me = mem.me!.user.id;
  // sharing (docs/SHARING.md §16): on or off for the server, and per account; an older server has neither
  const [sharing, setSharing] = useState<{ enabled: boolean; off: Set<string> } | null>(null);
  const loadSharing = () => api<{ enabled: boolean; users_off?: { id: string }[] }>("GET", "/api/admin/sharing").then((r) => setSharing({ enabled: r.enabled, off: new Set((r.users_off ?? []).map((u) => u.id)) }), () => setSharing(null));
  useEffect(() => { void loadSharing(); }, []);
  const stored = users.reduce((n, u) => n + u.used_bytes, 0);
  const items = users.reduce((n, u) => n + u.item_count, 0);
  return (
    <div class="settings admin">
      {status && backupState(status).problem && section !== "server" && <p class="warning small" role="alert">{backupState(status).problem} Details under Server.</p>}
      {section === "users" && (<>
      {!loaded ? <Loading inline label="Loading accounts…" /> : <p class="lead privacy">{users.length} {users.length === 1 ? "person" : "people"} · {fmtGB(stored)} stored · {items} {items === 1 ? "item" : "items"}. Administrators can't see anyone's photos, album names or file names.</p>}
      <section class="panel" aria-labelledby="inv-h">
        <h2 id="inv-h"><Icon name="plus" />Invite someone</h2>
        <p>Cipherfilm doesn't send e-mail. Send the link yourself. It works once and expires after 7 days.</p>
        <form onSubmit={(e) => { e.preventDefault(); run(async () => {
          const quota = inviteGb.trim() === "" ? undefined : gbBytes(inviteGb);
          if (quota === null) throw new Error("Enter the storage limit as a number of GB, or leave it empty.");
          const r = await api<{ token: string; email: string; expires_at: number }>("POST", "/api/admin/invites", { email, ...(quota === undefined ? {} : { quota_bytes: quota }) });
          setLink({ url: `${location.origin}/invite/${r.token}`, email: r.email, exp: r.expires_at });
          setEmail(""); setInviteGb(""); changed();
        }); }}>
          <Field label="Their e-mail" id="invite-email" type="email" value={email} onInput={setEmail} autocomplete="off" />
          <Field label="Storage limit in GB (optional)" id="invite-quota" value={inviteGb} onInput={setInviteGb} autocomplete="off" required={false} inputmode="decimal"
            hint={`Leave empty for the default (${defaultQuota ? fmtGB(defaultQuota) : "no limit"}). 0 means no limit.`} />
          <ErrorLine text={error} />
          <Submit busy={busy} label="Create invite link" busyLabel="Creating…" />
        </form>
        {link && (
          <div class="linkbox sealed" role="status">
            <p>Invite link for <strong class="email">{link.email}</strong>, valid until {new Date(link.exp * 1000).toLocaleDateString()}. It's shown only once.</p>
            <input readOnly value={link.url} aria-label="Invite link" onFocus={(e) => (e.target as HTMLInputElement).select()} />
            <button class="btn secondary" onClick={() => copySecret(link.url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => {})}><Icon name={copied ? "check" : "copy"} size={18} />{copied ? "Copied" : "Copy link"}</button>
          </div>
        )}
      </section>
      {invites.length > 0 && (
        <section class="panel" aria-labelledby="open-h">
          <h2 id="open-h"><Icon name="key" />Open invites</h2>
          <ul class="people">
            {invites.map((i) => (
              <li key={i.id} class="person">
                <span class="avatar" aria-hidden="true">{i.email.slice(0, 1).toUpperCase()}</span>
                <div class="pmain"><strong class="email">{i.email}</strong><span class="small">Waiting, link valid until {new Date(i.expires_at * 1000).toLocaleDateString()}. Limit: {i.quota_bytes ? fmtGB(i.quota_bytes) : "none"}.</span></div>
                <div class="pactions"><button class="btn secondary small" onClick={() => act(() => api("DELETE", `/api/admin/invites/${i.id}`))}><Icon name="x" size={18} />Revoke<span class="sr"> invite for {i.email}</span></button></div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section class="panel" aria-labelledby="usr-h">
        <h2 id="usr-h"><Icon name="users" />Users</h2>
        <p class="hint">Explicit search is off for everyone: search leaves out explicit photos. Allow it for someone, and they can turn that filter off for themselves.</p>
        {actError && <p class="error" role="alert">{actError}</p>}
        <ul class="people">
          {users.map((u) => (
            <li key={u.id} class="person" aria-label={u.email}>
              <span class="avatar" aria-hidden="true">{u.email.slice(0, 1).toUpperCase()}</span>
              <div class="pmain">
                <strong class="email">{u.email}</strong>
                <span class="pmeta"><span class={"pill " + u.role}>{u.role}</span>{sharing?.off.has(u.id) && <span class="pill disabled">sharing off</span>}<span class={"pill " + u.status}>{u.status}</span>{u.nsfw && <span class="pill">explicit search</span>}{u.two_factor && <span class="pill">two-step sign-in</span>}{!!u.passkey_unlock && <span class="pill">sign-in passkey</span>}{u.sso && <span class="pill" title="Linked with single sign-on">SSO</span>}<span class="small">{ago(u.last_login_at)}</span></span>
                <Storage u={u} onSaved={changed} />
              </div>
              <div class="pactions">
                {sharing && confirm !== u.id && (
                  <button class="btn secondary small" aria-pressed={!sharing.off.has(u.id)} title="Whether this account can share albums and be invited. Albums shared before stay readable."
                    onClick={() => act(async () => { await api("PATCH", `/api/admin/users/${u.id}/sharing`, { enabled: sharing.off.has(u.id) }); await loadSharing(); })}>
                    <Icon name="users" size={18} />{sharing.off.has(u.id) ? "Allow sharing" : "Turn off sharing"}<span class="sr"> for {u.email}</span>
                  </button>
                )}
                {/* off for everyone by default; the person still turns it on in their app. Admins may allow it for themselves. */}
                {confirm !== u.id && (
                  <button class="btn secondary small" aria-pressed={u.nsfw} title="Lets the person turn off the filter that leaves explicit photos out of search (not in the Android app from the app store). Off for everyone by default."
                    onClick={() => act(() => api("PATCH", `/api/admin/users/${u.id}`, { nsfw: !u.nsfw }))}>
                    <Icon name="search" size={18} />{u.nsfw ? "Turn off explicit search" : "Allow explicit search"}<span class="sr"> for {u.email}</span>
                  </button>
                )}
                {/* for someone who lost their phone and their recovery codes; they're told on their devices */}
                {u.id !== me && u.two_factor && confirm !== u.id && (confirm2fa === u.id ? (
                  <>
                    <span class="small">Turn off two-step sign-in for {u.email}? Their password alone signs in until they turn it on again. Do this only when you're sure it's them asking.</span>
                    <button class="btn danger small" onClick={() => act(async () => { await api("DELETE", `/api/admin/users/${u.id}/2fa`); setConfirm2fa(null); })}>Turn off</button>
                    <KeepButton label="Cancel" onClick={() => setConfirm2fa(null)} />
                  </>
                ) : (
                  <button class="btn secondary small" onClick={() => { setConfirm(null); setConfirm2fa(u.id); }}><Icon name="key" size={18} />Turn off two-step sign-in…<span class="sr"> for {u.email}</span></button>
                ))}
                {/* the link to the identity provider: removed so the password alone signs in again (required mode), or to link anew */}
                {u.sso && confirm !== u.id && (confirmSso === u.id ? (
                  <>
                    <span class="small">Remove the single sign-on link of {u.email}? {u.id === me ? "You" : "They"} can link again under Account.</span>
                    <button class="btn danger small" onClick={() => act(async () => { await ssoUnlinkUser(u.id); setConfirmSso(null); })}>Remove link</button>
                    <KeepButton label="Cancel" onClick={() => setConfirmSso(null)} />
                  </>
                ) : (
                  <button class="btn secondary small" onClick={() => { setConfirm(null); setConfirm2fa(null); setConfirmSso(u.id); }}><Icon name="key" size={18} />Remove single sign-on link…<span class="sr"> for {u.email}</span></button>
                ))}
                {u.id !== me && (confirm === u.id ? (
                    <>
                      <span class="small">Delete {u.email} and everything they stored?</span>
                      <button class="btn danger small" onClick={() => act(async () => { await api("DELETE", `/api/admin/users/${u.id}`); setConfirm(null); })}>Delete</button>
                      <KeepButton label="Cancel" onClick={() => setConfirm(null)} />
                    </>
                  ) : (
                    <>
                      <button class="btn secondary small" onClick={() => act(() => api("PATCH", `/api/admin/users/${u.id}`, { status: u.status === "active" ? "disabled" : "active" }))}><Icon name={u.status === "active" ? "slash" : "check"} size={18} />{u.status === "active" ? "Disable" : "Enable"}</button>
                      <button class="btn secondary small" onClick={() => act(() => api("PATCH", `/api/admin/users/${u.id}`, { role: u.role === "admin" ? "user" : "admin" }))}><Icon name="shield" size={18} />{u.role === "admin" ? "Make regular user" : "Make admin"}</button>
                      <button class="btn secondary small warn" onClick={() => { setConfirm2fa(null); setConfirm(u.id); }}><Icon name="trash" size={18} />Delete…</button>
                    </>
                  ))}
              </div>
            </li>
          ))}
        </ul>
      </section>
      </>)}
      {section === "reports" && <AdminReports />}
      {section === "storage" && <AdminStorage />}
      {section === "defaults" && <DefaultLimit current={defaultQuota} onSaved={changed} />}
      {section === "sso" && <AdminSso />}
      {section === "server" && (
      <section class="panel" aria-labelledby="srv-h">
        <h2 id="srv-h" class="sr"><Icon name="cloud" />Server</h2>
        {status ? (
          <>
            <dl class="facts">
              <dt>Cipherfilm data</dt><dd>{fmtGB(status.data_bytes)}</dd>
              <dt>Signed-in devices</dt><dd>{status.active_sessions}</dd>
              <dt>Version</dt><dd>{status.version ?? "unknown"}</dd>
              <dt>Running for</dt><dd>{uptimeText(status.uptime_seconds)}</dd>
              <dt>Off-site backup</dt><dd class={backupState(status).problem ? "bad" : undefined}>{backupState(status).text}</dd>
              <dt>Database snapshot</dt><dd>{status.last_backup_at ? new Date(status.last_backup_at * 1000).toLocaleString() : "None yet. Written by scripts/backup.sh or the nightly backup."}</dd>
            </dl>
          </>
        ) : <Loading inline label="Checking…" />}
        {sharing && (
          <div class="switchrow">
            <h3>Sharing</h3>
            {actError && <p class="error" role="alert">{actError}</p>}
            <p class="small">{sharing.enabled ? "People can share albums with others on this server." : "Off: nothing new can be shared. Albums shared before stay readable, but can't grow."} Administrators can't see what is shared.</p>
            <button class="btn secondary small" aria-pressed={sharing.enabled} onClick={() => act(async () => { await api("PATCH", "/api/admin/sharing", { enabled: !sharing.enabled }); await loadSharing(); })}>
              <Icon name="users" size={18} />{sharing.enabled ? "Turn off sharing" : "Turn on sharing"}
            </button>
          </div>
        )}
      </section>)}
      {section === "activity" && (
      <section class="panel" aria-labelledby="act-h">
        <h2 id="act-h" class="sr"><Icon name="restore" />Activity</h2>
        {audit.length === 0 ? <p class="small">Nothing yet. Invites, role and limit changes, and removals show up here.</p> : (
          <div class="activity">
            {byDay(audit).map(([day, list]) => (
              <section key={day} aria-label={day}>
                <h3>{day}</h3>
                <ul>
                  {list.map((a, i) => {
                    const d = describe(a, mem.me!.user.email);
                    return (
                      <li key={i}>
                        <time dateTime={new Date(a.at * 1000).toISOString()} title={new Date(a.at * 1000).toLocaleString()}>{new Date(a.at * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</time>
                        <span class={"acticon" + (d.warn ? " warn" : "")} aria-hidden="true"><Icon name={d.icon} size={16} /></span>
                        <span class="acttext">{d.text}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </section>)}
    </div>
  );
}

function DefaultLimit({ current, onSaved }: { current: number; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [gb, setGb] = useState("");
  const { busy, error, run } = useAction();
  return (
    <section class="panel" aria-labelledby="def-h">
      <h2 id="def-h"><Icon name="cloud" />Default storage limit</h2>
      <p>New people get {current ? fmtGB(current) : "no limit"} unless the invite says otherwise. People who already joined keep their limit.</p>
      {!editing ? (
        <button class="btn secondary" onClick={() => { setGb(gbText(current)); setEditing(true); }}>Change default…</button>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => {
          const bytes = gbBytes(gb, current);
          if (bytes === null) throw new Error("Enter a number of GB (0 means no limit).");
          await api("PATCH", "/api/admin/settings", { default_quota_bytes: bytes });
          setEditing(false); onSaved();
        }); }}>
          <Field label="Default limit in GB (0 = no limit)" id="default-quota" value={gb} onInput={setGb} autocomplete="off" inputmode="decimal" />
          <ErrorLine text={error} />
          <div class="row"><Submit busy={busy} label="Save default" busyLabel="Saving…" /><button type="button" class="btn secondary" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}

/** /passkey: the Android app's passkey step. An Android app can't use passkeys of a server that isn't reachable from
 *  the internet (one only on a private network), so the app opens this page on the server's own address; the browser asks for the
 *  passkey here and the answer goes back to the waiting app at its fixed address (docs/THREAT_MODEL.md, "Passkeys"). */
export function PasskeyHandoff() {
  const [h] = useState(() => { const x = pk.readHandoff(location.hash); history.replaceState(null, "", "/passkey"); return x; });
  const [ret, setRet] = useState("");
  const { busy, error, run } = useAction();
  const rp = h ? (h.op === "get" ? h.options.rpId : h.options.rp?.id) : "";
  if (!h || (rp && rp !== location.hostname) || !pk.handoffFits(h.app, navigator.userAgent)) {
    return <Card title="Passkey"><p>{L.nothing}</p></Card>;
  }
  // the jump to the app can be blocked after the passkey prompt (Chrome on Android): a link to tap always works
  const back = (answer: Record<string, any> | null, why = "") => { const url = pk.handoffReturn(answer, why, h.app, h.state); setRet(url); location.href = url; };
  if (ret) {
    return (
      <Card title={L.backTitle} sealed>
        <p class="lead">{ret.includes("error=" + pk.UPDATE_APP) ? L.update : /[#&]error=/.test(ret) ? L.cancelled : L.done} {L.goBack(L.onPhone)}</p>
        <div class="row"><a class="btn" href={ret}>{L.backTitle}</a></div>
      </Card>
    );
  }
  // an app of 2.15.0 or older (an X25519 key only): no passkey is asked for, the app is told to update
  if (h.tooOld) {
    return (
      <Card title={L.updateTitle} sealed>
        <p class="lead">{L.update}</p>
        <div class="row"><button class="btn" onClick={() => back(null, pk.UPDATE_APP)}>{L.backTitle}</button></div>
      </Card>
    );
  }
  const warn = pk.handoffWarning(h);
  return (
    <Card title={h.op === "get" ? L.confirmTitle : L.createTitle} sealed>
      <p class="lead">{L.asked(L.onPhone)}</p>
      {warn && <p class="warning small">{L[warn]}</p>}
      <p class="small">{location.host}</p>
      <ErrorLine text={error} />
      <div class="row">
        <button class="btn" disabled={busy} onClick={() => run(async () => back(pk.unlocks(h) ? await unlockAnswer(h.options, h) : h.op === "get" ? await pk.getPasskey(h.options) : await pk.createPasskey(h.options)))}>
          {busy ? L.waiting : h.op === "get" ? L.use : L.create}
        </button>
        <button class="btn secondary" onClick={() => back(null, "cancelled")}>{L.cancel}</button>
      </div>
    </Card>
  );
}

/** An unlock for an app (passkey unlock): the passkey's answer, and its secret for the PRF salt sealed to the app's
 *  one-time X-Wing key (crypto/handoff.ts), so it never travels in the clear in the address back to the app. The
 *  answer itself carries no extension results (credentialJSON); the app takes "sealed_prf3" off before it goes to the
 *  server. */
async function unlockAnswer(options: Record<string, unknown>, h: pk.Handoff): Promise<Record<string, unknown>> {
  const { getSodium, unb64 } = await import("./crypto/sodium");
  const { prfSalt } = await import("./crypto/account");
  const { handoffSeal } = await import("./crypto/handoff");
  const s = await getSodium();
  const keys = h.xpk ? { xpk: unb64(s, h.xpk) } : {};
  const { answer, secret } = await pk.getPasskeyWithSecret(options, prfSalt(s));
  if (!secret) throw new Error(pk.NO_SECRET);
  try {
    const sealed = handoffSeal(s, secret, keys);
    return { ...answer, ...Object.fromEntries(Object.entries(sealed).map(([k, v]) => [k, pk.toB64u(v)])) };
  } finally {
    s.memzero(secret);
  }
}

/** The /passkey page's words: German for a German browser (the apps that open it speak German then), else English. */
const PASSKEY_PAGE = {
  en: {
    nothing: "The Cipherfilm app on your phone opens this page when it needs a passkey. There's nothing to do here.",
    onPhone: "on your phone", backTitle: "Back to the app", cancelled: "Cancelled.", done: "Done.",
    goBack: (w: string) => `Go back to the Cipherfilm app ${w} to continue.`, confirmTitle: "Confirm your sign-in", createTitle: "Create a passkey",
    asked: (w: string) => `The Cipherfilm app ${w} asked for this. Continue only if you just started it there.`,
    waiting: "Waiting…", use: "Use your passkey", create: "Create the passkey", cancel: "Cancel",
    unlocks: "This signs the app in and unlocks your photos there, without your password. If you didn't just tap \"Use a passkey\" or turn on unlocking in the Cipherfilm app, cancel.",
    signsIn: "This can sign the app in to your account. If you didn't just sign in or confirm a change in the Cipherfilm app, cancel.",
    creates: "This saves a new passkey for this server, which can take the place of one you saved for it before. If you didn't just add a passkey in the Cipherfilm app, cancel.",
    updateTitle: "Update the app",
    update: "The Cipherfilm app on your phone is too old for passkeys through the browser. Update it, then try again. Until then, sign in with your password.",
  },
  de: {
    nothing: "Die Cipherfilm-App auf Ihrem Handy öffnet diese Seite, wenn sie einen Passkey braucht. Hier gibt es nichts zu tun.",
    onPhone: "auf Ihrem Handy", backTitle: "Zurück zur App", cancelled: "Abgebrochen.", done: "Fertig.",
    goBack: (w: string) => `Gehen Sie zurück zur Cipherfilm-App ${w}, um weiterzumachen.`, confirmTitle: "Anmeldung bestätigen", createTitle: "Passkey erstellen",
    asked: (w: string) => `Die Cipherfilm-App ${w} hat das angefordert. Fahren Sie nur fort, wenn Sie es dort gerade gestartet haben.`,
    waiting: "Warten …", use: "Passkey verwenden", create: "Passkey erstellen", cancel: "Abbrechen",
    unlocks: "Damit wird die App angemeldet und Ihre Fotos dort entsperrt, ohne Ihr Passwort. Wenn Sie nicht gerade in der Cipherfilm-App «Passkey verwenden» gewählt oder das Entsperren eingeschaltet haben, brechen Sie ab.",
    signsIn: "Damit kann die App bei Ihrem Konto angemeldet werden. Wenn Sie sich nicht gerade in der Cipherfilm-App angemeldet oder dort eine Änderung bestätigt haben, brechen Sie ab.",
    creates: "Damit wird ein neuer Passkey für diesen Server gespeichert, der einen früher dafür gespeicherten ersetzen kann. Wenn Sie nicht gerade in der Cipherfilm-App einen Passkey hinzugefügt haben, brechen Sie ab.",
    updateTitle: "App aktualisieren",
    update: "Die Cipherfilm-App auf Ihrem Handy ist zu alt für Passkeys über den Browser. Aktualisieren Sie sie und versuchen Sie es dann noch einmal. Bis dahin melden Sie sich mit Ihrem Passwort an.",
  },
};
const L = (typeof navigator !== "undefined" && /^de\b/i.test(navigator.language ?? "")) ? PASSKEY_PAGE.de : PASSKEY_PAGE.en;
