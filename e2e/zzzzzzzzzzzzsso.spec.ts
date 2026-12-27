import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, IncomingMessage, Server } from "node:http";
import { Browser, expect, Page, test } from "@playwright/test";
import { pw } from "./creds";
import { openMenuItem } from "./nav";

// Single sign-on (docs/SSO.md) against a tiny OpenID Connect provider run here, in the Playwright container, at
// http://playwright:9400: the app container reaches it by the compose service name, the browser by its own. http only
// works because compose.e2e.yaml sets SSO_ALLOW_HTTP=1 (a dotless test host). The provider signs everyone in at once as
// DORA (no sign-in page): it checks the client, the redirect address and PKCE, and signs ID tokens with RS256.
// The admin sets it up in Admin › Sign-in with SSO; dora signs up through it (a password and a recovery key, as with an
// invite), signs in again (single sign-on, then the password), and the admin turns it off again for the later specs.
const ADMIN = "admin@example.org";
const ADMIN_PW = pw("admin");
const DORA = "dora@example.org";
const DORA_PW = pw("dora");
const PORT = 9400;
const ISSUER = `http://playwright:${PORT}`;
const CLIENT_ID = "cipherfilm-e2e";
const CLIENT_SECRET = "e2e-" + randomBytes(12).toString("base64url");

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, string>), kid: "e2e-1", use: "sig", alg: "RS256" };
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function idToken(claims: Record<string, unknown>): string {
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid }));
  const body = b64u(JSON.stringify(claims));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
  return `${head}.${body}.${b64u(sig)}`;
}

const codes = new Map<string, { nonce: string; challenge: string; redirect: string }>();
const readBody = (req: IncomingMessage) => new Promise<string>((res) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => res(s)); });

let idp: Server;

test.beforeAll(async () => {
  idp = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", ISSUER);
    const json = (code: number, v: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    if (u.pathname === "/.well-known/openid-configuration") {
      return json(200, { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`, id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"] });
    }
    if (u.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (u.pathname === "/authorize") {
      const q = u.searchParams;
      if (q.get("client_id") !== CLIENT_ID || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return json(400, { error: "invalid_request" });
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { nonce: q.get("nonce") ?? "", challenge: q.get("code_challenge") ?? "", redirect: q.get("redirect_uri") ?? "" });
      const back = new URL(q.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") ?? "");
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const f = new URLSearchParams(await readBody(req));
      const basic = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().split(":").map(decodeURIComponent);
      const [id, secret] = basic.length === 2 ? basic : [f.get("client_id"), f.get("client_secret")];
      const c = codes.get(f.get("code") ?? "");
      codes.delete(f.get("code") ?? "");
      const verifier = f.get("code_verifier") ?? "";
      if (!c || id !== CLIENT_ID || secret !== CLIENT_SECRET || f.get("redirect_uri") !== c.redirect ||
        createHash("sha256").update(verifier).digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant" });
      const now = Math.floor(Date.now() / 1000);
      return json(200, { access_token: "e2e-at", token_type: "Bearer", expires_in: 300, id_token: idToken({ iss: ISSUER, aud: CLIENT_ID,
        sub: "e2e-dora", email: DORA, email_verified: true, groups: ["photos"], iat: now, exp: now + 300, nonce: c.nonce }) });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => idp.listen(PORT, "0.0.0.0", () => r()));
});

test.afterAll(async () => { await new Promise((r) => idp?.close(r)); });

async function newPage(browser: Browser) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { ctx, page };
}
const library = (page: Page) => expect(page.getByRole("button", { name: "Timeline" })).toBeVisible({ timeout: 30_000 });

async function signInAdmin(page: Page) {
  await page.goto("/");
  await page.getByLabel("E-mail").fill(ADMIN);
  await page.getByLabel("Password").fill(ADMIN_PW);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await library(page);
  await openMenuItem(page, "Admin");
  await page.getByRole("button", { name: "Sign-in with SSO" }).click();
}

async function saveWithPassword(page: Page) {
  await page.getByRole("button", { name: "Save…" }).click();
  await page.getByLabel("Your password").fill(ADMIN_PW);
  await page.getByRole("button", { name: "Save settings" }).click();
}

test.describe.serial("single sign-on", () => {
  test.setTimeout(180_000);

  test("the admin sets it up", async ({ browser }) => {
    const { ctx, page } = await newPage(browser);
    await signInAdmin(page);
    await expect(page.getByLabel("Redirect address").first()).toHaveValue(/\/api\/auth\/sso\/callback$/);
    await page.getByLabel("Issuer").fill(ISSUER);
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText(`${ISSUER}/authorize`)).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Client ID").fill(CLIENT_ID);
    await page.getByLabel("Client secret").fill(CLIENT_SECRET);
    await page.getByLabel("Name on the button").fill("Test login");
    await page.getByLabel("Allowed groups").fill("photos");
    await page.getByLabel("Turn on single sign-on").check();
    await page.getByLabel("People without an account can create one").check();
    await saveWithPassword(page);
    // the secret is not shown again
    await expect(page.getByText("A secret is set")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel("Client secret")).toHaveValue("");
    await openMenuItem(page, "Sign out");
    await ctx.close();
  });

  test("dora creates an account through it", async ({ browser }) => {
    const { ctx, page } = await newPage(browser);
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with Test login" }).click();
    await expect(page.getByText(`Create your account for ${DORA}`)).toBeVisible({ timeout: 30_000 });
    await page.getByLabel("Password", { exact: true }).fill(DORA_PW);
    await page.getByLabel("Repeat password").fill(DORA_PW);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByLabel(/I've saved my recovery key/).check({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue" }).click();
    await library(page);
    await openMenuItem(page, "Sign out");
    await expect(page.getByLabel("E-mail")).toBeVisible();
    await ctx.close();
  });

  test("dora signs in again: the identity provider, then the password", async ({ browser }) => {
    const { ctx, page } = await newPage(browser);
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with Test login" }).click();
    await expect(page.getByLabel("E-mail")).toHaveValue(DORA, { timeout: 30_000 });
    await page.getByLabel("Password").fill("not-" + DORA_PW);
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByLabel("Password").fill(DORA_PW);
    await page.getByRole("button", { name: "Unlock" }).click();
    await library(page);
    await openMenuItem(page, "Sign out");
    await ctx.close();
  });

  test("the admin turns it off again", async ({ browser }) => {
    const { ctx, page } = await newPage(browser);
    await signInAdmin(page);
    await page.getByLabel("Turn on single sign-on").uncheck();
    await saveWithPassword(page);
    await openMenuItem(page, "Sign out");
    await expect(page.getByRole("button", { name: "Sign in with Test login" })).toHaveCount(0);
    await ctx.close();
  });
});
