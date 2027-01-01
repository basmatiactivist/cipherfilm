// Account › Security: two-step sign-in, the second step asked before a change (ProofForm), and passkeys.
import { Icon } from "../icons";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { copySecret } from "../clipboard";
import * as auth from "../auth";
import { mem } from "../state";
import { Loader } from "../loader";
import * as tf from "../twofactor";
import * as pk from "../passkeys";
import { ErrorLine, Field, Submit, useAction } from "../components";
import { Acc, RecoveryCodes, type TfMode } from "./account";

export function TwoFactorPanel({ open }: { open?: boolean }) {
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
export function useSecondStep(o: { on?: boolean; passkey?: boolean; eager?: boolean; id?: string; challenge?: () => Promise<Record<string, any>> } = {}) {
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

export function PasskeysPanel({ open }: { open?: boolean }) {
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
