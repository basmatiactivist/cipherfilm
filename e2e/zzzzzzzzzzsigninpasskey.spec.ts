import { BrowserContext, Browser, CDPSession, expect, Page, test } from "@playwright/test";
import { pw } from "./creds";
import { openMenuItem } from "./nav";

// Sign-in passkeys on the web (server/signinpasskeys.go, docs/CRYPTO.md): a passkey added under Account › Passkeys for signing in,
// whose provider has the PRF extension, signs in and unlocks with no e-mail and no password. Chromium's virtual
// authenticator with hasPrf stands in for a password manager that has it; one without can't be added or used. Its own
// account. Screenshots of the sign-in page and the settings go to test-results/screens/.
const ADMIN = "admin@example.org";
const ADMIN_PW = pw("admin");
const JUDY = "judy@example.org";
const JUDY_PW = pw("judy");

test.skip(({ browserName }) => browserName !== "chromium", "the virtual authenticator is Chromium's");

interface Authn { cdp: CDPSession; id: string }

async function authenticator(ctx: BrowserContext, page: Page, prf = true): Promise<Authn> {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true, hasPrf: prf } as never,
  });
  return { cdp, id: authenticatorId };
}

async function newPage(browser: Browser) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { ctx, page };
}

const library = (page: Page) => expect(page.getByRole("button", { name: "Timeline" })).toBeVisible({ timeout: 30_000 });

async function signinPasskeys(page: Page) {
  await openMenuItem(page, "Account");
  await page.locator("details.acc > summary").filter({ hasText: /^Passkeys/ }).click();
}

/** Add a passkey…, for signing in (the question what it is for comes first). */
async function addForSignIn(page: Page) {
  await page.getByRole("button", { name: "Add a passkey…" }).click();
  await page.getByLabel(/^Signing in/).check();
  await page.getByRole("button", { name: "Continue" }).click();
}

const SIGN_IN = { name: "Sign in with passkey", exact: true };
const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/screens/${name}.png` });
const shotPanel = (page: Page, name: string) =>
  page.locator("details.acc", { has: page.locator("summary").filter({ hasText: /^Passkeys/ }) }).first().screenshot({ path: `test-results/screens/${name}.png` });

let credentials: unknown[] = [];
// Chromium's credential export leaves out the PRF secret, so the passkey that unlocks stays in judy's own tab (its
// virtual authenticator), signed out between steps; a copy in another browser is a passkey without the extension.
let judy: { ctx: BrowserContext; page: Page };

async function signOut(page: Page) {
  await openMenuItem(page, "Sign out");
  await expect(page.getByRole("button", SIGN_IN)).toBeVisible({ timeout: 30_000 });
}

test.describe.serial("sign-in passkeys", () => {
  test.setTimeout(180_000);

  test("judy adds a sign-in passkey, apart from two-step sign-in", async ({ browser }) => {
    const a = await newPage(browser);
    await a.page.goto("/");
    await shot(a.page, "signin");
    await a.page.getByLabel("E-mail").fill(ADMIN);
    await a.page.getByLabel("Password").fill(ADMIN_PW);
    await a.page.getByRole("button", { name: "Sign in", exact: true }).click();
    await library(a.page);
    await openMenuItem(a.page, "Admin");
    await a.page.getByLabel("Their e-mail").fill(JUDY);
    await a.page.getByRole("button", { name: "Create invite link" }).click();
    const link = await a.page.getByLabel("Invite link").inputValue();
    await a.ctx.close();

    const { ctx, page } = await newPage(browser);
    const auth = await authenticator(ctx, page);
    await page.goto(link);
    await page.getByLabel("Password", { exact: true }).fill(JUDY_PW);
    await page.getByLabel("Repeat password").fill(JUDY_PW);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByLabel(/I've saved my recovery key/).check({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue" }).click();
    await library(page);

    // what it means, a name, the password; the passkey is made, then confirmed on a second tap
    await signinPasskeys(page);
    await shotPanel(page, "settings-empty");
    await addForSignIn(page);
    await expect(page.getByText(/Anyone who can use this passkey can open your photos/)).toBeVisible();
    await page.getByLabel("Name").fill("Laptop");
    await page.getByLabel("Your password").fill(JUDY_PW);
    await shotPanel(page, "settings-add");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Confirm with the passkey" }).click();
    await expect(page.locator(".passkeys li")).toContainText("Laptop", { timeout: 30_000 });
    await shotPanel(page, "settings-one");

    // it is not a second step: the list says what it is for, and two-step sign-in stays off
    await expect(page.locator(".passkeys li")).toContainText("Signs in without the password");
    await expect(page.locator(".passkeys li").getByRole("button", { name: "Also as a second step…" })).toBeVisible();
    await expect(page.locator("details.acc > summary").filter({ hasText: /^Two-step sign-in/ })).toContainText("Off");

    const { credentials: made } = await auth.cdp.send("WebAuthn.getCredentials", { authenticatorId: auth.id });
    expect(made.length).toBe(1);
    credentials = made;
    judy = { ctx, page };
  });

  test("signed out, the passkey alone signs in and unlocks", async () => {
    const { page } = judy;
    await signOut(page);
    await page.getByRole("button", SIGN_IN).click();
    await library(page);
    // the photos open: the library key came from the passkey, the password was never typed
    await openMenuItem(page, "Account");
    await expect(page.getByText(JUDY).first()).toBeVisible();
  });

  test("locked, the passkey unlocks again", async () => {
    const { page } = judy;
    await openMenuItem(page, "Lock");
    await expect(page.getByRole("heading", { name: "Unlock your library" })).toBeVisible();
    const button = page.getByRole("button", { name: "Unlock with passkey" });
    await expect(button).toBeVisible({ timeout: 30_000 });
    await shot(page, "unlock");
    const size = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "unlock-mobile");
    if (size) await page.setViewportSize(size);
    await button.click();
    await library(page);
  });

  test("a passkey without the PRF extension can't be added nor sign in", async ({ browser }) => {
    const { ctx, page } = await newPage(browser);
    const auth = await authenticator(ctx, page, false);
    for (const c of credentials) await auth.cdp.send("WebAuthn.addCredential", { authenticatorId: auth.id, credential: c as never });
    await page.goto("/");
    await page.getByRole("button", SIGN_IN).click();
    await expect(page.getByText(/can't sign in on its own/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Timeline" })).toHaveCount(0);
    // signed in with the password, adding a new one with this provider stops before anything is stored (the copy of
    // judy's passkey goes first: the browser refuses to make one where an added one is)
    await auth.cdp.send("WebAuthn.clearCredentials", { authenticatorId: auth.id });
    await page.getByLabel("E-mail").fill(JUDY);
    await page.getByLabel("Password").fill(JUDY_PW);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await library(page);
    await signinPasskeys(page);
    await addForSignIn(page);
    await page.getByLabel("Name").fill("Old manager");
    await page.getByLabel("Your password").fill(JUDY_PW);
    await page.getByRole("button", { name: "Continue" }).click();
    const confirm = page.getByRole("button", { name: "Confirm with the passkey" });
    const refused = page.getByText(/can't sign in on its own/);
    await expect(confirm.or(refused)).toBeVisible({ timeout: 30_000 });
    if (await confirm.isVisible()) await confirm.click(); // a provider that doesn't say at creation is caught at the answer
    await expect(refused).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator(".passkeys li")).toHaveCount(1);
    await ctx.close();
  });

  test("removed, the passkey signs in no more", async () => {
    const { ctx, page } = judy;
    await signinPasskeys(page);
    await page.locator(".passkeys li").getByRole("button", { name: "Remove…" }).click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.locator(".passkeys li")).toHaveCount(0, { timeout: 30_000 });
    await signOut(page);
    await page.getByRole("button", SIGN_IN).click();
    await expect(page.getByText(/wasn't accepted/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Timeline" })).toHaveCount(0);
    await ctx.close();
  });
});
