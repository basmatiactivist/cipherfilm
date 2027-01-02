import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icons";
import { mem } from "./state";
import { ErrorLine } from "./components";
import { Acc } from "./screens/account";
import { ProofForm } from "./screens/security";
import * as pk from "./passkeys";
import { qrFor } from "./twofactor";
import { codeGroups, PAIR_TTL_S } from "./crypto/pair";
import * as pair from "./pair";

// Account › Connect a phone (pair.ts): a QR code the Android app scans, then the phone that answered with the code both
// screens show, and Allow with the password (and the second step while two-step sign-in is on).

type Step =
  | { at: "idle" }
  | { at: "shown"; shown: pair.Shown; until: number }
  | { at: "asking"; shown: pair.Shown; phone: pair.Asking }
  | { at: "allowed"; name: string }
  | { at: "ended"; why: "expired" | "refused" | "gone" };

const POLL_MS = 1500;

const left = (until: number) => Math.max(0, Math.ceil((until - Date.now()) / 1000));
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export function PairPanel() {
  const [step, setStep] = useState<Step>({ at: "idle" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  const live = useRef<pair.Shown | null>(null);
  const on = !!mem.me?.two_factor;
  const [twoStepKeys, setTwoStepKeys] = useState(false);
  useEffect(() => { if (on && pk.passkeysSupported()) pk.list().then((l) => setTwoStepKeys(l.passkeys.some((k) => k.here)), () => {}); }, []);

  /** The code is done with on this tab: the server forgets it unless asked not to, and the secret is wiped. */
  const drop = (tellServer: boolean) => {
    const shown = live.current;
    live.current = null;
    if (!shown) return;
    if (tellServer) pair.cancel(shown).catch(() => {});
    pair.forget(shown);
  };
  // leaving Account (or the tab) while a code shows: it goes
  useEffect(() => () => drop(true), []);

  const show = async () => {
    setError("");
    setBusy(true);
    drop(true);
    try {
      const shown = await pair.showCode();
      live.current = shown;
      setStep({ at: "shown", shown, until: Date.now() + PAIR_TTL_S * 1000 });
    } catch (e) {
      setError(pair.pairProblem(e).message);
    } finally {
      setBusy(false);
    }
  };

  // while the code shows: the countdown, and whether a phone answered
  useEffect(() => {
    if (step.at !== "shown") return;
    let stop = false;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    const poll = async () => {
      if (stop) return;
      if (left(step.until) === 0) { drop(true); setStep({ at: "ended", why: "expired" }); return; }
      try {
        const r = await pair.check(step.shown);
        if (stop) return;
        if (r.state === "asking") { setStep({ at: "asking", shown: step.shown, phone: r.phone }); return; }
        if (r.state === "refused") { drop(false); setStep({ at: "ended", why: "refused" }); return; }
        if (r.state === "gone" || r.state === "allowed") { drop(false); setStep({ at: "ended", why: "gone" }); return; }
      } catch { /* a dropped poll: the next one tries again */ }
      if (!stop) setTimeout(poll, POLL_MS);
    };
    const first = setTimeout(poll, POLL_MS);
    return () => { stop = true; clearInterval(t); clearTimeout(first); };
  }, [step]);

  const deny = () => { drop(true); setError(""); setStep({ at: "idle" }); };

  return (
    <Acc icon="phone" title="Connect a phone" sub="Sign in the Android app with a code">
      {step.at === "idle" && (
        <>
          <p>Sign in the Cipherfilm app on your Android phone without typing your password. In the app, tap <strong>Scan code from the web</strong>, then point the phone at the code shown here.</p>
          <ErrorLine text={error} />
          <button class="btn secondary" disabled={busy} onClick={show}><Icon name="phone" />Show code</button>
        </>
      )}
      {step.at === "shown" && (() => {
        const qr = qrFor(step.shown.link);
        const s = left(step.until);
        return (
          <>
            <p>Scan this in the Cipherfilm app with <strong>Scan code from the web</strong>; the phone's camera app doesn't open it. Only scan it with your own phone, and don't share a picture of it.</p>
            {qr && <svg class="qr pairqr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="QR code to connect your phone" shape-rendering="crispEdges">
              <rect width={qr.size} height={qr.size} fill="#fff" />
              <path d={qr.d} fill="#000" />
            </svg>}
            <p class="hint" role="timer" aria-live="off">Works for {clock(s)}, once.</p>
            <div class="row">
              <button class="btn secondary" onClick={deny}>Cancel</button>
            </div>
          </>
        );
      })()}
      {step.at === "asking" && (
        <>
          <p class="pairask"><strong>{step.phone.name}</strong> wants to connect.</p>
          <p class="paircode" aria-label={`Code ${step.phone.code.split("").join(" ")}`}>{codeGroups(step.phone.code)}</p>
          <p>Check that your phone shows the same code. Allow it only if it does and the phone is yours: it gets full access to your photos.</p>
          <ProofForm intro="" submit="Allow" cancel="Deny" second={on} passkey={on && twoStepKeys}
            onSubmit={async (proof) => {
              try {
                await pair.allow(step.shown, step.phone, proof);
              } catch (e) {
                throw pair.pairProblem(e);
              }
              drop(false);
              setStep({ at: "allowed", name: step.phone.name });
            }}
            onCancel={deny} />
        </>
      )}
      {step.at === "allowed" && (
        <>
          <p class="ok" role="status">Allowed. {step.name} is signing in now. Finish on the phone.</p>
          <p class="hint">It shows under Devices like any other sign-in. You can sign it out there.</p>
          <button class="btn secondary" onClick={() => setStep({ at: "idle" })}>Done</button>
        </>
      )}
      {step.at === "ended" && (
        <>
          {step.why === "refused"
            ? <p class="error" role="alert">An answer came that wasn't made with this code, so it was refused. Show a new code and scan it again.</p>
            : <p role="status">{step.why === "expired" ? "This code expired." : "This code was used or cancelled."} Show a new one to connect a phone.</p>}
          <ErrorLine text={error} />
          <button class="btn secondary" disabled={busy} onClick={show}><Icon name="phone" />Show a new code</button>
        </>
      )}
    </Acc>
  );
}
