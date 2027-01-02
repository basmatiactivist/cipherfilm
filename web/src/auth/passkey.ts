// Sign-in passkeys (server/signinpasskeys.go, docs/CRYPTO.md §5): signing in and unlocking with one, and adding one.
import { api, ApiError, setCsrf } from "../api";
import { getSodium } from "../crypto/sodium";
import { prfSalt, unlockWithPasskey as openWithPasskey, wrapForPasskey } from "../crypto/account";
import { mem, Me } from "../state";
import { clearPlayer } from "../player";
import { createPasskeyPRF, getPasskeyWithSecret, NO_SECRET, signinAdd, signinCheck } from "../passkeys";
import { opensAccount, signedIn, unlocked } from "./session";

// ---- sign-in passkeys (server/signinpasskeys.go, docs/CRYPTO.md §5) ----

type PasskeyCopy = { wrapped_master_prf: string; cred_id: string; prf_salt_v?: number };
type Options = Record<string, unknown>;

/** Opens a passkey's copy of the master key and checks it is the account's (it opens the private key). */
async function openCopy(me: Me, copy: PasskeyCopy, secret: Uint8Array): Promise<Uint8Array> {
  const s = await getSodium();
  let key: Uint8Array;
  try {
    key = openWithPasskey(s, me.user.email, copy.cred_id, secret, copy.wrapped_master_prf);
  } catch {
    throw new Error("This passkey's copy of your key couldn't be opened. Sign in with your password, then remove this passkey under Account, Passkeys, and add it again.");
  }
  if (!(await opensAccount(me, key))) { s.memzero(key); throw new Error("This passkey's copy of your key doesn't fit your account. Sign in with your password."); }
  return key;
}

const passkeyProblem = (e: unknown): Error => {
  if (e instanceof ApiError && e.code === "passkey_no_unlock") return new Error("This passkey is for two-step sign-in only. Sign in with your password, or add one for signing in under Account, Passkeys.");
  if (e instanceof ApiError && e.code === "wrong_passkey") return new Error("That passkey wasn't accepted. Try again, or sign in with your password.");
  if (e instanceof ApiError && e.code === "passkey_expired") return new Error("That took too long. Try again.");
  return e instanceof Error ? e : new Error(String(e));
};

/** The challenge for a sign-in with a passkey alone, fetched ahead so the browser's dialog opens right on the tap. */
export const preparePasskeySignIn = () => api<{ options: Options; token: string }>("POST", "/api/auth/passkey/begin", {});

/** Signs in and unlocks with a passkey alone: no e-mail, no password. */
export async function loginWithPasskey(prepared?: Promise<{ options: Options; token: string }>): Promise<void> {
  const s = await getSodium();
  const { options, token } = await (prepared ?? preparePasskeySignIn());
  clearPlayer();
  const { answer, secret } = await getPasskeyWithSecret(options, prfSalt(s));
  if (!secret) throw new Error(NO_SECRET);
  try {
    let me: Me & PasskeyCopy;
    try {
      me = await api<Me & PasskeyCopy>("POST", "/api/auth/passkey", { token, credential: answer });
    } catch (e) {
      throw passkeyProblem(e);
    }
    const { wrapped_master_prf, cred_id, prf_salt_v: _, ...rest } = me;
    let key: Uint8Array;
    try {
      key = await openCopy(rest, { wrapped_master_prf, cred_id }, secret);
    } catch (e) {
      // the server started a session this browser can't use: end it
      setCsrf(me.csrf);
      await api("POST", "/api/auth/logout", undefined, { timeout: 10_000 }).catch(() => {});
      setCsrf("");
      throw e;
    }
    await signedIn(rest, key);
  } finally {
    s.memzero(secret);
  }
}

/** The challenge for unlocking this signed-in browser with a passkey (fetched ahead, as above). */
export const preparePasskeyUnlock = () => api<{ options: Options }>("POST", "/api/me/unlock/passkey/begin", {});

/** Unlocks the signed-in library with one of the account's unlocking passkeys; the session stays the same. */
export async function unlockWithPasskey(prepared?: Promise<{ options: Options }>): Promise<void> {
  const s = await getSodium();
  const me = mem.me!;
  const { options } = await (prepared ?? preparePasskeyUnlock()).catch((e) => { throw passkeyProblem(e); });
  const { answer, secret } = await getPasskeyWithSecret(options, prfSalt(s));
  if (!secret) throw new Error(NO_SECRET);
  try {
    const copy = await api<PasskeyCopy>("POST", "/api/me/unlock/passkey", { credential: answer }).catch((e) => { throw passkeyProblem(e); });
    mem.masterKey = await openCopy(me, copy, secret);
  } finally {
    s.memzero(secret);
  }
  await unlocked(me, mem.masterKey);
}

/** Adding a sign-in passkey, after the password (signinBegin): the browser makes the passkey, the server checks it and
 *  gives the challenge it answers next. That answer (finishSigninPasskey) gets a tap of its own: some browsers open a
 *  passkey dialog only right after one. */
export async function makeSigninPasskey(options: Options, name: string): Promise<{ options: Options; credId: string }> {
  const { answer, prf } = await createPasskeyPRF(options);
  if (prf === false) throw new Error(NO_SECRET + " Your password manager may have saved the passkey anyway: you can delete it there.");
  const r = await signinCheck(answer, name).catch((e) => { throw passkeyProblem(e); });
  return { options: r.options, credId: r.cred_id };
}

/** The new passkey answers with its secret; the master key is wrapped with it here, and only that copy is sent.
 *  secondStep: stored as a second step of two-step sign-in too. The answer: whether it is one now (false from a server
 *  before 2.18, which stores only the sign-in use), and the recovery codes when it turned two-step sign-in on. */
export async function finishSigninPasskey(made: { options: Options; credId: string }, secondStep = false): Promise<{ secondStep: boolean; codes: string[] | null }> {
  const s = await getSodium();
  const me = mem.me!;
  if (!mem.masterKey) throw new Error("Unlock your library first.");
  const { answer, secret } = await getPasskeyWithSecret(made.options, prfSalt(s));
  if (!secret) throw new Error(NO_SECRET + " Your password manager may have saved the passkey anyway: you can delete it there.");
  try {
    if (String(answer.rawId) !== made.credId) throw new Error("Use the passkey you just made.");
    const wrapped = wrapForPasskey(s, me.user.email, made.credId, mem.masterKey, secret);
    const r = await signinAdd(answer, wrapped, secondStep).catch((e) => { throw passkeyProblem(e); });
    return { secondStep: !!r?.second_step, codes: r?.recovery_codes ?? null };
  } finally {
    s.memzero(secret);
  }
}
