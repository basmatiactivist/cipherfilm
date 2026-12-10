import { BrowserContext, Browser, CDPSession, expect, Page, test } from "@playwright/test";
import { pw } from "./creds";
import { openMenuItem } from "./nav";

// Passkey unlock on the web (server/passkeyunlock.go, docs/CRYPTO.md): a passkey whose provider has the PRF extension
// signs in and unlocks with no e-mail and no password. Chromium's virtual authenticator with hasPrf stands in for a
// password manager that has it; one without stays a second step only. Its own account.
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

async function twoStep(page: Page) {
  await openMenuItem(page, "Account");
  await page.getByText("Two-step sign-in", { exact: true }).click();
}

let credentials: unknown[] = [];
// Chromium's credential export leaves out the PRF secret, so the passkey that unlocks stays in judy's own tab (its
// virtual authenticator), signed out between steps; a copy in another browser is a passkey without the extension.
let judy: { ctx: BrowserContext; page: Page };

async function signOut(page: Page) {
  await openMenuItem(page, "Sign out");
  await expect(page.getByRole("button", { name: "Use a passkey", exact: true })).toBeVisible({ timeout: 30_000 });
}

test.describe.serial("passkey unlock", () => {
  test.setTimeout(180_000);

  test("judy adds a passkey and lets it unlock", async ({ browser }) => {
    const a = await newPage(browser);
    await a.page.goto("/");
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

    await twoStep(page);
    await page.getByRole("button", { name: "Use a passkey…" }).click();
    await page.getByLabel("Name").fill("Unlock key");
    await page.getByLabel("Your password").fill(JUDY_PW);
    await page.getByRole("button", { name: "Continue" }).click();
    const list = page.getByRole("list", { name: "Recovery codes" });
    await expect(list.locator("li")).toHaveCount(10, { timeout: 30_000 });
    await page.getByLabel(/I've saved these codes/).check();
    await page.getByRole("button", { name: "Done" }).click();

    // the unlock: what it means, the password, then the passkey
    await page.locator(".passkeys li").getByRole("button", { name: "Unlock with it…" }).click();
    await expect(page.getByText(/Anyone who can use this passkey can open your photos/)).toBeVisible();
    await page.getByLabel("Your password").fill(JUDY_PW);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Use the passkey" }).click();
    await expect(page.locator(".passkeys li")).toContainText("without your password", { timeout: 30_000 });

    const { credentials: made } = await auth.cdp.send("WebAuthn.getCredentials", { authenticatorId: auth.id });
    expect(made.length).toBe(1);
    credentials = made;
    judy = { ctx, page };
  });

  test("signed out, the passkey alone signs in and unlocks", async () => {
    const { page } = judy;
    await signOut(page);
    await page.getByRole("button", { name: "Use a passkey", exact: true }).click();
    await library(page);
    // the photos open: the library key came from the passkey, the password was never typed
    await openMenuItem(page, "Account");
    await expect(page.getByText(JUDY).first()).toBeVisible();
  });

  test("a passkey without the PRF extension stays a second step only", async ({ browser }) => {
    const { ctx, page } = await newPage(browser);
    const auth = await authenticator(ctx, page, false);
    for (const c of credentials) await auth.cdp.send("WebAuthn.addCredential", { authenticatorId: auth.id, credential: c as never });
    await page.goto("/");
    await page.getByRole("button", { name: "Use a passkey", exact: true }).click();
    await expect(page.getByText(/can't unlock your library/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Timeline" })).toHaveCount(0);
    await ctx.close();
  });

  test("stopping the unlock: the passkey is a second step again", async () => {
    const { ctx, page } = judy;
    await twoStep(page);
    await page.locator(".passkeys li").getByRole("button", { name: "Stop unlocking" }).click();
    await expect(page.locator(".passkeys li").getByRole("button", { name: "Unlock with it…" })).toBeVisible({ timeout: 30_000 });
    await signOut(page);
    await page.getByRole("button", { name: "Use a passkey", exact: true }).click();
    await expect(page.getByText(/only confirms a sign-in with your password/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Timeline" })).toHaveCount(0);
    await ctx.close();
  });
});
