import "./styles.css";
import { clearReviews } from "./memories/reviews";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { isSecure } from "./env";
import * as auth from "./auth";
import { dropMasterKey, mem } from "./state";
import { dropRequests, revokedText, revokeReason } from "./api";
import { clearCaches } from "./cache";
import { clearPeople } from "./people/people";
import { clearPlayer } from "./player";
import { clearUploadMemory, forgetDecrypted } from "./items";
import { forgetAlbums } from "./albums";
import { forgetShares } from "./shares";
import { forgetComments } from "./comments";
import { forgetPartner } from "./partner";
import { forgetStanding } from "./share/safety";
import { forgetContacts } from "./contacts";
import { forgetSigning } from "./sigkey";
import { forgetKept } from "./keep";
import { Card } from "./components";
import { Logo } from "./icons";
import { Library } from "./library";
import { Login, Unlock } from "./signin";
import { lazy } from "./lazy";
import { Loading } from "./loader";
import { announce, endsHere, onAnnounce } from "./tabs";
import { parseReturn, type SsoReturn as Ret } from "./sso";

// first-time and recovery screens: most visits never show them
const Setup = lazy(() => import("./screens/onboarding").then((m) => m.Setup));
const Invite = lazy(() => import("./screens/onboarding").then((m) => m.Invite));
const Recover = lazy(() => import("./screens/onboarding").then((m) => m.Recover));
const RecoveryKey = lazy(() => import("./screens/onboarding").then((m) => m.RecoveryKey));
const PasskeyHandoff = lazy(() => import("./screens/passkeypage").then((m) => m.PasskeyHandoff));
const SsoReturn = lazy(() => import("./ssoui").then((m) => m.SsoReturn));

type Screen =
  | { n: "boot" } | { n: "setup" } | { n: "login" } | { n: "recover" } | { n: "unlock" } | { n: "home" } | { n: "passkey" }
  | { n: "invite"; token: string }
  | { n: "sso"; ret: Ret }
  | { n: "keys"; pending: auth.PendingKey; then: "home" | "login"; title?: string; replacing?: boolean };

/** Drops every key and decrypted byte this tab holds: locking, an ended session. shared: also what the browser keeps
 *  for all its tabs (the Service Worker's keys, upload notes, stored thumbnails), which is left alone when another
 *  account signed in, as that account may be using it now. */
function forgetKeys(shared = true) {
  dropRequests(); // answers still on their way belong to the keys going now
  dropMasterKey();
  forgetKept(); // a lock asks for the password again, also after a reload
  forgetDecrypted();
  forgetAlbums();
  forgetShares();
  forgetComments();
  forgetPartner();
  forgetStanding();
  forgetContacts();
  forgetSigning();
  clearCaches(shared);
  clearPeople();
  clearReviews();
  if (shared) { clearPlayer(); clearUploadMemory(); }
}

const TITLES: Partial<Record<Screen["n"], string>> = { passkey: "Passkey", setup: "Set up", login: "Sign in", recover: "Reset password", unlock: "Unlock", invite: "Create your account", keys: "Recovery key", sso: "Single sign-on" };

function App() {
  const [screen, setScreen] = useState<Screen>({ n: "boot" });
  const [notice, setNotice] = useState("");

  const route = async () => {
    const path = location.pathname;
    const inv = path.match(/^\/invite\/([^/]+)$/);
    if (inv) {
      try {
        return setScreen({ n: "invite", token: decodeURIComponent(inv[1]) });
      } catch {
        return setScreen({ n: "invite", token: "invalid" }); // malformed %-escape: show the "invite not valid" card
      }
    }
    if (path === "/recover") return setScreen({ n: "recover" });
    // the Android app's passkey step for a private server, done here on the server's own address (it needs nothing of a session)
    if (path === "/passkey") return setScreen({ n: "passkey" });
    // where a single sign-on round trip ends (sso.ts): read once, then gone from the address, so a reload or the back
    // button doesn't claim it again
    if (path === "/sso") {
      const ret = parseReturn(location.hash);
      if (ret.t !== "none") {
        history.replaceState(null, "", "/sso");
        return setScreen({ n: "sso", ret });
      }
      history.replaceState(null, "", "/");
    }
    if (await auth.loadSession()) return setScreen(mem.masterKey ? { n: "home" } : { n: "unlock" });
    try {
      setScreen({ n: (await auth.needsSetup()) ? "setup" : "login" });
    } catch {
      setScreen({ n: "login" });
    }
  };
  useEffect(() => {
    const toLogin = (n: string) => {
      setNotice(n);
      history.replaceState(null, "", "/");
      setScreen({ n: "login" });
    };
    // an ended session is a sign-out by the server: the same is forgotten (kept keys, search models, upload notes),
    // and the other tabs on the same session are told (auth.logout does the same)
    const signedOut = (n: string, session = true) => {
      const me = mem.me;
      forgetKeys();
      auth.forgetLocal();
      if (me) announce({ t: "signed-out", user: me.user.id, session: session ? me.session_id : undefined });
      toLogin(n);
    };
    // a 401 for a request that was already on its way when this tab signed out: nothing is left to end
    const ended = () => { if (mem.me) signedOut("Your session has ended. Sign in again."); };
    const revoked = (e: Event) => signedOut(revokedText(revokeReason((e as CustomEvent<string>).detail ?? null)));
    const deleted = () => {
      forgetKeys();
      auth.forgetLocal(); // auth.deleteAccount has told the other tabs
      toLogin("Your account and everything in it were deleted from this server.");
    };
    // the cookie now belongs to another sign-in: only this tab's memory goes, the rest is the new session's
    const replaced = () => {
      if (!mem.me) return;
      forgetKeys(false);
      auth.leaveSession();
      toLogin("Someone signed in on this browser in another tab. Sign in again.");
    };
    // another tab signed out or in: the same as here, without asking the server again
    const stopTabs = onAnnounce((s) => {
      if (!endsHere(s, mem.me)) return;
      if (s.t === "signed-in") return replaced();
      forgetKeys();
      auth.forgetLocal();
      toLogin("You were signed out in another tab.");
    });
    window.addEventListener("cf-session-ended", ended);
    window.addEventListener("cf-session-revoked", revoked);
    window.addEventListener("cf-account-deleted", deleted);
    window.addEventListener("cf-session-replaced", replaced);
    return () => {
      stopTabs();
      window.removeEventListener("cf-session-ended", ended);
      window.removeEventListener("cf-session-revoked", revoked);
      window.removeEventListener("cf-account-deleted", deleted);
      window.removeEventListener("cf-session-replaced", replaced);
    };
  }, []);
  useEffect(() => { route(); window.onpopstate = () => { if (mem.masterKey && location.pathname === "/") return; route(); }; }, []);

  const nav = (to: string) => { history.pushState(null, "", to); route(); };
  const keys = (pending: auth.PendingKey, then: "home" | "login", title?: string, replacing?: boolean) => setScreen({ n: "keys", pending, then, title, replacing });
  // the library sets its own title; every other screen says what it is, not the last library page
  useEffect(() => { const t = TITLES[screen.n]; if (t) document.title = `${t} · Cipherfilm`; }, [screen.n]);
  // lock: the session stays, the keys go; the password opens the library again
  const lock = () => { forgetKeys(); setScreen({ n: "unlock" }); };
  // straight to the sign-in screen: the keys are gone before the server hears of it (auth.logout), and asking the
  // server which screen to show could still find the session it hasn't ended yet
  const signOut = () => {
    auth.logout().catch(() => {});
    setNotice("");
    history.pushState(null, "", "/");
    setScreen({ n: "login" });
  };

  if (!isSecure()) {
    return <Shell><Card title="Open Cipherfilm over https"><p>Encryption only works over a secure connection. Open this server's https address.</p></Card></Shell>;
  }

  return (
    <Shell app={screen.n === "home"}>
      {screen.n === "boot" && <Loading label="Opening Cipherfilm…" />}
      {screen.n === "setup" && <Setup onKeys={(k) => keys(k, "home")} />}
      {screen.n === "login" && <Login nav={nav} notice={notice} onDone={() => { setNotice(""); history.replaceState(null, "", "/"); setScreen({ n: "home" }); }} />}
      {screen.n === "unlock" && <Unlock onDone={() => setScreen({ n: "home" })} onSignOut={signOut} />}
      {screen.n === "invite" && <Invite token={screen.token} nav={nav} onKeys={(k) => keys(k, "home")} />}
      {screen.n === "passkey" && <PasskeyHandoff />}
      {screen.n === "sso" && <SsoReturn ret={screen.ret} nav={nav} onKeys={(k) => keys(k, "home")}
        onDone={() => { setNotice(""); history.replaceState(null, "", "/"); setScreen(mem.masterKey ? { n: "home" } : { n: "unlock" }); }} />}
      {screen.n === "recover" && <Recover nav={nav} onKeys={(k) => keys(k, "login", "Save your new recovery key", true)} />}
      {screen.n === "keys" && (
        <RecoveryKey pending={screen.pending} title={screen.title} replacing={screen.replacing}
          onDone={() => { history.replaceState(null, "", "/"); screen.then === "home" ? setScreen({ n: "home" }) : nav("/"); }} />
      )}
      {screen.n === "home" && mem.me && <Library email={mem.me.user.email} admin={mem.me.user.role === "admin"} onSignOut={signOut} onLock={lock} />}
    </Shell>
  );
}

function Shell(p: { children: any; app?: boolean }) {
  return (
    <>
      {/* focus directly: following #main would add a history entry, which the in-app navigation reacts to */}
      <a class="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      {!p.app && <header class="bar"><Logo /><span class="brandname">Cipherfilm</span></header>}
      {p.app ? p.children : <main id="main" tabIndex={-1}>{p.children}</main>}
    </>
  );
}

// A page the browser brings back from its back/forward cache missed what happened meanwhile (a sign-out or another
// account in another tab, a lock): it starts again, which checks the session and the kept key like any reload.
window.addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

render(<App />, document.getElementById("app")!);
