// The account on this browser. The code lives in auth/: session.ts (loading, unlocking, signing out), signup.ts (a new
// account and its recovery key), signin.ts (the password and the second step), account.ts (the password, the recovery
// key, deleting the account), recovery.ts (a reset with the recovery key) and passkey.ts (sign-in passkeys). Import
// from here.
export { checkSession, forgetLocal, leaveSession, loadSession, logout, needsSetup, setStayUnlocked, unlock } from "./auth/session";
export { acceptInvite, inviteEmail, type PendingKey, setup, ssoSignup, type StepNeeds } from "./auth/signup";
export { CodeExpired, codeProblem, type CodeStep, login, methods, passwordProof, pendingToken } from "./auth/signin";
export { changePassword, deleteAccount, KEY_NOT_KEPT, PASSWORD_CHANGE_ENDED, rotateRecoveryKey } from "./auth/account";
export { recoverChallenge, recoverFinish, recoverStart, RECOVERY_ENDED, type RecoveryHandle, recoveryProblem } from "./auth/recovery";
export { finishSigninPasskey, loginWithPasskey, makeSigninPasskey, preparePasskeySignIn, preparePasskeyUnlock, unlockWithPasskey } from "./auth/passkey";
