// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
// Share links' crypto (docs/SHARING.md section 4.2): round trips, failure paths, and the committed vectors
// (tools/decrypt/testdata/sharing.json, "link"), byte for byte.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { b64, getSodium, Sodium, unb64 } from "./sodium";
import { CTX, subkey } from "./kdf";
import {
  checkLinkKdf, linkAccess, linkKey, linkKeyFrom, linkLookup, linkUrl, newLinkKdf, newLinkSecret, openLinkKey, openLinkOwnerCopy,
  parseLinkFragment, wrapLinkKey, wrapLinkOwnerCopy, LINK_OWNER_COPY_LEN, openLinkOwnerKeys,
} from "./link";

const all = JSON.parse(readFileSync(new URL("../../../tools/decrypt/testdata/sharing.json", import.meta.url), "utf8"));
const v = all.link;
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const LINK = "3".repeat(32);
const small = { ops: 2, mem: 32 * 1024 * 1024 };

describe("link keys", () => {
  test("lookup, key and access are three different values from one secret; another secret gives others", async () => {
    const f = newLinkSecret(s);
    const kl = await linkKey(s, f);
    const vals = [linkLookup(s, f), kl, linkAccess(s, kl)].map(hex);
    expect(new Set(vals).size).toBe(3);
    expect(hex(linkLookup(s, newLinkSecret(s)))).not.toBe(vals[0]);
    expect(() => linkLookup(s, f.subarray(1))).toThrow();
  });

  test("a password changes the key and the access proof; the right password gives the same again", async () => {
    const f = newLinkSecret(s);
    const kdf = newLinkKdf(s, small.ops, small.mem);
    const a = await linkKey(s, f, "geheim", kdf);
    expect(hex(await linkKey(s, f, "geheim", kdf))).toBe(hex(a));
    expect(hex(await linkKey(s, f, "Geheim", kdf))).not.toBe(hex(a));
    expect(hex(a)).not.toBe(hex(await linkKey(s, f)));
    expect(hex(linkAccess(s, a))).not.toBe(hex(linkAccess(s, await linkKey(s, f))));
    // the password alone (another secret) gives another key
    expect(hex(await linkKey(s, newLinkSecret(s), "geheim", kdf))).not.toBe(hex(a));
  }, 30_000);

  test("NFC: the password typed composed or decomposed gives the same key", async () => {
    const f = newLinkSecret(s);
    const kdf = newLinkKdf(s, small.ops, small.mem);
    expect(hex(await linkKey(s, f, "M\u00fcller", kdf))).toBe(hex(await linkKey(s, f, "Mu\u0308ller", kdf)));
  }, 30_000);

  test("refused: a password for a link without one, none for one with one, parameters out of range", async () => {
    const f = newLinkSecret(s);
    await expect(linkKey(s, f, "x")).rejects.toThrow();
    await expect(linkKey(s, f, "", newLinkKdf(s))).rejects.toThrow();
    await expect(linkKey(s, f, "x", { ...newLinkKdf(s), ops: 1 })).rejects.toThrow();
    await expect(linkKey(s, f, "x", { ...newLinkKdf(s), mem: 1024 })).rejects.toThrow();
    await expect(linkKey(s, f, "x", { ...newLinkKdf(s), mem: 2 ** 31 })).rejects.toThrow();
    await expect(linkKey(s, f, "x", { ...newLinkKdf(s), salt: "short" })).rejects.toThrow();
    expect(checkLinkKdf(newLinkKdf(s))).toBe(true);
    expect(checkLinkKdf({ salt: b64(s, s.randombytes_buf(16)), ops: 11, mem: 64 << 20 })).toBe(false);
  });

  test("wrapped share key: bound to link and epoch; the owner copy to the link and master key", async () => {
    const f = newLinkSecret(s), K = s.randombytes_buf(32), m = s.randombytes_buf(32);
    const kl = await linkKey(s, f);
    const w = wrapLinkKey(s, K, kl, LINK, 2);
    expect(w.length).toBe(73);
    expect(hex(openLinkKey(s, w, kl, LINK, 2))).toBe(hex(K));
    expect(() => openLinkKey(s, w, kl, LINK, 1)).toThrow();
    expect(() => openLinkKey(s, w, kl, "4".repeat(32), 2)).toThrow();
    expect(() => openLinkKey(s, w, linkKeyFrom(s, newLinkSecret(s)), LINK, 2)).toThrow();
    const o = wrapLinkOwnerCopy(s, f, m, LINK);
    expect(o.length).toBe(73);
    expect(hex(openLinkOwnerCopy(s, o, m, LINK))).toBe(hex(f));
    expect(() => openLinkOwnerCopy(s, o, m, "4".repeat(32))).toThrow();
    expect(() => openLinkOwnerCopy(s, o, s.randombytes_buf(32), LINK)).toThrow();
    // f || K_L: what every link is made with now; the password is never in it
    const pkl = s.randombytes_buf(32); // stands for a K_L made with a password
    const o2 = wrapLinkOwnerCopy(s, f, m, LINK, undefined, pkl);
    expect(o2.length).toBe(LINK_OWNER_COPY_LEN);
    expect(hex(openLinkOwnerCopy(s, o2, m, LINK))).toBe(hex(f));
    const ks = openLinkOwnerKeys(s, o2, m, LINK, true);
    expect([hex(ks.f), hex(ks.linkKey)]).toEqual([hex(f), hex(pkl)]);
    expect(() => openLinkOwnerKeys(s, o2, m, "4".repeat(32), true)).toThrow();
    expect(() => openLinkOwnerKeys(s, o2, s.randombytes_buf(32), LINK, true)).toThrow();
    // the first form: K_L made from f for a link without a password, refused for one with
    expect(hex(openLinkOwnerKeys(s, o, m, LINK, false).linkKey)).toBe(hex(kl));
    expect(() => openLinkOwnerKeys(s, o, m, LINK, true)).toThrow(/no link key/);
    expect(() => wrapLinkOwnerCopy(s, f, m, LINK, undefined, new Uint8Array(31))).toThrow();
    // the owner copy isn't a link key and the other way round: different labels
    expect(() => openLinkKey(s, wrapLinkOwnerCopy(s, K, kl, LINK), kl, LINK, 2)).toThrow();
  });

  test("URL and fragment: the secret goes after '#' only, and only an exact secret parses", () => {
    const f = newLinkSecret(s);
    const url = linkUrl(s, "https://photos.example.org", f);
    const [before, frag] = url.split("#");
    expect(before).toBe("https://photos.example.org/s");
    expect(frag.length).toBe(43);
    expect(hex(parseLinkFragment(s, "#" + frag))).toBe(hex(f));
    expect(hex(parseLinkFragment(s, frag))).toBe(hex(f));
    expect(parseLinkFragment(s, "")).toBeNull();
    expect(parseLinkFragment(s, "#" + frag + "A")).toBeNull();
    expect(parseLinkFragment(s, "#" + frag.slice(1))).toBeNull();
    expect(parseLinkFragment(s, "#" + frag.slice(0, 42) + "+")).toBeNull();
    expect(parseLinkFragment(s, "#" + frag.slice(0, 42) + "B")).toBeNull(); // non-zero leftover bits: not canonical
    expect(() => linkUrl(s, "https://photos.example.org/", f)).toThrow();
    expect(() => linkUrl(s, "javascript:alert(1)", f)).toThrow();
  });
});

describe("vectors (tools/decrypt/testdata/sharing.json, link)", () => {
  const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);
  const master = () => s.from_hex(all.sign.master_key);
  const K = () => s.from_hex(all.share.share_key);
  const epoch = all.share.epoch;

  for (const [name, n, kNonce] of [["plain", 0x09, 0x06], ["password", 0x0a, 0x07]] as const) {
    test(`${name}: lookup, key, access, wrapped key and owner copy byte-exact`, async () => {
      const l = v[name];
      const f = s.from_hex(l.f);
      expect(linkUrl(s, "https://photos.example.org", f)).toBe(l.url);
      expect(hex(parseLinkFragment(s, l.url.split("#")[1]))).toBe(l.f);
      expect(hex(linkLookup(s, f))).toBe(l.lookup);
      expect(hex(subkey(s, f, CTX.linkKey, 1))).toBe(l.base);
      const kl = name === "plain" ? await linkKey(s, f) : await linkKey(s, f, l.password, l.kdf);
      expect(hex(kl)).toBe(l.k_l);
      if (name === "password") expect(hex(linkKeyFrom(s, f, s.from_hex(l.pw)))).toBe(l.k_l);
      expect(hex(linkAccess(s, kl))).toBe(l.access);
      expect(b64(s, wrapLinkKey(s, K(), kl, l.link_id, epoch, seq(kNonce, 24)))).toBe(l.wrapped_key);
      expect(hex(openLinkKey(s, unb64(s, l.wrapped_key), kl, l.link_id, epoch))).toBe(all.share.share_key);
      expect(b64(s, wrapLinkOwnerCopy(s, f, master(), l.link_id, seq(n, 24)))).toBe(l.owner_copy);
      expect(hex(openLinkOwnerCopy(s, unb64(s, l.owner_copy), master(), l.link_id))).toBe(l.f);
      expect(b64(s, wrapLinkOwnerCopy(s, f, master(), l.link_id, seq(n + 0x10, 24), kl))).toBe(l.owner_copy_kl);
      const ks = openLinkOwnerKeys(s, unb64(s, l.owner_copy_kl), master(), l.link_id, name === "password");
      expect([hex(ks.f), hex(ks.linkKey)]).toEqual([l.f, l.k_l]);
      if (name === "password") await expect(linkKey(s, f, l.password + "!", l.kdf).then(hex)).resolves.not.toBe(l.k_l);
    }, 30_000);
  }
});
