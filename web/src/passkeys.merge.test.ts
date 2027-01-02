import { describe, expect, it } from "vitest";
import { mergePasskeys, passkeyUse, type Passkey, type SigninPasskey } from "./passkeys";

// Account › Passkeys: one list of the two the server keeps (sign-in passkeys, second steps), one passkey for both shown
// once with both uses; and, read from the source, each use added and removed with the proof it needs.
const k = (id: string, cred: string | undefined, created: number, extra: Partial<Passkey> = {}): Passkey =>
  ({ id, ...(cred ? { cred_id: cred } : {}), name: "Key " + id, rp_id: "photos.example", here: true, created_at: created, last_used_at: 0, ...extra });

describe("mergePasskeys", () => {
  it("shows a passkey in both lists once, with both uses", () => {
    const signin: SigninPasskey[] = [k("s1", "C1", 10, { last_used_at: 50 }), k("s2", "C2", 30)];
    const steps: Passkey[] = [k("t1", "C1", 11, { last_used_at: 70 }), k("t2", "C3", 20)];
    const l = mergePasskeys(signin, steps);
    expect(l.map((x) => [x.key, x.signin?.id, x.step?.id])).toEqual([["s:s1", "s1", "t1"], ["t:t2", undefined, "t2"], ["s:s2", "s2", undefined]]);
    expect(l[0].created_at).toBe(10);
    expect(l[0].last_used_at).toBe(70);
    expect(l.map(passkeyUse)).toEqual(["Signs in, and is a second step", "Second step after the password", "Signs in without the password"]);
  });

  it("matches nothing without the credential id (a server before 2.18), never by name", () => {
    const l = mergePasskeys([k("s1", undefined, 10)], [{ ...k("t1", undefined, 10), name: "Key s1" }]);
    expect(l).toHaveLength(2);
    expect(l.every((x) => !(x.signin && x.step))).toBe(true);
  });

  it("doesn't match another account's or a different passkey's id", () => {
    expect(mergePasskeys([k("s1", "C1", 1)], [k("t1", "C2", 1)])).toHaveLength(2);
    expect(mergePasskeys([], [])).toEqual([]);
  });
});

const files = import.meta.glob<string>(["./screens/*.tsx", "./auth/passkey.ts"], { query: "?raw", import: "default", eager: true });
// the passkey panels are in screens/security.tsx; every screen is read for what must not be anywhere
const screens = files["./screens/security.tsx"];
const allScreens = Object.entries(files).filter(([f]) => f.startsWith("./screens/")).map(([, t]) => t).join("\n");
const panel = screens.slice(screens.indexOf("function PasskeysPanel("), screens.indexOf("function RenamePasskey("));

describe("Account › Passkeys", () => {
  it("is one panel: no separate sign-in passkey panel, no passkey list under two-step sign-in", () => {
    expect(allScreens).not.toContain("SigninPasskeysPanel");
    expect(allScreens).not.toContain('title="Sign in with passkey"');
    const twoStep = screens.slice(screens.indexOf("function TwoFactorPanel("), screens.indexOf("function useSecondStep("));
    expect(twoStep).not.toContain("pk.remove(");
    expect(twoStep).not.toContain("<AddPasskey");
    expect(twoStep).toContain("Add or remove them under Passkeys.");
    expect(panel).toContain('title="Passkeys"');
    expect(panel).toContain("pk.mergePasskeys(a.passkeys, b.passkeys)");
  });

  it("asks what a new passkey is for, and keeps each kind's steps", () => {
    expect(panel).toContain("What is the passkey for?");
    for (const v of ['opt("step"', 'opt("signin"', 'opt("both"']) expect(panel).toContain(v);
    // a second step: the password (and the second step while on), then the browser makes it (AddPasskey, beginAdd)
    expect(panel).toContain('if (chosen && what === "step") return <AddPasskey second={p.on} passkey={p.hereSteps}');
    // signing in (or both): the sign-in flow with its PRF copy of the master key, both stored with second_step
    expect(panel).toContain('if (chosen) return <AddSigninPasskey both={what === "both"}');
    expect(screens).toContain("auth.finishSigninPasskey(made, !!p.both)");
    expect(screens).toContain("make(await pk.signinBegin(pr))");
    expect(files["./auth/passkey.ts"]).toContain("const wrapped = wrapForPasskey(s, me.user.email, made.credId, mem.masterKey, secret);");
  });

  it("adds and removes each use with the proof it needs", () => {
    // also a second step: the password and, while two-step sign-in is on, a second step (ProofForm)
    expect(panel).toMatch(/"asStep" in m && proof\(/);
    expect(panel).toContain("pk.signinAsSecondStep(m.asStep.signin!.id, p)");
    // a second step goes only with the password and a second step; a sign-in use with nothing (it only takes access away)
    expect(panel).toMatch(/"removeStep" in m && proof\(/);
    expect(panel).toContain("await pk.remove(m.removeStep.step!.id, p); if (m.all) await pk.signinRemove(m.removeStep.signin!.id);");
    expect(panel).toContain('<ProofForm intro={intro} submit={submit} danger={danger} second={on}');
    const signinOnly = screens.slice(screens.indexOf("function RemoveSignin("), screens.indexOf("type PasskeyFor"));
    expect(signinOnly).toContain("await pk.signinRemove(p.k.signin!.id)");
    // the last second step without an app: said that two-step sign-in turns off
    expect(panel).toContain("your only second step");
  });
});
