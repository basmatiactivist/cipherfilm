// The account's passkeys as both apps list them (web/src/passkeys.ts, mobile/src/passkeys.ts: @shared/passkeyList):
// the server's two lists, sign-in passkeys (server/signinpasskeys.go) and second steps of two-step sign-in, shown as one.

/** A second step of two-step sign-in. cred_id: the credential id (base64url), from a server of 2.18 on; one passkey for
 *  both uses has the same one in both lists. */
export interface Passkey { id: string; cred_id?: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number }

export interface SigninPasskey { id: string; cred_id?: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number }

/** A passkey as the person sees it: what it is used for, signing in (`signin`), as a second step (`step`) or both. The
 *  server keeps the two lists apart; one passkey for both is in both, with the same credential id. Without that id (a
 *  server before 2.18) nothing is matched, so each is shown with its one use. */
export interface AccountPasskey { key: string; name: string; rp_id: string; here: boolean; created_at: number; last_used_at: number; signin?: SigninPasskey; step?: Passkey }

export function mergePasskeys(signin: SigninPasskey[], steps: Passkey[]): AccountPasskey[] {
  const byCred = new Map<string, Passkey>();
  for (const k of steps) if (k.cred_id) byCred.set(k.cred_id, k);
  const out: AccountPasskey[] = [];
  const taken = new Set<string>();
  for (const k of signin) {
    const step = k.cred_id ? byCred.get(k.cred_id) : undefined;
    if (step) taken.add(step.id);
    out.push({ key: "s:" + k.id, name: k.name, rp_id: k.rp_id, here: k.here, created_at: Math.min(k.created_at, step?.created_at ?? k.created_at),
      last_used_at: Math.max(k.last_used_at, step?.last_used_at ?? 0), signin: k, step });
  }
  for (const k of steps) if (!taken.has(k.id)) out.push({ key: "t:" + k.id, name: k.name, rp_id: k.rp_id, here: k.here, created_at: k.created_at, last_used_at: k.last_used_at, step: k });
  return out.sort((a, b) => a.created_at - b.created_at || a.key.localeCompare(b.key));
}

/** What a passkey is used for; each app says it in its own words (passkeyUse). */
export const passkeyUses = (k: Pick<AccountPasskey, "signin" | "step">): "both" | "signin" | "step" =>
  (k.signin && k.step ? "both" : k.signin ? "signin" : "step");
