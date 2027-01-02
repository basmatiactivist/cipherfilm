// /passkey: the Android app's passkey step on the server's own address (docs/THREAT_MODEL.md).
import { useState } from "preact/hooks";
import * as pk from "../passkeys";
import { Card, ErrorLine, useAction } from "../components";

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
  const { getSodium, unb64 } = await import("../crypto/sodium");
  const { prfSalt } = await import("../crypto/account");
  const { handoffSeal } = await import("../crypto/handoff");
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
