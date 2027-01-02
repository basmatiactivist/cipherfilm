// The signed-in account: changing the password, a new recovery key, deleting the account.
import { api, ApiError } from "../api";
import { getSodium } from "../crypto/sodium";
import { newRecoveryKit, rewrapForPassword } from "../crypto/account";
import type { KdfParams } from "../crypto/kdf";
import { mem, Me } from "../state";
import { forgetVersions } from "../items";
import { announce } from "../tabs";
import { type SecondStep, stepFields } from "../twofactor";
import { forgetLocal } from "./session";
import { proofFor, sameKdf } from "./signin";
import { pendingKey, type PendingKey } from "./signup";

/** A password change whose proof no longer fits (the password, or its settings, changed on another device while the
 *  words were shown): sending it again can't help, it has to start over. */
export const PASSWORD_CHANGE_ENDED = "Your password or its settings changed on another device meanwhile, so this change can't be saved. Nothing was changed. Start the password change again.";
/** The password changed, but an older server kept the old recovery key: the words shown don't work. */
export const KEY_NOT_KEPT = "Your password was changed, but this server kept your old recovery key, so the words shown don't work. Make a new recovery key under Account.";

/** Changes the password, and makes a new recovery key with it: the key is shown first (PendingKey), and commit()
 *  stores both at once, with the second step while two-step sign-in is on. Until then the old password and the old
 *  recovery key keep working; after, the old recovery key no longer does, whoever made it. */
export async function changePassword(current: string, next: string): Promise<PendingKey> {
  const s = await getSodium();
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  const auth = await proofFor(s, current); // a typo shows here, before a code is used up
  const me = mem.me!;
  const ch = await rewrapForPassword(s, me.user.email, mem.masterKey, next);
  const kit = await newRecoveryKit(s, me.user.email, mem.masterKey);
  const settled = (kdf: KdfParams, wrapped: string) => { if (mem.me?.user.id === me.user.id) mem.me = { ...mem.me, kdf, wrapped_master_pw: wrapped }; };
  // the change may have gone through with only the response lost: then the server has this change's settings (the
  // recovery key was stored with them, in the same step), and a retry must not send the old password again
  const verify = async () => {
    const fresh = await api<Me>("GET", "/api/me");
    if (!fresh.kdf || !sameKdf(fresh.kdf, ch.new_kdf)) {
      settled(fresh.kdf, fresh.wrapped_master_pw); // so the next attempt (or an unlock) uses the current settings
      throw new Error("not changed");
    }
  };
  let done = false;
  let notKept = false; // stored, but the old recovery key kept: said again on every Continue
  return pendingKey(kit.words, me.user.email, async (second) => {
    if (done) { if (notKept) throw new Error(KEY_NOT_KEPT); return; }
    let r: { recovery_key_replaced?: boolean };
    try {
      r = await api<{ recovery_key_replaced?: boolean }>("POST", "/api/auth/password", { current_auth: auth, ...ch,
        new_wrapped_master_recovery: kit.wrapped_master_recovery, new_recovery_verifier: kit.recovery_verifier, ...stepFields(second) });
    } catch (e) {
      // changed on another device (409), or the proof no longer fits (403 without a second step's code): the current
      // settings are fetched for the next attempt, which starts over with the password
      if (e instanceof ApiError && (e.status === 409 || (e.status === 403 && !e.code && /password/i.test(e.message)))) {
        await api<Me>("GET", "/api/me").then((f) => { if (f.user?.id === me.user.id) settled(f.kdf, f.wrapped_master_pw); }, () => {});
        throw new Error(PASSWORD_CHANGE_ENDED);
      }
      throw e;
    }
    done = true;
    settled(ch.new_kdf, ch.new_wrapped_master_pw);
    if (r?.recovery_key_replaced !== true) {
      notKept = true;
      throw new Error(KEY_NOT_KEPT);
    }
  }, async (e) => {
    // refused (nothing was stored), or stored but the old recovery key kept: as it is
    if (!(e instanceof ApiError) || (e.status >= 400 && e.status < 500)) throw e;
    await verify();
    done = true;
    settled(ch.new_kdf, ch.new_wrapped_master_pw);
  });
}

/** Deletes the account permanently, after checking the password here first (a typo shows before anything is sent), then
 *  forgets everything this browser keeps. The server refuses for the only administrator. */
export async function deleteAccount(password: string, second?: SecondStep): Promise<void> {
  const me = mem.me!;
  const auth = await proofFor(await getSodium(), password);
  await api("DELETE", "/api/me", { current_auth: auth, ...stepFields(second) });
  announce({ t: "signed-out", user: me.user.id }); // every session of the account
  forgetLocal();
  forgetVersions();
}


/** Makes a new recovery key; the old one stops working once commit() stores the new one. Needs the current password,
 *  an unlocked library and, while two-step sign-in is on, the second step given to commit(). Sending the same key again is harmless, so a retry needs no check. */
export async function rotateRecoveryKey(currentPassword: string): Promise<PendingKey> {
  const s = await getSodium();
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  const auth = await proofFor(s, currentPassword); // a typo shows here, not after the words
  const me = mem.me!;
  const kit = await newRecoveryKit(s, me.user.email, mem.masterKey);
  // the second step (while two-step sign-in is on) comes with commit, after the words are saved: a code is used up
  return pendingKey(kit.words, me.user.email, async (second) => {
    await api("POST", "/api/auth/recovery-key", { current_auth: auth, wrapped_master_recovery: kit.wrapped_master_recovery, recovery_verifier: kit.recovery_verifier, ...stepFields(second) });
  });
}
