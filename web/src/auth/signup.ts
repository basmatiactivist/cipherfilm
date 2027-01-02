// A new account (first setup, an invitation, single sign-on) and the recovery key shown before it is stored.
import { api, ApiError } from "../api";
import { getSodium } from "../crypto/sodium";
import { createAccount, type NewAccount, normEmail } from "../crypto/account";
import { mem, Me } from "../state";
import { type SecondStep } from "../twofactor";
import { signupProblem, SsoEnded, ssoRequired, TOO_MANY } from "../sso";
import { logout, signedIn } from "./session";
import { type CodeStep, login } from "./signin";

/** A new recovery key to show. A replaced key (rotation, recovery) is stored only in commit(), after the person has
 *  saved the words: if commit's response is lost, nobody is left with a key that works but was never seen. A new
 *  account's key is stored with the account itself (storedKey: commit does nothing); closing the tab before saving it
 *  leaves a key never seen, which a new one under Account replaces. */
export interface PendingKey { words: string[]; email: string; commit: (second?: SecondStep) => Promise<void>; step?: StepNeeds }

/** What the second step of a change made without a session (a recovery) can be: told by the server, not read from the
 *  account (there is none signed in). challenge: a passkey's request options for this change, each answered once. */
export interface StepNeeds { on: boolean; totp: boolean; passkey: boolean; challenge: () => Promise<Record<string, any>> }

/** Runs send; if it fails, the request may still have gone through with only the response lost. verify checks that
 *  (by signing in with the new password), so a retry never fails on "already done" and a stored key is never lost. */
async function sendChecked(send: () => Promise<void>, verify?: (e: unknown) => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (e) {
    if (verify && (await verify(e).then(() => true, () => false))) return;
    throw e;
  }
}

export function pendingKey(words: string[], email: string, send: (second?: SecondStep) => Promise<void>, verify?: (e: unknown) => Promise<void>): PendingKey {
  return { words, email, commit: (second) => sendChecked(() => send(second), verify) };
}

/** A key already stored: only the words are left to show. */
const storedKey = (words: string[], email: string): PendingKey => ({ words, email, commit: async () => {} });

/** The keys of the last account this tab tried to create. A retry of the same form sends the same keys again, so if
 *  an earlier attempt went through unseen, the words shown are the ones the server has. */
let lastAccount: { form: string; acc: NewAccount } | null = null;

async function accountFor(form: string, email: string, password: string): Promise<NewAccount> {
  const s = await getSodium();
  const id = s.to_hex(s.crypto_generichash(32, `${form}\0${normEmail(email)}\0${password}`, null));
  if (lastAccount?.form !== id) lastAccount = { form: id, acc: await createAccount(s, email, password) };
  return lastAccount.acc;
}

/** Creates the account with send; if the response is lost, signing in shows whether it exists. It must also hold this
 *  attempt's master key: otherwise another attempt made it, with a recovery key this one never saw. */
async function createChecked(acc: NewAccount, email: string, password: string, send: () => Promise<void>, refused?: (e: unknown) => boolean): Promise<PendingKey> {
  try {
    await send();
  } catch (e) {
    if (refused?.(e)) throw e; // the server answered no: nothing was stored, nothing to check
    let step: CodeStep | null;
    try {
      step = await login(email, password);
    } catch (le) {
      // an account that signs in through single sign-on only: the password was right, so it exists, but this tab
      // can't tell whether it holds this attempt's keys
      const req = ssoRequired(le);
      if (req) throw new Error(`Your account may have been made, but the answer was lost. Sign in with ${req.name}, then make a new recovery key under Account.`);
      throw e;
    }
    // a new account has no two-step sign-in: one that asks for a code was there before
    if (step) {
      step.cancel();
      throw new Error("This account already exists. Sign in with your password, then make a new recovery key under Account.");
    }
    const s = await getSodium();
    if (!mem.masterKey || s.memcmp(mem.masterKey, acc.masterKey) !== true) {
      await logout();
      throw new Error("This account already exists. Sign in with your password, then make a new recovery key under Account.");
    }
  }
  lastAccount = null;
  return storedKey(acc.recoveryWords, normEmail(email));
}

export async function setup(token: string, email: string, password: string): Promise<PendingKey> {
  const acc = await accountFor(`setup\0${token.trim()}`, email, password);
  // stored first, so a wrong token shows in the form; a lost response still ends with the words on screen
  return createChecked(acc, email, password, async () => {
    const me = await api<Me>("POST", "/api/setup", { setup_token: token.trim(), email: normEmail(email), ...acc.bundle });
    await signedIn(me, acc.masterKey);
  });
}

/** Creates the account a single sign-on round trip allows (kind signup): keys made here exactly as for an invite,
 *  sent with the round trip's token instead of an invite's. */
export async function ssoSignup(token: string, email: string, password: string): Promise<PendingKey> {
  const acc = await accountFor(`sso\0${normEmail(email)}`, email, password);
  return createChecked(acc, email, password, async () => {
    let me: Me;
    try {
      me = await api<Me>("POST", "/api/auth/sso/signup", { token, ...acc.bundle });
    } catch (e) {
      throw signupProblem(e);
    }
    await signedIn(me, acc.masterKey);
  }, (e) => e instanceof SsoEnded || (e instanceof Error && e.message === TOO_MANY) || (e instanceof ApiError && e.status >= 400 && e.status < 500));
}

export async function inviteEmail(token: string): Promise<string> {
  return (await api<{ email: string }>("GET", `/api/invites/${encodeURIComponent(token)}`)).email;
}

export async function acceptInvite(token: string, email: string, password: string): Promise<PendingKey> {
  const acc = await accountFor(`invite\0${token}`, email, password);
  return createChecked(acc, email, password, async () => {
    const me = await api<Me>("POST", `/api/invites/${encodeURIComponent(token)}/accept`, acc.bundle);
    await signedIn(me, acc.masterKey);
  });
}
