import { expect, test, Page } from "@playwright/test";
import sodium from "libsodium-wrappers-sumo";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pw } from "./creds";
import { stayUnlockedOnReload } from "./nav";

// Search by what is in a photo: the Android app stores an image vector per photo in the index, sealed to the
// account's public key. Here two photos get the text vectors of "dog" and "city at night" (LAION's ViT-B/32, the one
// search model) from the Python reference (onnxruntime 1.31.1) as their image vectors, a third a random one. The
// browser downloads the real text model from Hugging Face, turns the typed words into a vector in its worker and must rank the right photo first.
// Only close matches are results; the rest wait under "More similar photos" (docs/SEARCH.md "Close matches"), checked
// with those vectors and with the image vectors of three real photos (fixtures/clip-images.json).
const BASE = process.env.BASE_URL ?? "https://cipherfilm.orb.local";
const CAROL = "carol@example.org";
const CAROL_PW = pw("carol");
const ADMIN = "admin@example.org";
const ADMIN_PW = pw("admin");
const REF: Record<string, number[]> = JSON.parse(readFileSync(join(__dirname, "fixtures", "clip-reference.json"), "utf8"));

function half(f: number): number {
  const b = new DataView(new ArrayBuffer(4));
  b.setFloat32(0, f);
  const x = b.getUint32(0), sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 127 + 15, m = (x >>> 13) & 0x3ff;
  return e <= 0 ? sign : e >= 31 ? sign | 0x7c00 : sign | (e << 10) | m;
}
const fp16 = (v: number[]) => { const out = new Uint8Array(v.length * 2); v.forEach((f, i) => { const h = half(f); out[2 * i] = h & 255; out[2 * i + 1] = h >> 8; }); return out; };

/** Writes an index entry as the apps do: version 3, sealed to the account's X-Wing key (web/src/crypto/sealed.ts):
 *  3 ‖ X-Wing ct ‖ nonce ‖ XChaCha20-Poly1305(item id ‖ pad512(JSON), ad "sealed/index", KDF(ss, "SEALEDV3", 1)).
 *  The server refuses new version 2 entries (X25519 alone). The X-Wing key is the one the browser set after unlocking. */
async function putEntry(page: Page, me: { pubkey: string; csrf: string }, item: string, m: string, clip: number[], more: Record<string, string> = {}) {
  await sodium.ready;
  const s = sodium, v = s.base64_variants.URLSAFE_NO_PADDING;
  await expect.poll(async () => ((await (await page.request.get("/api/me")).json()).kem_pubkey ?? "").length, { timeout: 15_000 }).toBeGreaterThan(0);
  const kemPk = s.from_base64((await (await page.request.get("/api/me")).json()).kem_pubkey, v);
  const json = s.pad(s.from_string(JSON.stringify({ v: 1, m, clip: s.to_base64(fp16(clip), v), ...more })), 512);
  const pt = new Uint8Array(16 + json.length);
  pt.set(s.from_hex(item));
  pt.set(json, 16);
  const { ciphertext, sharedSecret } = s.crypto_kem_xwing_enc(kemPk);
  const nonce = s.randombytes_buf(24);
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, s.from_string("sealed/index"), null, nonce, s.crypto_kdf_derive_from_key(32, 1, "SEALEDV3", sharedSecret));
  const blob = new Uint8Array([3, ...ciphertext, ...nonce, ...ct]);
  // one device indexes (docs/SEARCH.md): this browser takes that over, as "Index here" in an app does
  expect((await page.request.put("/api/me/indexer", { headers: { "X-CSRF-Token": me.csrf } })).ok()).toBeTruthy();
  const r = await page.request.put(`/api/items/${item}/index`, { headers: { "X-CSRF-Token": me.csrf }, data: { data_enc: s.to_base64(blob, v), model: m } }); // the tag in the clear, as the apps send it
  expect(r.ok()).toBeTruthy();
}

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("E-mail").fill(CAROL);
  await page.getByLabel("Password").fill(CAROL_PW);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("button.tile").first()).toBeVisible({ timeout: 30_000 });
}

test.describe.serial("search by what is in a photo", () => {
  test("the words become a vector in the browser and rank the photo that shows them first", async ({ browser }) => {
    test.setTimeout(180_000);
    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    await stayUnlockedOnReload(ctx);
    const page = await ctx.newPage();
    await signIn(page);

    const me = await (await page.request.get("/api/me")).json();
    const items = (await (await page.request.get("/api/items")).json()).items.filter((x: { kind: string }) => x.kind === "image").slice(0, 3);
    expect(items.length).toBe(3);
    // the third: half of each, fixed (a random vector sometimes looks explicit to the search's filter and is left out)
    const mix = REF["dog"].map((x, i) => x + REF["city at night"][i]);
    const norm = Math.hypot(...mix);
    for (const [i, v] of [REF["dog"], REF["city at night"], mix.map((x) => x / norm)].entries()) await putEntry(page, me, items[i].id, "laionb32/1", v);

    // a fresh sign-in reads the index; the settings say what can be searched
    await page.reload(); // stays unlocked: switched on for this browser above, the tab keeps the key (web/src/keep.ts)
    await expect(page.locator("button.tile").first()).toBeVisible({ timeout: 30_000 });
    const all = await page.locator("button.tile").count();
    const search = page.getByLabel("Search your photos");
    // nothing goes to Hugging Face before the yes (docs/MODELS.md): the first search asks
    const hf: string[] = [];
    page.on("request", (r) => { if (/^https:\/\/([\w-]+\.)*(huggingface\.co|hf\.co)\//.test(r.url())) hf.push(r.url()); });
    await search.fill("dog");
    await expect(page.getByRole("heading", { name: "Download the search model?" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("the public site where these open models are published", { exact: false })).toBeVisible();
    await page.waitForTimeout(1000);
    expect(hf).toEqual([]);
    await page.getByRole("button", { name: "Download and turn on" }).click();
    // only the close match is a result (docs/SEARCH.md "Close matches"); the photos ranked below it wait under
    // "More similar photos", best first, no day headings; photos without a vector don't show at all
    const more = page.getByRole("button", { name: /^More similar photos/ });
    await expect(more).toHaveText("More similar photos (2)", { timeout: 240_000 }); // the first search downloads the 258 MB model
    expect(hf.length).toBeGreaterThan(0);
    await expect(page.locator("button.tile")).toHaveCount(1);
    await expect(page.locator("button.tile").first()).toHaveAttribute("data-id", items[0].id);
    await more.click();
    await expect(page.locator("button.tile")).toHaveCount(3);
    await expect(page.locator("button.tile").nth(1)).toHaveAttribute("data-id", items[2].id); // half dog: the more similar one
    await expect(page.locator(".dayhead")).toHaveCount(0);
    await page.getByRole("button", { name: "Hide similar photos" }).click();
    await expect(page.locator("button.tile")).toHaveCount(1);
    await search.fill("city at night");
    await expect(page.locator("button.tile").first()).toHaveAttribute("data-id", items[1].id, { timeout: 30_000 });
    await expect(page.locator("button.tile")).toHaveCount(1);
    await expect(more).toHaveText("More similar photos (2)");
    await search.fill("");
    await expect(page.locator("button.tile")).toHaveCount(all);

    // real photos (image vectors by the Python reference, scripts/content-cut.py --fixture): northern lights, beach
    // umbrellas, a ski slope. "northern lights" finds one; "dog" none closely, so the most similar show at once
    const IMG: Record<string, number[]> = JSON.parse(readFileSync(join(__dirname, "fixtures", "clip-images.json"), "utf8"));
    for (const [i, v] of [IMG["northern lights"], IMG["beach umbrellas"], IMG["ski slope"]].entries()) await putEntry(page, me, items[i].id, "laionb32/1", v);
    await page.reload();
    await expect(page.locator("button.tile").first()).toBeVisible({ timeout: 30_000 });
    await search.fill("northern lights");
    await expect(more).toHaveText("More similar photos (2)", { timeout: 60_000 });
    await expect(page.locator("button.tile")).toHaveCount(1);
    await expect(page.locator("button.tile").first()).toHaveAttribute("data-id", items[0].id);
    await search.fill("dog");
    await expect(page.getByText("No close matches for “dog”. These are the most similar photos.")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("button.tile")).toHaveCount(3);
    await expect(page.locator("button.tile").first()).toHaveAttribute("data-id", items[1].id); // the beach is the nearest
    await expect(more).toHaveCount(0);
    await search.fill("");
    await expect(page.locator("button.tile")).toHaveCount(all);

    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("menuitem", { name: "Account" }).click();
    await page.getByText("Search", { exact: true }).click();
    await expect(page.getByText("3 photos can be found by what is in them")).toBeVisible();
    await expect(page.getByText(/Search model downloaded on .*, \d+ MB\./)).toBeVisible();
    await expect(page.getByRole("switch", { name: "Explicit search" })).toHaveCount(0); // not allowed for carol

    // leave carol's library as it was
    expect((await page.request.delete("/api/index", { headers: { "X-CSRF-Token": me.csrf } })).ok()).toBeTruthy();
    await ctx.close();
  });

  test("explicit content: filtered unless an admin allows explicit search and the person chooses it, for all devices", async ({ browser }) => {
    test.setTimeout(300_000);
    const actx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
    const admin = await actx.newPage();
    await admin.goto("/");
    await admin.getByLabel("E-mail").fill(ADMIN);
    await admin.getByLabel("Password").fill(ADMIN_PW);
    await admin.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(admin.getByRole("button", { name: "Account menu" })).toBeVisible({ timeout: 30_000 });
    const am = await (await admin.request.get("/api/me")).json();
    const carolId = (await (await admin.request.get("/api/admin/users")).json()).users.find((u: { email: string }) => u.email === CAROL).id;
    const allow = (on: boolean) => admin.request.patch(`/api/admin/users/${carolId}`, { headers: { "X-CSRF-Token": am.csrf }, data: { nsfw: on } });

    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    await stayUnlockedOnReload(ctx);
    const page = await ctx.newPage();
    await signIn(page);
    const me = await (await page.request.get("/api/me")).json();
    const items = (await (await page.request.get("/api/items")).json()).items.filter((x: { kind: string }) => x.kind === "image").slice(0, 2);
    // the second photo's vector is the explicit concept "a photo of a naked person" itself (server/explicit-filter.json)
    const filter = JSON.parse(readFileSync(join(__dirname, "..", "server", "explicit-filter.json"), "utf8"));
    const hv = Buffer.from(filter.concepts.find((c: { text: string }) => c.text === "a photo of a naked person").vec.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const explicitVec = Array.from({ length: 512 }, (_, i) => {
      const h = hv.readUInt16LE(2 * i), e = (h >> 10) & 31, m = h & 1023, sg = h & 0x8000 ? -1 : 1;
      return e ? sg * (1 + m / 1024) * 2 ** (e - 15) : sg * m * 2 ** -24;
    });
    await putEntry(page, me, items[0].id, "laionb32/1", REF["dog"]);
    await putEntry(page, me, items[1].id, "laionb32/1", explicitVec);
    await page.reload();
    await expect(page.locator("button.tile").first()).toBeVisible({ timeout: 30_000 });
    const search = page.getByLabel("Search your photos");
    await search.fill("dog");
    const ok = page.getByRole("button", { name: "Download and turn on" });
    if (await ok.waitFor({ timeout: 10_000 }).then(() => true, () => false)) await ok.click(); // a new browser: asked first
    // filtered: the explicit photo is left out, and explicit words find nothing
    await expect(page.locator("button.tile")).toHaveCount(1, { timeout: 240_000 });
    await expect(page.locator(`button.tile[data-id="${items[0].id}"]`)).toBeVisible();
    await search.fill("nude");
    await expect(page.locator("button.tile")).toHaveCount(0, { timeout: 30_000 });

    // the admin allows it and carol turns it on: everything is found, nothing is indexed again
    expect((await allow(true)).ok()).toBeTruthy();
    await page.reload();
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("menuitem", { name: "Account" }).click();
    await page.getByText("Search", { exact: true }).click();
    const sw = page.getByRole("switch", { name: "Explicit search" });
    await expect(sw).not.toBeChecked();
    await sw.check();
    await expect(sw).toBeChecked();
    await search.fill("dog");
    // the explicit photo isn't a dog: one of the similar photos
    await page.getByRole("button", { name: "More similar photos (1)" }).click({ timeout: 60_000 });
    await expect(page.locator("button.tile")).toHaveCount(2);
    // off again: filtered again, and the index stays
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("menuitem", { name: "Account" }).click();
    await page.getByText("Search", { exact: true }).click();
    await page.getByRole("switch", { name: "Explicit search" }).uncheck();
    await search.fill("dog");
    await expect(page.locator("button.tile")).toHaveCount(1, { timeout: 60_000 });
    expect((await (await page.request.get("/api/index?model=laionb32")).json()).entries).toHaveLength(2);

    expect((await page.request.delete("/api/index", { headers: { "X-CSRF-Token": me.csrf } })).ok()).toBeTruthy();
    expect((await allow(false)).ok()).toBeTruthy();
    await ctx.close();
    await actx.close();
  });

  test("text in photos and combined search: words the indexing device read are found, filters show as chips", async ({ browser }) => {
    test.setTimeout(180_000);
    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    await stayUnlockedOnReload(ctx);
    const page = await ctx.newPage();
    await signIn(page);
    const me = await (await page.request.get("/api/me")).json();
    const items = (await (await page.request.get("/api/items")).json()).items.filter((x: { kind: string }) => x.kind === "image").slice(0, 2);
    // what an indexing device stores (docs/SEARCH.md "Text in photos"): the text padded to a fixed 1022 bytes
    const text = "BAKERY OPEN Zürich Hauptbahnhof Gleis 7 Fresh bread daily";
    const slot = text + " ".repeat(1022 - Buffer.byteLength(text));
    await putEntry(page, me, items[0].id, "laionb32/1", REF["dog"], { o: "ppocr3det+ppocr5latin/1", t: slot });
    await putEntry(page, me, items[1].id, "laionb32/1", REF["city at night"], { o: "ppocr3det+ppocr5latin/1", t: " ".repeat(1022) });
    // the server can't tell them apart by size
    const sizes = (await (await page.request.get("/api/index?model=laionb32")).json()).entries.map((e: { data_enc: string }) => e.data_enc.length);
    expect(new Set(sizes).size).toBe(1);
    await page.reload();
    await expect(page.locator("button.tile").first()).toBeVisible({ timeout: 30_000 });
    const search = page.getByLabel("Search your photos");
    // the words are in the photo's text: found without the image model (no download needed for it)
    await search.fill("zurich gleis");
    await expect(page.locator(`button.tile[data-id="${items[0].id}"]`)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(`button.tile[data-id="${items[1].id}"]`)).toHaveCount(0);
    // a year range is a filter: a chip, removable; the words stay
    await search.fill("bakery 1990-2099");
    const chip = page.getByRole("list", { name: "Search filters" }).getByRole("listitem");
    await expect(chip).toHaveText("1990–2099");
    await expect(page.locator(`button.tile[data-id="${items[0].id}"]`)).toBeVisible({ timeout: 30_000 });
    await search.fill("bakery 1990-1991");
    await expect(page.locator(`button.tile[data-id="${items[0].id}"]`)).toHaveCount(0, { timeout: 30_000 });
    await page.getByRole("button", { name: "Remove filter 1990–1991" }).click();
    await expect(search).toHaveValue("bakery");
    await expect(page.getByRole("list", { name: "Search filters" })).toHaveCount(0);
    // the photo's details show what matched
    await page.locator(`button.tile[data-id="${items[0].id}"]`).click();
    await page.getByRole("button", { name: "Show info" }).click();
    await expect(page.getByRole("complementary", { name: "Details" }).getByText("Text found")).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Details" }).getByText(/BAKERY OPEN Zürich/)).toBeVisible();

    expect((await page.request.delete("/api/index", { headers: { "X-CSRF-Token": me.csrf } })).ok()).toBeTruthy();
    await ctx.close();
  });
});

// Post-quantum sealed keys (docs/CRYPTO.md section 3, version 3): the phone's background backup seals new item keys to
// the account's X-Wing key, which the browser sets on the server after unlocking (kem_pubkey). An item sealed that way
// shows like any other, and the browser never wraps it again as version 1: anyone with the public key (the server too)
// can make a sealed key, and a version 1 key would pass such an item off as made by the owner's own devices. A new key
// sealed the old way (version 2, X25519 only) is refused by the server; ones stored before still open (unit tests).
test.describe.serial("item keys sealed to the account", () => {
  const b64 = (u: Uint8Array) => sodium.to_base64(u, sodium.base64_variants.URLSAFE_NO_PADDING);
  const unb64 = (t: string) => sodium.from_base64(t, sodium.base64_variants.URLSAFE_NO_PADDING);
  const kdf = (key: Uint8Array, ctx: string, id: number) => sodium.crypto_kdf_derive_from_key(32, id, ctx, key);

  /** version(1) || nonce || AEAD(plaintext, ad = label \0 owner): crypto/wrap.ts seal */
  function wrap(pt: Uint8Array, key: Uint8Array, label: string, owner: string) {
    const nonce = sodium.randombytes_buf(24);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, sodium.from_string(label + "\0" + owner), null, nonce, key);
    return new Uint8Array([1, ...nonce, ...ct]);
  }

  /** One 4 MiB-or-less segment (crypto/file.ts encryptSegment), small enough for a single chunk. */
  function segment(itemKey: Uint8Array, id: string, plain: Uint8Array) {
    const { state, header } = sodium.crypto_secretstream_xchacha20poly1305_init_push(kdf(itemKey, "ITEMSEGM", 0));
    const prefix = sodium.from_string("seg\0" + id);
    const ad = new Uint8Array(prefix.length + 16);
    ad.set(prefix);
    const dv = new DataView(ad.buffer, prefix.length);
    dv.setUint32(0, 0); dv.setUint32(4, 1); dv.setBigUint64(8, BigInt(plain.length));
    const ct = sodium.crypto_secretstream_xchacha20poly1305_push(state, plain, ad, sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL);
    return new Uint8Array([...header, ...ct]);
  }

  /** The item key as the background backup seals it: version 3 to the X-Wing key (version 2, X25519 alone, as
   *  apps before 2.15.0 did: the server refuses it now). */
  function sealKey(version: 2 | 3, itemKey: Uint8Array, id: string, me: { pubkey: string; kem_pubkey: string }) {
    const pt = new Uint8Array([...itemKey, ...sodium.from_hex(id)]);
    if (version === 2) return new Uint8Array([2, ...sodium.crypto_box_seal(pt, unb64(me.pubkey))]);
    const { ciphertext, sharedSecret } = sodium.crypto_kem_xwing_enc(unb64(me.kem_pubkey));
    const nonce = sodium.randombytes_buf(24);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, sodium.from_string("sealed/item"), null, nonce, kdf(sharedSecret, "SEALEDV3", 1));
    return new Uint8Array([3, ...ciphertext, ...nonce, ...ct]);
  }

  async function upload(page: Page, me: { csrf: string; pubkey: string; kem_pubkey: string }, version: 2 | 3, name: string): Promise<string> {
    const H = { "X-CSRF-Token": me.csrf };
    const plain = sodium.randombytes_buf(200);
    const c = await page.request.post("/api/items", { headers: H, data: { kind: "image", size: plain.length, segment_count: 1 } });
    expect(c.ok()).toBeTruthy();
    const id: string = (await c.json()).id;
    const itemKey = sodium.randombytes_buf(32);
    expect((await page.request.put(`/api/items/${id}/segments/0`, { headers: { ...H, "Content-Type": "application/octet-stream" }, data: Buffer.from(segment(itemKey, id, plain)) })).ok()).toBeTruthy();
    const now = Date.now();
    const meta = sodium.pad(sodium.from_string(JSON.stringify({ name, mime: "image/png", size: plain.length, lastModified: now, capture_ts: now })), 256);
    const f = await page.request.post(`/api/items/${id}/finalize`, { headers: H, data: { wrapped_item_key: b64(sealKey(version, itemKey, id, me)), meta_enc: b64(wrap(meta, kdf(itemKey, "ITEMMETA", 0), "meta", id)) } });
    if (!f.ok()) {
      const why = await f.text();
      await page.request.delete(`/api/items/${id}`, { headers: H }).catch(() => {}); // the unfinished upload goes
      throw new Error(`finalize ${f.status()}: ${why}`);
    }
    return id;
  }

  /** The item key as the server keeps it now. */
  async function storedKey(page: Page, id: string): Promise<Uint8Array> {
    for (let after = ""; ;) {
      const r = await (await page.request.get(after ? `/api/items?after=${encodeURIComponent(after)}` : "/api/items")).json();
      const it = r.items.find((x: { id: string }) => x.id === id);
      if (it) return unb64(it.wrapped_item_key);
      if (!r.next) throw new Error(`item ${id} not listed`);
      after = r.next;
    }
  }

  test("a version 3 key shows and stays version 3; a new version 2 key is refused", async ({ browser }) => {
    test.setTimeout(120_000);
    await sodium.ready;
    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    await stayUnlockedOnReload(ctx);
    const page = await ctx.newPage();
    await signIn(page);
    // the browser sets the account's X-Wing public key after unlocking: 1216 bytes
    await expect.poll(async () => ((await (await page.request.get("/api/me")).json()).kem_pubkey ?? "").length, { timeout: 15_000 }).toBeGreaterThan(0);
    const me = await (await page.request.get("/api/me")).json();
    expect(unb64(me.kem_pubkey).length).toBe(1216);
    // the server takes only a key of the right size
    expect((await page.request.put("/api/me/kem-pubkey", { headers: { "X-CSRF-Token": me.csrf }, data: { kem_pubkey: b64(new Uint8Array(32)) } })).status()).toBe(400);

    const v3 = await upload(page, me, 3, "sealed-v3.png");
    expect((await storedKey(page, v3)).length).toBe(1209);
    // a new version 2 key: refused with a code the apps can show
    await expect(upload(page, me, 2, "sealed-v2.png")).rejects.toThrow(/sealed_v2_retired/);

    await page.reload(); // stays unlocked: switched on for this browser above, the tab keeps the key (web/src/keep.ts)
    await expect(page.getByRole("button", { name: "Open sealed-v3.png, no preview" })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(`button.tile[data-id="${v3}"]`)).toHaveCount(1);

    // the browser had the key open: it isn't written back. After a while and another load, it is as uploaded
    await page.waitForTimeout(3000);
    await page.reload();
    await expect(page.getByRole("button", { name: "Open sealed-v3.png, no preview" })).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2000);
    const k3 = await storedKey(page, v3);
    expect([k3[0], k3.length]).toEqual([3, 1209]);

    // leave carol's library as it was
    const H = { "X-CSRF-Token": me.csrf };
    expect((await page.request.post("/api/items/trash", { headers: H, data: { item_ids: [v3] } })).ok()).toBeTruthy();
    expect((await page.request.post("/api/trash/purge", { headers: H, data: { item_ids: [v3] } })).ok()).toBeTruthy();
    await ctx.close();
  });
});
