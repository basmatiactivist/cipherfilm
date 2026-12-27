import { BrowserContext, Page } from "@playwright/test";

/** Account, Admin and Sign out live in the avatar menu at the top right. */
export async function openMenuItem(page: Page, name: "Account" | "Admin" | "Sign out") {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name }).click();
}

/** "Stay unlocked when this tab reloads" is off unless chosen under Account (web/src/keep.ts); the specs that reload a
 *  signed-in tab to check something else switch it on for their browser before the page first loads. */
export async function stayUnlockedOnReload(ctx: BrowserContext) {
  await ctx.addInitScript(() => { try { localStorage.setItem("cf-keep-reload", "1"); } catch { /* not this origin yet */ } });
}
