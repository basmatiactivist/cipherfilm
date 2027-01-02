import { useEffect, useRef, useState } from "preact/hooks";
import * as auth from "./auth";
import * as sso from "./sso";
import { Card, ErrorLine, Field, NewPasswordFields, Submit, passwordProblem, useAction } from "./components";
import { CodeForm } from "./signin";
import { Loading } from "./loader";

type Nav = (to: string) => void;

/** Where a single sign-on round trip ends (/sso#done, #linked, #error=…; the address was cleared already). */
export function SsoReturn({ ret, nav, onKeys, onDone }: { ret: sso.SsoReturn; nav: Nav; onKeys: (k: auth.PendingKey) => void; onDone: () => void }) {
  if (ret.t === "app") return <SsoToApp ret={ret} />;
  if (ret.t === "error") return <SsoError code={ret.code} nav={nav} />;
  if (ret.t === "linked") return <SsoLinked nav={nav} onDone={onDone} />;
  return <SsoDone nav={nav} onKeys={onKeys} onDone={onDone} />;
}

/** The Android app's round trip. A result goes to the app's address only after the person confirms it here: that
 *  address can reach any app that registered the scheme, and anyone can start a round trip, so a sign-in the person
 *  didn't just start in the app is cancelled (and dropped on the server). Never forwarded without a tap. An error
 *  carries nothing to take: it is shown, with a button back to the app. */
function SsoToApp({ ret }: { ret: { to: string; code?: string; error?: string } }) {
  const [who, setWho] = useState<{ email: string; name: string; signup: boolean } | null>(null);
  const [ended, setEnded] = useState("");
  const [state, setState] = useState<"ask" | "gone" | "cancelled">("ask");
  const code = ret.code;
  useEffect(() => {
    if (!code) return;
    sso.appCheck(code).then(
      (r) => setWho({ email: r.email, name: sso.nameOf(r.display_name), signup: r.kind === "signup" }),
      (e) => setEnded(e instanceof Error ? e.message : sso.GENERIC_ERROR),
    );
  }, [code]);
  if (!code) {
    return (
      <Card title="Single sign-on didn't work">
        <p class="error" role="alert">{sso.errorMessage(ret.error ?? "")}</p>
        <p>Return to the Cipherfilm app to try again there.</p>
        <a class="btn secondary" href={ret.to}>Back to the app</a>
      </Card>
    );
  }
  if (ended) return <Card title="Single sign-on"><p class="error" role="alert">{ended}</p><p>Start again in the Cipherfilm app.</p></Card>;
  if (state === "cancelled") return <Card title="Cancelled"><p role="status">Nothing was handed to an app. You can close this page.</p></Card>;
  if (state === "gone") {
    return (
      <Card title="Back to the app">
        <p>Return to the Cipherfilm app to go on there.</p>
        <a class="btn secondary" href={ret.to}>Open the app</a>
      </Card>
    );
  }
  if (!who) return <Card title="Single sign-on"><Loading inline label="Checking…" /></Card>;
  const cancel = () => { setState("cancelled"); sso.appCancel(code); };
  return (
    <Card title="Continue in the app?">
      <p>You signed in with {who.name} as <strong>{who.email}</strong>. {who.signup ? "Creating your account" : "Signing in"} continues in the Cipherfilm app on your Android phone.</p>
      <p class="hint">Only continue if you just started signing in from the Cipherfilm app on this phone.</p>
      <div class="row">
        <button type="button" class="btn secondary" onClick={cancel}>Cancel</button>
        <a class="btn" href={ret.to} onClick={() => setState("gone")}>Continue</a>
      </div>
    </Card>
  );
}

const back = (nav: Nav, label = "Back to sign in") => <p class="aside"><a href="/" onClick={(e) => { e.preventDefault(); nav("/"); }}>{label}</a></p>;

function SsoError({ code, nav }: { code: string; nav: Nav }) {
  const [info, setInfo] = useState<sso.SsoInfo | null>(null);
  useEffect(() => { sso.ssoInfo().then(setInfo); }, []);
  return (
    <Card title="Single sign-on didn't work">
      <p class="error" role="alert">{sso.errorMessage(code)}</p>
      {info?.enabled && sso.retryable(code) && <button type="button" class="btn" onClick={() => sso.startSso()}>Try again</button>}
      {back(nav)}
    </Card>
  );
}

/** An account linked from Account: the session is this browser's still, the library may need the password again. */
function SsoLinked({ nav, onDone }: { nav: Nav; onDone: () => void }) {
  const [state, setState] = useState<{ signedIn: boolean; name: string } | null>(null);
  useEffect(() => {
    (async () => {
      const me = await auth.loadSession();
      const s = me ? await sso.me().catch(() => null) : null;
      setState({ signedIn: !!me, name: sso.nameOf(s?.display_name) });
    })();
  }, []);
  if (!state) return <Card title="Single sign-on"><Loading inline label="Checking…" /></Card>;
  return (
    <Card title="Single sign-on" sealed>
      <p class="ok" role="status">Linked with {state.name}.</p>
      <p>From now on you can sign in with {state.name}. Your password still unlocks your photos.</p>
      {state.signedIn ? <button type="button" class="btn" onClick={onDone} autofocus>Continue</button> : back(nav)}
    </Card>
  );
}

/** The round trip is done: its result is claimed once (the token stays in memory only), then the password. */
function SsoDone({ nav, onKeys, onDone }: { nav: Nav; onKeys: (k: auth.PendingKey) => void; onDone: () => void }) {
  const [c, setC] = useState<sso.SsoClaim | null>(null);
  const [ended, setEnded] = useState("");
  const [failed, setFailed] = useState("");
  const claimed = useRef(false);
  useEffect(() => {
    if (claimed.current) return;
    claimed.current = true;
    sso.claim().then(setC, (e) => {
      if (e instanceof sso.SsoEnded) setEnded(e.message);
      else setFailed(e instanceof Error ? e.message : sso.GENERIC_ERROR);
    });
  }, []);
  const end = (why: string) => { setC(null); setEnded(why || sso.EXPIRED); };
  if (ended) {
    return (
      <Card title="Start again">
        <p>{ended}</p>
        <button type="button" class="btn" onClick={() => sso.startSso()} autofocus>{sso.buttonLabel(c?.display_name)}</button>
        {back(nav)}
      </Card>
    );
  }
  if (failed) return <Card title="Single sign-on didn't work"><ErrorLine text={failed} />{back(nav)}</Card>;
  if (!c) return <Card title="Single sign-on"><Loading inline label="Checking your sign-in…" /></Card>;
  if (c.kind === "signup") return <SsoSignup c={c} onKeys={onKeys} onEnded={end} nav={nav} />;
  return <SsoPassword c={c} onDone={onDone} onEnded={end} nav={nav} />;
}

/** The account's own password after the round trip, through the normal sign-in (the same derivation, raise, second
 *  step and unlock), with the token. A wrong password can be tried again with the same token. */
function SsoPassword({ c, onDone, onEnded, nav }: { c: sso.SsoClaim; onDone: () => void; onEnded: (why: string) => void; nav: Nav }) {
  const [pw, setPw] = useState("");
  const [step, setStep] = useState<auth.CodeStep | null>(null);
  const { busy, error, run } = useAction();
  const name = sso.nameOf(c.display_name);
  if (step) {
    // the token was used by the password step: starting over means a new round trip
    return <CodeForm step={step} onDone={onDone} onRestart={(why) => { step.cancel(); setStep(null); onEnded(why && !why.startsWith("This sign-in expired") ? why : sso.EXPIRED); }} />;
  }
  return (
    <Card title={c.kind === "link" ? "Link your account" : "Unlock your library"} sealed>
      {c.kind === "link" ? (
        <p>An account for <strong class="email">{c.email}</strong> already exists here. Enter its password to link it with {name}. You'll then sign in with {name} and unlock with this password.</p>
      ) : (
        <p>Signed in as <strong class="email">{c.email}</strong> with {name}. Enter your password to unlock your library.</p>
      )}
      <form onSubmit={(e) => {
        e.preventDefault();
        run(async () => {
          let s: auth.CodeStep | null;
          try {
            s = await auth.login(c.email, pw, c.token);
          } catch (err) {
            if (err instanceof sso.SsoEnded) return onEnded(err.message);
            throw err; // a wrong password: the token stays, try again
          }
          setPw("");
          if (!s) return onDone();
          setStep(s);
        });
      }}>
        <Field label="E-mail" id="email" type="email" value={c.email} onInput={() => {}} readOnly autocomplete="username" />
        <Field label="Password" id="password" type="password" value={pw} onInput={setPw} autocomplete="current-password" autofocus />
        <ErrorLine text={error} />
        <Submit busy={busy} label={c.kind === "link" ? "Link and sign in" : "Unlock"} busyLabel={c.kind === "link" ? "Linking…" : "Unlocking…"} />
      </form>
      <p class="hint small">Your password unlocks your photos here. {name} and the server can't open them.</p>
      <p class="aside"><a href="/recover" onClick={(e) => { e.preventDefault(); nav("/recover"); }}>Forgot your password? Use your recovery key</a></p>
    </Card>
  );
}

/** A new account the identity provider allows: a password, keys and a recovery key, exactly as an invite makes them. */
function SsoSignup({ c, onKeys, onEnded, nav }: { c: sso.SsoClaim; onKeys: (k: auth.PendingKey) => void; onEnded: (why: string) => void; nav: Nav }) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const { busy, error, setError, run } = useAction();
  const name = sso.nameOf(c.display_name);
  return (
    <Card title="Create your account" sealed>
      <p>Create your account for <strong class="email">{c.email}</strong>. You'll sign in with {name}; choose a password that unlocks your photos. Neither {name} nor the server can open them.</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        const p = passwordProblem(pw, pw2);
        if (p) return setError(p);
        run(async () => {
          try {
            onKeys(await auth.ssoSignup(c.token, c.email, pw));
          } catch (err) {
            if (err instanceof sso.SsoEnded) return onEnded(err.message);
            throw err;
          }
        });
      }}>
        <Field label="E-mail" id="email" type="email" value={c.email} onInput={() => {}} readOnly autocomplete="username" />
        <NewPasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        <ErrorLine text={error} />
        <Submit busy={busy} label="Create account" busyLabel="Creating keys…" />
      </form>
      {back(nav, "Cancel")}
    </Card>
  );
}
