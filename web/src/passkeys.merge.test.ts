import { describe, expect, it } from "vitest";
import { passkeyUse } from "./passkeys";

// Account › Passkeys (the list itself: shared/passkeyList.test.ts): each use in the list's words, and, read from the
// source, each use added and removed with the proof it needs.
describe("passkeyUse", () => {
  it("says what each passkey is used for", () => {
    const k = { id: "k", name: "Key", rp_id: "photos.example", here: true, created_at: 1, last_used_at: 0 };
    expect([{ signin: k, step: k }, { step: k }, { signin: k }].map(passkeyUse)).toEqual(["Signs in, and is a second step", "Second step after the password", "Signs in without the password"]);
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
