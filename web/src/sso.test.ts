import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as { method: string; path: string; body: any }[]);
const answers = vi.hoisted(() => ({ next: null as any }));
vi.mock("./api", async () => {
  const real = await vi.importActual<typeof import("./api")>("./api");
  return {
    ApiError: real.ApiError,
    api: async (method: string, path: string, body: any) => {
      calls.push({ method, path, body });
      const a = answers.next;
      if (a instanceof Error) throw a;
      return a;
    },
  };
});

import * as sso from "./sso";
import { ApiError } from "./api";

beforeEach(() => { calls.length = 0; answers.next = null; });

describe("where the round trip ends", () => {
  it("reads done, linked and the error codes", () => {
    expect(sso.parseReturn("#done")).toEqual({ t: "done" });
    expect(sso.parseReturn("#linked")).toEqual({ t: "linked" });
    expect(sso.parseReturn("#error=not_allowed")).toEqual({ t: "error", code: "not_allowed" });
    expect(sso.parseReturn("error=expired")).toEqual({ t: "error", code: "expired" });
  });
  it("sends an app's round trip on to the app's fixed address only", () => {
    const s = "0123456789abcdef0123456789abcdef", c = "A".repeat(43);
    expect(sso.parseReturn(`#to=android&s=${s}&c=${c}`)).toEqual({ t: "app", to: `cipherfilm://sso#s=${s}&c=${c}`, code: c });
    expect(sso.parseReturn(`#to=android-test&s=${s}&error=not_allowed`)).toEqual({ t: "app", to: `cipherfilm-test://sso#s=${s}&error=not_allowed`, error: "not_allowed" });
    for (const h of [`#to=evil&s=${s}&c=${c}`, `#to=android&s=short&c=${c}`, `#to=android&s=${s}&c=${c}&x=1`, `#to=android&s=${s}`,
      `#to=https://x.org&s=${s}&c=${c}`, `#to=android&s=${s}&c=a/b${c}`]) expect(sso.parseReturn(h), h).toEqual({ t: "none" });
  });

  it("anything else is nothing", () => {
    for (const h of ["", "#", "#done=1", "#error=", "#error=<b>", "#error=Expired", "#token=abc", "#linkedx"]) expect(sso.parseReturn(h), h).toEqual({ t: "none" });
  });

  it("each known code has its own sentence, an unknown one the general one", () => {
    const codes = ["expired", "cancelled", "failed", "disabled", "busy", "not_allowed", "unverified_email", "no_account", "linked_elsewhere", "setup"];
    const texts = codes.map(sso.errorMessage);
    for (const t of texts) expect(t).not.toBe(sso.GENERIC_ERROR);
    expect(new Set(texts).size).toBe(codes.length);
    expect(sso.errorMessage("something_new")).toBe(sso.GENERIC_ERROR);
    expect(sso.errorMessage("toString")).toBe(sso.GENERIC_ERROR); // not a property of every object
  });

  it("offers trying again only where it can help", () => {
    expect(sso.retryable("expired")).toBe(true);
    expect(sso.retryable("not_allowed")).toBe(false);
    expect(sso.retryable("no_account")).toBe(false);
  });

  it("the button names the identity provider, or single sign-on", () => {
    expect(sso.buttonLabel("Company login")).toBe("Sign in with Company login");
    expect(sso.buttonLabel("")).toBe("Sign in with single sign-on");
    expect(sso.buttonLabel(undefined)).toBe("Sign in with single sign-on");
  });
});

describe("refusals of the claim and the password step", () => {
  it("ended, linked elsewhere, too many, and the rest as it is", () => {
    expect(sso.claimProblem(new ApiError(401, "x", { code: "sso_expired" }))).toBeInstanceOf(sso.SsoEnded);
    expect((sso.claimProblem(new ApiError(409, "x", { code: "sso_linked_elsewhere" })) as Error).message).toBe(sso.LINKED_ELSEWHERE);
    expect((sso.claimProblem(new ApiError(429, "x")) as Error).message).toBe(sso.TOO_MANY);
    const wrong = new ApiError(401, "Wrong e-mail or password.");
    expect(sso.claimProblem(wrong)).toBe(wrong);
  });

  it("a claim that answers nonsense is refused", async () => {
    answers.next = { token: "", kind: "signin", email: "a@x.org" };
    await expect(sso.claim()).rejects.toThrow(sso.GENERIC_ERROR);
    answers.next = { token: "t", kind: "admin", email: "a@x.org" };
    await expect(sso.claim()).rejects.toThrow(sso.GENERIC_ERROR);
    answers.next = new ApiError(429, "Too many attempts, try later.");
    await expect(sso.claim()).rejects.toThrow(sso.TOO_MANY);
  });
});

describe("Account", () => {
  it("links with the proof and goes only to this server's start address", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    answers.next = { url: "/api/auth/sso/start?link=L" };
    await sso.link({ current_auth: "a", code: "123456" });
    expect(calls[0]).toEqual({ method: "POST", path: "/api/me/sso/link", body: { current_auth: "a", code: "123456" } });
    expect(assign).toHaveBeenCalledWith("/api/auth/sso/start?link=L");
    answers.next = { url: "https://elsewhere.example/" };
    await expect(sso.link({ current_auth: "a" })).rejects.toThrow();
    expect(assign).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("unlinking in required mode says only an administrator can", async () => {
    answers.next = new ApiError(403, "x", { code: "sso_required" });
    await expect(sso.unlink({ current_auth: "a" })).rejects.toThrow(/only an administrator/);
  });
});

const view = (locked: sso.SsoAdminView["locked"] = {}, secret_set = false): sso.SsoAdminView => {
  const settings: sso.SsoSettings = {
    enabled: true, issuer: "https://idp.example", client_id: "cf", scopes: ["openid", "email", "profile"], display_name: "Company login",
    groups_claim: "groups", allowed_groups: ["Family Members"], admin_groups: [], signup: false, mode: "optional", second_step: false,
  };
  return { settings, stored: settings, locked: { client_secret: false, ...locked }, secret_set, redirect_uris: ["https://h/api/auth/sso/callback"], linked_accounts: 0, active: true };
};

describe("the admin form", () => {
  it("splits groups on commas only and scopes on commas or spaces", () => {
    expect(sso.splitGroups("Family Members, admins,, Family Members ,")).toEqual(["Family Members", "admins"]);
    expect(sso.splitScopes("openid email,profile  groups,")).toEqual(["openid", "email", "profile", "groups"]);
    expect(sso.splitGroups("  ")).toEqual([]);
  });

  it("round-trips the settings and builds the whole PUT body", () => {
    const v = view();
    const f = sso.formOf(v);
    expect(f.allowed_groups).toBe("Family Members");
    expect(f.scopes).toBe("openid, email, profile");
    f.allowed_groups = "Family Members, Friends of us";
    f.scopes = "openid email";
    f.issuer = "  https://other.example  ";
    const b = sso.putBody(v, f);
    expect(b.settings).toEqual({ ...v.settings, issuer: "https://other.example", allowed_groups: ["Family Members", "Friends of us"], scopes: ["openid", "email"] });
    expect(Object.keys(b.settings).sort()).toEqual([...sso.FIELDS].sort());
    expect("client_secret" in b).toBe(false); // empty keeps the secret set
    expect("clear_secret" in b).toBe(false);
  });

  it("keeps the values in force for fields set on the server", () => {
    const v = view({ issuer: true, mode: true, allowed_groups: true });
    const f = sso.formOf(v);
    f.issuer = "https://evil.example";
    f.mode = "required";
    f.allowed_groups = "";
    f.client_id = "changed";
    const b = sso.putBody(v, f);
    expect(b.settings.issuer).toBe("https://idp.example");
    expect(b.settings.mode).toBe("optional");
    expect(b.settings.allowed_groups).toEqual(["Family Members"]);
    expect(b.settings.client_id).toBe("changed");
  });

  it("sends a typed secret, or the wish to remove it, never a locked one", () => {
    const f = sso.formOf(view({}, true));
    expect(sso.putBody(view({}, true), { ...f, client_secret: " s3cret " }).client_secret).toBe("s3cret");
    expect(sso.putBody(view({}, true), { ...f, client_secret: "x", clear_secret: true })).toMatchObject({ clear_secret: true });
    expect("client_secret" in sso.putBody(view({}, true), { ...f, client_secret: "x", clear_secret: true })).toBe(false);
    const locked = sso.putBody(view({ client_secret: true }, true), { ...f, client_secret: "x", clear_secret: true });
    expect("client_secret" in locked || "clear_secret" in locked).toBe(false);
  });

  it("warns of open sign-up, the second step, and required mode", () => {
    const v = view();
    const f = sso.formOf(v);
    expect(sso.warnings(v, f)).toEqual({ openSignup: false, secondStep: false, required: false });
    expect(sso.warnings(v, { ...f, signup: true, allowed_groups: " , " }).openSignup).toBe(true);
    expect(sso.warnings(v, { ...f, signup: true }).openSignup).toBe(false); // limited to the allowed groups
    expect(sso.warnings(v, { ...f, signup: true, allowed_groups: "", enabled: false }).openSignup).toBe(false);
    expect(sso.warnings(v, { ...f, second_step: true, mode: "required" })).toMatchObject({ secondStep: true, required: true });
  });

  it("saves with the proof in the same body", async () => {
    const v = view();
    answers.next = v;
    await sso.adminPut(sso.putBody(v, sso.formOf(v)), { current_auth: "a", code: "1" });
    expect(calls[0].method).toBe("PUT");
    expect(calls[0].path).toBe("/api/admin/sso");
    expect(calls[0].body).toMatchObject({ settings: v.settings, current_auth: "a", code: "1" });
  });

  it("tests the issuer typed, and removes a person's link", async () => {
    answers.next = { ok: true };
    await sso.adminTest(" https://idp.example ");
    expect(calls[0]).toEqual({ method: "POST", path: "/api/admin/sso/test", body: { issuer: "https://idp.example" } });
    await sso.adminUnlink("u/1");
    expect(calls[1]).toEqual({ method: "DELETE", path: "/api/admin/users/u%2F1/sso", body: undefined });
  });

  it("names the server's variable for a locked field", () => {
    expect(sso.envName("issuer")).toBe("SSO_ISSUER");
    expect((sso.saveProblem(new ApiError(400, "x", { code: "locked", field: "client_id" })) as Error).message).toMatch(/SSO_CLIENT_ID/);
    const invalid = new ApiError(400, "Issuer: must be https.", { code: "invalid" });
    expect(sso.saveProblem(invalid)).toBe(invalid);
  });
});

describe("the /sso address", () => {
  const main = import.meta.glob<string>("./main.tsx", { query: "?raw", import: "default", eager: true })["./main.tsx"];
  it("is read once and cleared from the address", () => {
    const branch = main.slice(main.indexOf('if (path === "/sso")'), main.indexOf("loadSession()"));
    expect(branch).toContain("parseReturn(location.hash)");
    expect(branch).toContain('history.replaceState(null, "", "/sso")');
  });
});

describe("an Android app's result on the /sso page", () => {
  const ui = import.meta.glob<string>("./ssoui.tsx", { query: "?raw", import: "default", eager: true })["./ssoui.tsx"];
  const toApp = ui.slice(ui.indexOf("function SsoToApp"), ui.indexOf("const back = (nav: Nav"));

  it("asks which account it is, and drops it on the server when the person cancels", async () => {
    answers.next = { kind: "signup", email: "a@x.org", display_name: "Company login" };
    expect(await sso.appCheck("C".repeat(43))).toMatchObject({ email: "a@x.org" });
    expect(calls[0]).toEqual({ method: "POST", path: "/api/auth/sso/app/check", body: { code: "C".repeat(43) } });
    answers.next = new ApiError(401, "expired", { code: "sso_expired" });
    await expect(sso.appCheck("C".repeat(43))).rejects.toBeInstanceOf(sso.SsoEnded);
    answers.next = { kind: "other", email: "a@x.org" };
    await expect(sso.appCheck("C".repeat(43))).rejects.toThrow();
    answers.next = { ok: true };
    await sso.appCancel("C".repeat(43));
    expect(calls[calls.length - 1]).toEqual({ method: "POST", path: "/api/auth/sso/app/cancel", body: { code: "C".repeat(43) } });
  });

  it("goes to the app only on a tap after the question, never by itself", () => {
    expect(toApp).not.toMatch(/location\.(href|assign|replace)/);
    expect(toApp).not.toMatch(/setTimeout|setInterval/);
    expect(toApp).toContain("Only continue if you just started signing in from the Cipherfilm app on this phone.");
    expect(toApp).toContain("sso.appCheck(code)");
    expect(toApp).toContain("sso.appCancel(code)");
    // the one link to the app's address with the code is the Continue button, shown after the check
    const ask = toApp.slice(toApp.indexOf("if (!who)"));
    expect(ask).toContain('<a class="btn" href={ret.to} onClick={() => setState("gone")}>Continue</a>');
  });
});
