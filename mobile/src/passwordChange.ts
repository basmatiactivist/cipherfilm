// Changing the password (Account › Change password), the parts without React Native: a password change always brings
// a new recovery key (docs/CRYPTO.md, "Password change"). The key is shown first; only when the person has saved it
// does commit() send both in one POST /api/auth/password, which the server stores in one transaction. Until then the
// old password and the old recovery key keep working; after, neither does. As the web app's (web/src/auth.ts).
import type { KdfParams } from "@crypto/kdf";
import { withStep, type Step } from "./twoStep";
import { t } from "./i18n";

/** What a failed request carries (ApiError in api.ts): read by shape, so this module needs no native code. */
interface Failed { status?: number; code?: string; message?: string }

/** The password or its settings changed on another device while the words were shown: sending it again can't help. */
export class ChangeEnded extends Error {
  constructor() { super(t("Your password or its settings changed on another device meanwhile, so this change can't be saved. Nothing was changed. Start again.")); }
}
/** The password changed, but the server (older than 2.16) kept the old recovery key: the words shown don't work. */
export class KeyNotKept extends Error {
  constructor() { super(t("Your password was changed, but this server kept your old recovery key, so the words shown don't work. Update the server, then change your password again.")); }
}

/** The request the change sends, without the second step. */
export interface ChangeBody {
  current_auth: string;
  new_auth: string;
  new_kdf: KdfParams;
  new_wrapped_master_pw: string;
  new_wrapped_master_recovery: string;
  new_recovery_verifier: string;
}

export interface ChangeIO {
  /** POST /api/auth/password */
  post(body: ChangeBody & Step): Promise<{ recovery_key_replaced?: boolean } | null>;
  /** the account's password settings and wrap as the server has them now (GET /api/me), null when it can't be read */
  current(): Promise<{ kdf: KdfParams; wrapped_master_pw: string } | null>;
  /** the phone takes these settings and wrap for its next proof or unlock */
  settled(kdf: KdfParams, wrappedMasterPw: string): void;
}

export const sameKdf = (a?: KdfParams | null, b?: KdfParams | null) => !!a && !!b && a.salt === b.salt && a.ops === b.ops && a.mem === b.mem;

/** commit(second): stores the change (with the second step while two-step sign-in is on). Throws ChangeEnded (start
 *  over), KeyNotKept (stored without the key), or the request's own error (a wrong code: try again). A change whose
 *  answer was lost is found by its settings on the server, so a retry never sends the old password again. */
export function passwordCommit(io: ChangeIO, body: ChangeBody): (second?: Step | null) => Promise<void> {
  let done = false;
  let notKept = false;
  return async (second) => {
    if (done) { if (notKept) throw new KeyNotKept(); return; }
    let r: { recovery_key_replaced?: boolean } | null;
    try {
      r = await io.post(withStep(body, second));
    } catch (e) {
      const f = e as Failed;
      // changed on another device (409), or the proof no longer fits (403 without a code): nothing was stored
      if (f?.status === 409 || (f?.status === 403 && !f.code && /password/i.test(f.message ?? ""))) {
        const now = await io.current().catch(() => null);
        if (now) io.settled(now.kdf, now.wrapped_master_pw);
        throw new ChangeEnded();
      }
      // refused (a wrong code, too many tries): nothing was stored, as it is
      if (typeof f?.status === "number" && f.status >= 400 && f.status < 500) throw e;
      // no answer, or the server failed: stored only if the server has this change's settings now
      const now = await io.current().catch(() => null);
      if (!now || !sameKdf(now.kdf, body.new_kdf)) {
        if (now) io.settled(now.kdf, now.wrapped_master_pw);
        throw e;
      }
      done = true;
      io.settled(body.new_kdf, body.new_wrapped_master_pw);
      return;
    }
    done = true;
    io.settled(body.new_kdf, body.new_wrapped_master_pw);
    if (r?.recovery_key_replaced !== true) {
      notKept = true;
      throw new KeyNotKept();
    }
  };
}

/** The recovery key as a note to keep (Share): numbered words, as the web app's download. */
export function recoveryNote(email: string, words: string[]): string {
  return `${t("Cipherfilm recovery key for {email}", { email })}\n\n${words.map((w, i) => `${i + 1}. ${w}`).join("\n")}\n\n${t("Keep this somewhere safe and private. Anyone with it can reset your password.")}\n`;
}

/** A new password's problem in plain words, or "" (as the web app's: at least 10 characters, typed the same twice). */
export const MIN_PASSWORD = 10;
export function passwordProblem(pw: string, pw2: string): string {
  if (pw.length < MIN_PASSWORD) return t("Use at least {n} characters.", { n: MIN_PASSWORD });
  if (pw !== pw2) return t("The two passwords don't match.");
  return "";
}
