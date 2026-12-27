// Connecting this phone with the QR code the web shows (Account › Connect a phone; server/pair.go, docs/CRYPTO.md
// section 5). The phone makes a one-time X-Wing key pair, sends its public half and its name with a MAC keyed from the
// code's secret, shows the code both screens show, waits for Allow on the web, opens what the web sealed to its key
// (the master key, a claim, the user id and the account's e-mail, bound to the secret), asks "Sign in as <e-mail> on
// <host>?", and only then claims its session with the claim. The session is started on this phone's own request, as at
// a sign-in with the password; session.ts then takes it like one.
import { getSodium, b64, unb64 } from "@crypto/sodium";
import { normEmail } from "@crypto/account";
import { handoffKeyPair } from "@crypto/handoff";
import { joinMac, openHandover, pairCode, parsePairLink, type PairLink } from "@crypto/pair";
import type { KemPair } from "@crypto/sealed";
import { t } from "./i18n";

export type PairWhy = "gone" | "denied" | "forged" | "timeout" | "account" | "declined";

/** Why a pairing didn't go through, in words for the person. */
export class PairFailed extends Error {
  constructor(public why: PairWhy) {
    super(pairText(why));
  }
}

export function pairText(why: PairWhy): string {
  switch (why) {
    case "gone": return t("This code expired or was already used. Show a new one on the web and scan it again.");
    case "denied": return t("This was declined on the web.");
    case "forged": return t("What came back wasn't made by your browser, so this phone didn't use it. Show a new code on the web and try again.");
    case "timeout": return t("Nothing was allowed on the web in time. Show a new code and try again.");
    case "account": return t("The keys from the web didn't fit your account. Sign in with your password instead.");
    case "declined": return t("You didn't sign in. Nothing was changed on this phone.");
  }
}

/** A scanned text read as the web's QR code, or null with the reason to show. */
export async function readCode(text: string): Promise<PairLink | null> {
  return parsePairLink(await getSodium(), text);
}

/** "photos.example.org" (with ":8443" when it has a port): what the question before connecting names. */
export const hostOfOrigin = (origin: string) => origin.replace(/^https:\/\//, "");

/** What the pairing needs from the app: its requests to the code's server (session.ts gives api() with that server),
 *  this phone's name as the device list shows it, a wait, and what the app does right before the session is claimed
 *  (session.ts: another server's account data goes then, the old cookie with it, not after the new one is set). */
export interface PairIO {
  call(method: "GET" | "POST", path: string, body?: unknown): Promise<any>;
  name: string;
  sleep(ms: number): Promise<void>;
  beforeClaim?(userId: string): Promise<void>;
}

const POLL_MS = 1500;
/** How long the phone waits for Allow: the server gives it two minutes after the join, then a little more. */
const WAIT_MS = 150_000;

const status = (e: unknown) => (e as { status?: number })?.status ?? 0;
const code = (e: unknown) => (e as { code?: string })?.code ?? "";

/** The account the web sealed for, as the phone asks about it before it claims anything. */
export interface Offered { email: string; userId: string }

export interface Joined {
  /** the 6 digits the web shows too */
  code: string;
  /** Waits for Allow on the web, opens the box, asks `confirm` with the account the box names (the person says
   *  whether to sign in as it), and only on yes claims the session: the account's bundle (with this phone's session)
   *  and the master key. Throws PairFailed ("declined" on no: nothing was claimed). */
  finish(confirm: (who: Offered) => Promise<boolean>): Promise<{ me: any; masterKey: Uint8Array }>;
  /** Stops waiting; the one-time key is wiped. */
  cancel(): void;
}

/** Joins the pairing: the one-time key and this phone's name go to the server, MACed with the code's secret. */
export async function join(link: PairLink, io: PairIO): Promise<Joined> {
  const s = await getSodium();
  const kp: KemPair = handoffKeyPair(s);
  const secret = new Uint8Array(link.secret);
  let done = false;
  const wipe = () => { if (!done) { done = true; s.memzero(kp.sk); s.memzero(secret); } };
  try {
    await io.call("POST", `/api/pair/${link.id}/join`, { pubkey: b64(s, kp.pk), device_name: io.name, mac: b64(s, joinMac(s, secret, link.id, kp.pk, io.name)) });
  } catch (e) {
    wipe();
    throw status(e) === 404 ? new PairFailed("gone") : e;
  }
  const shown = pairCode(s, secret, link.id, kp.pk);
  return {
    code: shown,
    cancel: wipe,
    async finish(confirm) {
      try {
        const until = Date.now() + WAIT_MS;
        let box: string | null = null;
        while (!box) {
          if (done) throw new PairFailed("gone");
          if (Date.now() > until) throw new PairFailed("timeout");
          let r: { state: string; box?: string };
          try {
            r = await io.call("GET", `/api/pair/${link.id}/box`);
          } catch (e) {
            if (status(e) === 403 && code(e) === "pair_denied") throw new PairFailed("denied");
            if (status(e) === 404) throw new PairFailed("gone");
            if (status(e) === 0 || status(e) >= 500) { await io.sleep(POLL_MS); continue; } // the network, a busy server: again
            throw e;
          }
          if (r?.state === "approved" && typeof r.box === "string") box = r.box;
          else await io.sleep(POLL_MS);
        }
        if (done) throw new PairFailed("gone");
        let raw: Uint8Array;
        try { raw = unb64(s, box); } catch { throw new PairFailed("forged"); }
        // only the web, which holds the secret, can have made a box that opens with it: not the server
        const h = openHandover(s, secret, link.id, kp, raw);
        if (!h) throw new PairFailed("forged");
        try {
          // the person sees whose account this is before this phone is signed in to it (a code from someone else's
          // screen names their account)
          let yes = false;
          try { yes = await confirm({ email: h.email, userId: h.userId }); } catch { yes = false; }
          if (done) { s.memzero(h.masterKey); throw new PairFailed("gone"); }
          if (!yes) { s.memzero(h.masterKey); throw new PairFailed("declined"); }
          let me: any;
          await io.beforeClaim?.(h.userId);
          try {
            me = await io.call("POST", `/api/pair/${link.id}/claim`, { claim: b64(s, h.claim) });
          } catch (e) {
            s.memzero(h.masterKey);
            throw status(e) === 404 ? new PairFailed("gone") : e;
          }
          // the session must be the account the web sealed for and the person said yes to (session.ts checks the key
          // opens its private key)
          if (me?.user?.id !== h.userId || typeof me?.user?.email !== "string" || normEmail(me.user.email) !== h.email) {
            s.memzero(h.masterKey);
            throw new PairFailed("account");
          }
          return { me, masterKey: h.masterKey };
        } finally {
          s.memzero(h.claim);
        }
      } finally {
        wipe();
      }
    },
  };
}

// ---- the address, when the phone's own camera app opened it ----

/** Whether an address that opened the app is the web's QR code (the camera app, or a tap on the code's link). */
export const isPairAddress = (url: string): boolean => /^cipherfilm(?:-test)?:\/\/pair(?:[/?#]|$)/i.test(url.trim());

let held: string | null = null;
const arrivals = new Set<() => void>();
/** +native-intent.ts: keeps the address for the pairing screen, which asks before it uses it; it never goes into the
 *  navigation's state (where its secret would stay). A screen already open hears of it (onAddress). */
export function holdAddress(url: string) { held = url; for (const f of arrivals) f(); }
/** The open pairing screen: told when an address arrives while it shows (the camera app read the code meanwhile, and
 *  the navigation stays where it is). Returns the unsubscribe. */
export function onAddress(f: () => void): () => void { arrivals.add(f); return () => { arrivals.delete(f); }; }
/** The pairing screen takes it, once. */
export function takeAddress(): string | null { const u = held; held = null; return u; }
