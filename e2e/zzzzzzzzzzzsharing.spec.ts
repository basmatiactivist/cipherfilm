import { expect, Page, test, Browser } from "@playwright/test";
import { pw } from "./creds";
import { openMenuItem } from "./nav";

// Shared albums between three accounts (docs/SHARING.md §13.5, flows 1 to 5): sam owns the album, tess and uma are
// members. Each step signs in in its own browser context, as a person on their own computer would.
const ADMIN = "admin@example.org";
const ADMIN_PW = pw("admin");
const SAM = "sam@example.org", TESS = "tess@example.org", UMA = "uma@example.org";
const PW: Record<string, string> = { [ADMIN]: ADMIN_PW, [SAM]: pw("sam"), [TESS]: pw("tess"), [UMA]: pw("uma") };
const ALBUM = "Summer";

async function newPage(browser: Browser) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { ctx, page };
}

async function signIn(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Password").fill(PW[email]);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Timeline" })).toBeVisible({ timeout: 30_000 });
}

/** An EXIF block with a GPS position (as zgtrips.spec.ts writes it, without the date). */
function gpsExif(lat: number, lon: number): Buffer {
  const t = Buffer.alloc(128);
  t.write("II", 0, "latin1"); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
  const entry = (at: number, tag: number, type: number, count: number, value: number) => { t.writeUInt16LE(tag, at); t.writeUInt16LE(type, at + 2); t.writeUInt32LE(count, at + 4); t.writeUInt32LE(value, at + 8); };
  t.writeUInt16LE(1, 8); entry(10, 0x8825, 4, 1, 26); t.writeUInt32LE(0, 22);
  t.writeUInt16LE(4, 26);
  entry(28, 1, 2, 2, 0); t.write(lat >= 0 ? "N" : "S", 36, "latin1");
  entry(40, 2, 5, 3, 80);
  entry(52, 3, 2, 2, 0); t.write(lon >= 0 ? "E" : "W", 60, "latin1");
  entry(64, 4, 5, 3, 104);
  t.writeUInt32LE(0, 76);
  const dms = (v: number, at: number) => {
    const a = Math.abs(v), d = Math.floor(a), m = Math.floor((a - d) * 60), s = Math.round(((a - d) * 60 - m) * 60 * 1000);
    [[d, 1], [m, 1], [s, 1000]].forEach(([n, q], i) => { t.writeUInt32LE(n, at + i * 8); t.writeUInt32LE(q, at + i * 8 + 4); });
  };
  dms(lat, 80); dms(lon, 104);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
  return Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
}

async function jpegs(page: Page, names: string[], place?: [number, number]) {
  const list: number[][] = await page.evaluate(async (n) => {
    const out: number[][] = [];
    for (let i = 0; i < n; i++) {
      const c = document.createElement("canvas");
      c.width = 160; c.height = 120;
      const g = c.getContext("2d")!;
      g.fillStyle = `hsl(${(i * 53) % 360} 60% 50%)`; g.fillRect(0, 0, 160, 120);
      const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), "image/jpeg", 0.9));
      out.push(Array.from(new Uint8Array(await blob.arrayBuffer())));
    }
    return out;
  }, names.length);
  return list.map((b, i) => {
    const j = Buffer.from(b);
    return { name: names[i], mimeType: "image/jpeg", buffer: place ? Buffer.concat([j.subarray(0, 2), gpsExif(place[0], place[1]), j.subarray(2)]) : j };
  });
}

async function upload(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  await page.getByRole("button", { name: "Timeline" }).click();
  await page.locator('input[type="file"]').first().setInputFiles(files);
  await expect(page.getByText(new RegExp(`${files.length} files? uploaded`))).toBeVisible({ timeout: 60_000 });
}

async function openShared(page: Page, name = ALBUM) {
  await page.getByRole("button", { name: "Albums", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(name) }).first().click();
  await expect(page.locator("h1.pagetitle")).toHaveText(name);
}

/** Opens the photo by its file name in the shared album's grid and reads its details. */
async function details(page: Page, name: string) {
  await page.getByRole("button", { name: new RegExp(name) }).first().click();
  await page.getByRole("button", { name: "Show info" }).click();
  return page.locator(".lightbox");
}

// Escape closes the info panel first, then the viewer
async function closeViewer(page: Page) {
  for (let i = 0; i < 3 && await page.locator("dialog.lightbox[open]").count(); i++) await page.keyboard.press("Escape");
  await expect(page.locator("dialog.lightbox[open]")).toHaveCount(0);
}

test.describe.serial("shared albums", () => {
  test("three people join; sam has two photos and an album", async ({ browser }) => {
    const a = await newPage(browser);
    await signIn(a.page, ADMIN);
    const links: Record<string, string> = {};
    for (const who of [SAM, TESS, UMA]) {
      await openMenuItem(a.page, "Admin");
      await a.page.getByLabel("Their e-mail").fill(who);
      const before = Object.values(links);
      await a.page.getByRole("button", { name: "Create invite link" }).click();
      // the field shows the new link once it is made (until then the one before)
      await expect.poll(async () => { const v = await a.page.getByLabel("Invite link").inputValue().catch(() => ""); return !!v && !before.includes(v); }).toBe(true);
      links[who] = await a.page.getByLabel("Invite link").inputValue();
    }
    await a.ctx.close();
    for (const who of [SAM, TESS, UMA]) {
      const { ctx, page } = await newPage(browser);
      await page.goto(links[who]);
      await page.getByLabel("Password", { exact: true }).fill(PW[who]);
      await page.getByLabel("Repeat password").fill(PW[who]);
      await page.getByRole("button", { name: "Create account" }).click();
      await page.getByLabel(/I've saved my recovery key/).check({ timeout: 30_000 });
      await page.getByRole("button", { name: "Continue" }).click();
      if (who === SAM) {
        await upload(page, await jpegs(page, ["sam-1.jpg", "sam-2.jpg"]));
        await page.getByRole("button", { name: "Albums", exact: true }).click();
        await page.getByLabel("New album name").fill(ALBUM);
        await page.getByRole("button", { name: "Create album" }).click();
        await page.getByRole("button", { name: "Timeline" }).click();
        await page.getByRole("button", { name: "Select", exact: true }).click();
        await page.getByRole("button", { name: "Select all" }).click();
        await page.getByRole("button", { name: "Add to album" }).click();
        await page.getByRole("button", { name: ALBUM }).click();
      }
      await ctx.close();
    }
  });

  test("flow 1: sam shares with tess, who compares the code and accepts, and adds two photos", async ({ browser }) => {
    const sam = await newPage(browser);
    await signIn(sam.page, SAM);
    await sam.page.getByRole("button", { name: "Albums", exact: true }).click();
    await sam.page.getByRole("button", { name: new RegExp(ALBUM) }).click();
    // one Share for the album: invite people or make a link; inviting shares the album first, after the places question
    await sam.page.getByRole("button", { name: "Share…" }).click();
    await sam.page.getByRole("dialog", { name: `Share “${ALBUM}”` }).getByRole("button", { name: "Invite people…" }).click();
    await sam.page.getByRole("dialog", { name: `Share “${ALBUM}”` }).getByRole("button", { name: "Share", exact: true }).click(); // the album's photos, places off
    // Sharing goes straight on to inviting: the album's Share dialog (people and links) opens with the e-mail field ready.
    await expect(sam.page.getByRole("dialog", { name: `Share “${ALBUM}”` }).getByLabel("Their e-mail")).toBeFocused({ timeout: 30_000 });
    await expect(sam.page.getByRole("dialog", { name: `Share “${ALBUM}”` }).getByRole("heading", { name: "Links" })).toBeVisible();
    for (const [who, role] of [[TESS, "View and add photos"], [UMA, "View"]] as const) {
      await sam.page.getByLabel("Their e-mail").fill(who);
      await sam.page.getByLabel("They can").selectOption({ label: role });
      await sam.page.getByRole("button", { name: "Next" }).click();
      await expect(sam.page.getByRole("button", { name: "Verify encryption first" })).toBeVisible();
      await sam.page.getByRole("button", { name: new RegExp(`^Invite ${who}`) }).click();
      await expect(sam.page.getByText(who).first()).toBeVisible();
    }
    const samCode = await sam.page.locator(".person", { hasText: TESS }).getByRole("button", { name: /^Verify encryption with/ }).click()
      .then(async () => (await sam.page.locator("p.safetynumber").innerText()).replace(/\s/g, ""));
    expect(samCode).toMatch(/^\d{60}$/);

    const tess = await newPage(browser);
    await signIn(tess.page, TESS);
    await tess.page.getByRole("button", { name: "Albums", exact: true }).click();
    const inv = tess.page.getByRole("region", { name: /invitation/i }).or(tess.page.locator(".invitations"));
    await expect(inv.getByText(`“${ALBUM}”`)).toBeVisible({ timeout: 30_000 });
    await inv.getByRole("button", { name: "Verify encryption" }).click();
    await expect(tess.page.locator("p.safetynumber")).toHaveText(samCode);
    await tess.page.getByRole("button", { name: "They match" }).click();
    await expect(tess.page.getByRole("heading", { name: "Verified in person" })).toBeVisible();
    await tess.page.getByRole("button", { name: "Done" }).click();
    await inv.getByRole("button", { name: "Accept" }).click();
    await expect(tess.page.locator("h1.pagetitle")).toHaveText(ALBUM);
    await expect(tess.page.locator(".tile")).toHaveCount(2, { timeout: 30_000 });

    await upload(tess.page, await jpegs(tess.page, ["tess-1.jpg", "tess-2.jpg"]));
    await openShared(tess.page);
    await tess.page.getByRole("button", { name: "Add from library" }).click();
    const dlg = tess.page.getByRole("dialog", { name: "Choose from your library" });
    await dlg.locator(".tile").nth(0).click();
    await dlg.locator(".tile").nth(1).click();
    await dlg.getByRole("button", { name: /^Next/ }).click();
    await tess.page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
    await expect(tess.page.locator(".tile")).toHaveCount(4, { timeout: 30_000 });

    await sam.page.keyboard.press("Escape");
    await openShared(sam.page);
    await expect(sam.page.locator(".tile")).toHaveCount(4, { timeout: 30_000 });
    const lb = await details(sam.page, "tess-1");
    await expect(lb.getByText(TESS)).toBeVisible(); // "Added by"
    await sam.ctx.close(); await tess.ctx.close();
  });

  test("flow 2: a place stays out unless included; without it, no original either", async ({ browser }) => {
    const tess = await newPage(browser);
    await signIn(tess.page, TESS);
    await upload(tess.page, [...await jpegs(tess.page, ["placed-off.jpg"], [46.948, 7.4474]), ...await jpegs(tess.page, ["placed-on.jpg"], [46.2044, 6.1432])]);
    for (const [name, include] of [["placed-off", false], ["placed-on", true]] as const) {
      await openShared(tess.page);
      await tess.page.getByRole("button", { name: "Add from library" }).click();
      const dlg = tess.page.getByRole("dialog", { name: "Choose from your library" });
      await dlg.getByRole("button", { name: new RegExp(name) }).click();
      await dlg.getByRole("button", { name: /^Next/ }).click();
      const ask = tess.page.getByRole("dialog");
      const box = ask.getByLabel(/Include places/);
      await expect(box).not.toBeChecked(); // off by default (until changed in this browser)
      if (include) await box.check();
      else await expect(ask.getByText(/without the original file/)).toBeVisible();
      await ask.getByRole("button", { name: "Add" }).click();
    }
    await tess.ctx.close();

    const sam = await newPage(browser);
    await signIn(sam.page, SAM);
    await openShared(sam.page);
    let lb = await details(sam.page, "placed-off");
    await expect(lb.getByText(/Shared without its original file/)).toBeVisible();
    await expect(lb.getByRole("button", { name: /map/i })).toHaveCount(0);
    await expect(lb.getByRole("button", { name: "Download", exact: true })).toBeVisible();
    await closeViewer(sam.page);
    lb = await details(sam.page, "placed-on");
    await expect(lb.getByText(/Shared without its original file/)).toHaveCount(0);
    await expect(lb.getByRole("button", { name: "Download original" })).toBeVisible();
    await sam.ctx.close();
  });

  test("flow 3: the owner removes any photo, a member only their own", async ({ browser }) => {
    const sam = await newPage(browser);
    await signIn(sam.page, SAM);
    await openShared(sam.page);
    await details(sam.page, "tess-2");
    await sam.page.getByRole("button", { name: "Remove from album" }).click();
    await expect(sam.page.getByText(/Removed from the album/)).toBeVisible();
    await sam.ctx.close();

    const tess = await newPage(browser);
    await signIn(tess.page, TESS);
    await openShared(tess.page);
    await details(tess.page, "tess-1");
    await tess.page.getByRole("button", { name: "Remove from album" }).click();
    await expect(tess.page.getByText(/Removed from the album/)).toBeVisible();
    await details(tess.page, "sam-1");
    await expect(tess.page.getByRole("button", { name: "Remove from album" })).toHaveCount(0);
    // tess's photos are still in their library
    await closeViewer(tess.page);
    await tess.page.getByRole("button", { name: "Timeline" }).click();
    await expect(tess.page.getByRole("button", { name: /tess-2/ })).toBeVisible();
    await tess.ctx.close();
  });

  test("flow 4: sam removes tess; the album gets a new key and uma still sees everything", async ({ browser }) => {
    const sam = await newPage(browser);
    await signIn(sam.page, SAM);
    await openShared(sam.page);
    const epoch = () => sam.page.evaluate(async () => {
      const r = await (await fetch("/api/shares")).json();
      return (r.shares as { epoch: number }[]).map((s) => s.epoch);
    });
    const before = await epoch();
    await sam.page.getByRole("button", { name: "Share…" }).click(); // the owner's Share dialog: people and links
    await sam.page.getByRole("button", { name: `More for ${TESS}` }).click();
    await sam.page.getByRole("menuitem", { name: "Remove…" }).click();
    await expect(sam.page.getByText(/photo.* will leave the album/)).toBeVisible();
    await sam.page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(sam.page.getByText(`${TESS} was removed.`)).toBeVisible({ timeout: 60_000 });
    expect((await epoch())[0]).toBe(before[0] + 1);
    await sam.ctx.close();

    const tess = await newPage(browser);
    await signIn(tess.page, TESS);
    await tess.page.getByRole("button", { name: "Albums", exact: true }).click();
    await expect(tess.page.getByRole("list", { name: "Shared with you" })).toHaveCount(0);
    await tess.page.getByRole("button", { name: "Timeline" }).click();
    await expect(tess.page.getByRole("button", { name: /tess-1/ })).toBeVisible();
    await tess.ctx.close();

    const uma = await newPage(browser);
    await signIn(uma.page, UMA);
    await uma.page.getByRole("button", { name: "Albums", exact: true }).click();
    await uma.page.locator(".invitations").getByRole("button", { name: "Accept" }).click();
    await expect(uma.page.locator("h1.pagetitle")).toHaveText(ALBUM);
    await expect(uma.page.locator(".tile").first()).toBeVisible({ timeout: 30_000 });
    await expect(uma.page.getByRole("button", { name: "Add from library" })).toHaveCount(0); // view only
    await uma.ctx.close();
  });

  test("flow 5: a member key the server swaps is refused", async ({ browser }) => {
    // A test can't sign a statement for uma with another key from here, so the server's answer is changed in the
    // browser: uma's keys in /api/shares carry tess's statement. The app refuses it ("Key not verified") and won't
    // make a new key for the album with it. The pinned-key "changed" path (a valid statement, another key) is covered
    // by the unit tests (web/src/share/shares.test.ts).
    const sam = await newPage(browser);
    await sam.page.route("**/api/shares", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      for (const sh of body.shares ?? []) for (const m of sh.members ?? []) if (m.email === UMA) m.identity_sig = m.identity_sig.slice(0, -4) + "AAAA";
      await route.fulfill({ response: res, json: body });
    });
    await signIn(sam.page, SAM);
    await openShared(sam.page);
    await sam.page.getByRole("button", { name: "Share…" }).click(); // the owner's Share dialog: people and links
    await expect(sam.page.locator(".person", { hasText: UMA }).getByText(/Key not verified|Key changed/)).toBeVisible();
    await sam.page.unrouteAll({ behavior: "ignoreErrors" }); // the app keeps polling /api/shares: a changed answer still in flight would fail at close
    await sam.ctx.close();
  });
});
