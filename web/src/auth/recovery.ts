// A reset with the recovery key (a forgotten password), with the second step when two-step sign-in is on.
import { api, ApiError } from "../api";
import { getSodium } from "../crypto/sodium";
import { finishRecovery, normEmail, recoveryProof, unlockWithRecovery } from "../crypto/account";
import { stepFields } from "../twofactor";
import { pendingKey, type PendingKey } from "./signup";

export interface RecoveryHandle {
  email: string;
  ticket: string;
  masterKey: Uint8Array;
  /** the account has two-step sign-in: finishing needs a code (authenticator app or recovery code) or a passkey too;
   *  totp: it has an authenticator app; passkey: a two-step passkey for this address (both as the server says) */
  twoFactor: boolean;
  totp: boolean;
  passkey: boolean;
}

export async function recoverStart(email: string, words: string): Promise<RecoveryHandle> {
  const s = await getSodium();
  const e = normEmail(email);
  const p = await recoveryProof(s, words);
  const r = await api<{ ticket: string; wrapped_master_recovery: string; two_factor?: boolean; totp?: boolean; passkey?: boolean }>("POST", "/api/auth/recover/start", { email: e, recovery_auth: p.recovery_auth });
  let masterKey: Uint8Array;
  try {
    masterKey = unlockWithRecovery(s, e, p.recWrap, r.wrapped_master_recovery);
  } catch {
    throw new Error("This recovery key doesn't unlock the account.");
  } finally {
    s.memzero(p.recWrap);
  }
  return { email: e, ticket: r.ticket, masterKey, twoFactor: r.two_factor === true, totp: r.totp === true, passkey: r.passkey === true };
}

export const RECOVERY_ENDED = "This reset has ended: it was open too long, or too many wrong codes were entered. The new recovery key shown here doesn't work. Start again with your recovery key.";

/** A recovery's refusals in plain words. The second step's own ones (second_step_required, wrong_code, wrong_passkey)
 *  stay as they are, for the screen that asks for it (twofactor.ts needsStep, stepError). */
export function recoveryProblem(e: unknown): unknown {
  if (!(e instanceof ApiError)) return e;
  if (e.status === 403 && e.code === "recovery_expired") return new Error(RECOVERY_ENDED);
  if (e.status === 409 && e.code === "no_passkey") return new Error("This account has no passkey for this address. Use a code from your authenticator app or a recovery code.");
  if (e.status === 409 && e.code === "passkeys_unavailable") return new Error("Passkeys can't be used on this server. Use a code from your authenticator app or a recovery code.");
  if (e.status === 409) return new Error("A code is still being checked. Wait a moment, then try again.");
  if (e.status === 429) return new Error("Too many tries. Wait a while, then try again.");
  return e;
}

/** A passkey's request options for a recovery's second step (each answered once). */
export async function recoverChallenge(ticket: string): Promise<Record<string, any>> {
  try {
    return (await api<{ options: Record<string, any> }>("POST", "/api/auth/recover/passkey", { ticket })).options;
  } catch (e) {
    throw recoveryProblem(e);
  }
}

/** The new password and recovery key, stored by commit() once the words are saved. With two-step sign-in on, commit
 *  takes the second step (step says which ones the account has); a wrong one leaves the reset open for another try,
 *  with the same new keys. */
export async function recoverFinish(h: RecoveryHandle, newPassword: string): Promise<PendingKey> {
  const s = await getSodium();
  const fin = await finishRecovery(s, h.email, h.masterKey, newPassword);
  // the ticket is single-use, so a retry can only check: the new recovery key must open the account (the new password
  // alone could match an earlier one). Not when the server answered (a refused or missing second step, an ended
  // reset): then nothing was stored.
  const k = pendingKey(fin.recoveryWords, h.email, async (second) => { await api("POST", "/api/auth/recover/finish", { ticket: h.ticket, ...fin.body, ...stepFields(second) }); },
    async (e) => {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e;
      await recoverStart(h.email, fin.recoveryWords.join(" "));
    });
  return {
    ...k,
    commit: (second) => k.commit(second).catch((e) => { throw recoveryProblem(e); }),
    step: { on: h.twoFactor, totp: h.totp, passkey: h.passkey, challenge: () => recoverChallenge(h.ticket) },
  };
}
