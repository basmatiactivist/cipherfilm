// The screens before the library: first setup, an invitation, the recovery key to save, and recovering an account.
import { useEffect, useState } from "preact/hooks";
import { copySecret } from "../clipboard";
import * as auth from "../auth";
import { Loader, Loading } from "../loader";
import * as pk from "../passkeys";
import { Card, ErrorLine, Field, NewPasswordFields, Submit, passwordProblem, useAction } from "../components";
import { useSecondStep } from "./security";

type Nav = (to: string) => void;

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
