// Verify encryption with one person (docs/SHARING.md §2.6): the status the device can tell by itself at the top, the
// QR code of this pair (and scanning theirs, where the browser has a camera and a QR reader), and the 60-digit safety
// number to compare. A matching scan or "They match" marks the person verified in the contacts document; a scan that
// doesn't match warns and changes nothing. The derivations are crypto/verify.ts, the same on Android.
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../icons";
import { Loading } from "../loader";
import { ErrorLine, useAction } from "../components";
import { encodeQR, qrPath } from "../crypto/qr";
import type { Identity } from "../crypto/contacts";
import type { ScanResult, VerifyStatus } from "../crypto/verify";
import { contactsBlocked, onContacts, safetyNumberWith, scanWith, verifiedContact, verifyCodeWith, verifyStatusOf } from "../contacts";

const day = (unix: number) => new Date(unix * 1000).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

/** The calm picture at the top: two people's sheets and the seal between them, drawn like the icon set. */
export function VerifyArt({ kind }: { kind: VerifyStatus["kind"] }) {
  const person = (x: number) => (
    <g>
      <rect x={x} y="24" width="28" height="40" rx="4" />
      <circle cx={x + 14} cy="38" r="5" />
      <path d={`M${x + 6} 55c0-4.4 3.6-8 8-8s8 3.6 8 8`} />
    </g>
  );
  return (
    <svg class={"verifyart " + kind} viewBox="6 16 84 60" width="112" height="80" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <g class="sheets">
        {person(12)}
        <g transform={kind === "changed" ? "rotate(9 70 44)" : undefined}>{person(56)}</g>
      </g>
      {kind === "changed" ? <path class="thread" d="M40 70h5M51 70h5" /> : <path class="thread" d="M26 70h44" />}
      <circle class="seal" cx="48" cy="44" r="11" />
      {kind === "verified" && <path d="M43 44.5l3.5 3.5 7-7.5" />}
      {kind === "unchanged" && <><circle cx="45.5" cy="46.5" r="3" /><path d="M47.7 44.3l5-5M51 41l1.8 1.8" /></>}
      {kind === "changed" && <><path d="M48 38.5v6.5" /><path d="M48 49.5v.1" /></>}
      {kind === "unknown" && <><path d="M44.8 41.2a3.4 3.4 0 1 1 4.6 3.1c-.9.4-1.4 1.1-1.4 2v.6" /><path d="M48 50.5v.1" /></>}
    </svg>
  );
}

/** What the status says, plainly, and no more than the device checks. */
export function statusText(st: VerifyStatus, email: string, why?: "bad" | "blocked" | "new"): { title: string; body: string } {
  switch (st.kind) {
    case "verified":
      return {
        title: "Verified in person",
        body: (st.at ? `On ${day(st.at)} you confirmed` : "You confirmed") + ` that your codes match with ${email}. Your device will tell you here if their key ever changes.`,
      };
    case "unchanged":
      return {
        title: `Key unchanged since ${day(st.since)}`,
        body: `Your device has seen the same key for ${email} since then, signed by their account. That shows nothing changed since, not that the key was theirs to begin with. Verify in person to be sure.`,
      };
    case "changed":
      return {
        title: st.at ? `Key changed on ${day(st.at)}, verify again` : "Key changed, verify again",
        body: `${email}'s key isn't the one your device saw before. That happens when they made their account again, or when someone pretends to be them. Nothing is shared with them until you verify the new key.`,
      };
    default:
      return {
        title: "Key can't be checked",
        body: why === "bad" ? `The server sent keys for ${email} that their account didn't sign. Don't share with this account, and tell them another way.`
          : why === "blocked" ? "Your list of trusted keys can't be used right now. See Account › Sharing."
          : `Your device hasn't kept a key for ${email} yet. Verify it below, or it is kept the first time you share.`,
      };
  }
}

const HOW = [
  ["The status at the top", "Your device keeps the key it first saw for each person and checks that the key is signed by their account. If the key ever changes, it says so, and sharing with them stops until you verify again. That can't tell whether the first key was really theirs."],
  ["The QR code", "Made from both of your keys. When one of you scans the other's code and it matches, each of you has the other's real key, and no one is in between."],
  ["The 60-digit number", "The same check without a camera: read it out in person or on a call. If all 60 digits are the same on both screens, tap They match."],
] as const;

type Scan = { state: "idle" } | { state: "camera" } | { state: "result"; result: ScanResult };

/**
 * The verify screen's content for one person (in a dialog of its own, or in place in the people list). id: their
 * identity as checked (null: it didn't verify); onVerified after a match was confirmed.
 */
export function VerifyPanel(p: { id: Identity | null; email: string; why?: "bad" | "new"; onVerified?: () => void; onClose?: () => void }) {
  const [status, setStatus] = useState<VerifyStatus | null>(null);
  const [number, setNumber] = useState<string[] | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [scan, setScan] = useState<Scan>({ state: "idle" });
  const [camera, setCamera] = useState(false);
  const { busy, error, run } = useAction();
  const id = p.id;
  const refresh = () => verifyStatusOf(id).then(setStatus, () => setStatus({ kind: "unknown" }));
  useEffect(() => {
    void refresh();
    const off = onContacts(() => { void refresh(); });
    if (id) {
      safetyNumberWith(id.fp).then(setNumber, () => setNumber([]));
      verifyCodeWith(id).then(setCode, () => setCode(null));
    }
    void cameraReady().then(setCamera);
    return off;
  }, [id?.userId, id && Array.from(id.fp.subarray(0, 8)).join()]);

  const confirm = () => run(async () => {
    await verifiedContact(id!);
    await refresh();
    p.onVerified?.();
  });
  const onScanned = async (text: string) => {
    const result = await scanWith(text, id!);
    setScan({ state: "result", result });
    if (result === "match") await confirm();
  };

  const why = !id ? "bad" : contactsBlocked() ? "blocked" : p.why;
  const st = status ?? { kind: "unknown" as const };
  const text = statusText(st, p.email, why);
  const verified = st.kind === "verified";
  const qr = code ? safeQr(code) : null;
  return (
    <div class="verify">
      <section class={"verifystatus " + st.kind} aria-live="polite">
        {status === null ? <Loading inline label="Checking…" /> : (
          <>
            <VerifyArt kind={st.kind} />
            <div>
              <h3 class="verifytitle">{text.title}</h3>
              <p>{text.body}</p>
            </div>
          </>
        )}
      </section>

      {id && (
        <>
          <section class="verifypart" aria-labelledby="verify-qr-h">
            <h3 id="verify-qr-h"><Icon name="qr" size={18} />Scan QR code</h3>
            <div class="verifyqr">
              {scan.state === "camera" ? (
                <QrCamera onText={(t) => { void onScanned(t); }} onCancel={() => setScan({ state: "idle" })} />
              ) : qr ? (
                <figure>
                  <svg class="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label={`Your QR code with ${p.email}`} shape-rendering="crispEdges">
                    <rect width={qr.size} height={qr.size} fill="#fff" />
                    <path d={qr.d} fill="#000" />
                  </svg>
                  <figcaption>Your QR code</figcaption>
                </figure>
              ) : <Loading inline label="Making the code…" />}
              <div class="verifyqrtext">
                {camera ? (
                  <>
                    <p>Hold your camera to the QR code on <span class="email">{p.email}</span>'s screen, or let them scan yours.</p>
                    {scan.state !== "camera" && <button class="btn secondary" onClick={() => setScan({ state: "camera" })}><Icon name="qr" size={18} />Scan their code</button>}
                  </>
                ) : (
                  <p>Let <span class="email">{p.email}</span> scan this code with their phone. This browser can't scan codes itself; compare the number below instead.</p>
                )}
                {scan.state === "result" && <ScanNote result={scan.result} email={p.email} />}
              </div>
            </div>
          </section>

          <section class="verifypart" aria-labelledby="verify-num-h">
            <h3 id="verify-num-h"><Icon name="fingerprint" size={18} />Compare the number</h3>
            <p>Check that <span class="email">{p.email}</span> sees the same 60 digits.</p>
            {number === null ? <Loading inline label="Working out the number…" /> : (
              <p class="safetynumber" aria-label={`Safety number: ${number.join(" ")}`}>{number.map((g, i) => <span key={i}>{g}</span>)}</p>
            )}
            <ErrorLine text={error} />
            <div class="row">
              {verified ? <p class="note"><Icon name="check" size={18} />Verified</p>
                : <button class="btn" disabled={busy || !number?.length} onClick={confirm}><Icon name="check" size={18} />They match</button>}
              {p.onClose && <button class="btn secondary" onClick={p.onClose}>{verified ? "Done" : "Not now"}</button>}
            </div>
            {!verified && <p class="small">If the numbers don't match, don't share anything with this account, and tell the person another way.</p>}
          </section>
        </>
      )}
      {!id && p.onClose && <div class="row"><button class="btn secondary" onClick={p.onClose}>Close</button></div>}

      <details class="verifyhow">
        <summary>How it works</summary>
        <dl>{HOW.map(([t, d]) => <div key={t}><dt>{t}</dt><dd>{d}</dd></div>)}</dl>
      </details>
    </div>
  );
}

function ScanNote({ result, email }: { result: ScanResult; email: string }) {
  if (result === "match") return <p class="note" role="status"><Icon name="check" size={18} />The codes match. {email} is verified.</p>;
  if (result === "mismatch") return <p class="warning small" role="alert"><strong>This code doesn't match.</strong> The keys you and {email} see aren't the same: someone may be in between, or one of you has a new key. Nothing was changed. Don't share with this account until you know why.</p>;
  if (result === "other") return <p class="warning small" role="alert">That's a verification code for other people. Scan the code on {email}'s screen.</p>;
  return <p class="warning small" role="alert">That isn't a verification code. Scan the code under Verify encryption on {email}'s screen.</p>;
}

function safeQr(text: string): { d: string; size: number } | null {
  try {
    const q = encodeQR(text);
    return { d: qrPath(q, 4), size: q.size + 8 };
  } catch {
    return null;
  }
}

// ---- the camera: only where the browser reads QR codes itself (no library, nothing leaves the device) ----

interface Detector { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> }
type DetectorClass = { new (o: { formats: string[] }): Detector; getSupportedFormats?: () => Promise<string[]> };
const detectorClass = (): DetectorClass | null => (globalThis as { BarcodeDetector?: DetectorClass }).BarcodeDetector ?? null;

/** Whether this browser can scan: a camera API and a QR reader of its own. */
export async function cameraReady(): Promise<boolean> {
  const D = detectorClass();
  if (!D || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return false;
  try { return (await D.getSupportedFormats?.())?.includes("qr_code") ?? true; } catch { return false; }
}

function QrCamera(p: { onText: (t: string) => void; onCancel: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    let timer = 0;
    const D = detectorClass()!;
    const det = new D({ formats: ["qr_code"] });
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      } catch {
        setErr("The camera didn't start. Allow this site to use it, or compare the number instead.");
        return;
      }
      if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
      const v = video.current!;
      v.srcObject = stream;
      await v.play().catch(() => {});
      const tick = async () => {
        if (stopped) return;
        try {
          const found = v.readyState >= 2 ? await det.detect(v) : [];
          const hit = found.find((f) => f.rawValue);
          if (hit && !stopped) { stopped = true; p.onText(hit.rawValue); return; }
        } catch { /* a frame that couldn't be read */ }
        timer = window.setTimeout(tick, 200);
      };
      void tick();
    })();
    return () => { stopped = true; clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);
  return (
    <div class="qrcamera">
      {err ? <p class="error" role="alert">{err}</p> : <video ref={video} muted playsInline aria-label="Camera" />}
      <button class="btn secondary small" onClick={p.onCancel}>Cancel</button>
    </div>
  );
}
