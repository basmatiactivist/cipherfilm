import { beforeAll, describe, expect, test } from "vitest";
import { getSodium, type Sodium } from "./sodium";
import { handoffKeyPair } from "./handoff";
import { codeGroups, httpsOrigin, joinMac, joinMacOk, nameBytes, openHandover, pairCode, pairLink, parsePairLink, PAIR_BOX_LEN, sealHandover } from "./pair";

// Connecting a phone (crypto/pair.ts, docs/CRYPTO.md section 5). The server relays everything here and can't make or
// check any of it: these tests are the place where a server swapping the phone's key, or making a box of its own,
// has to be caught.

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

const ID = "0123456789abcdef0123456789abcdef";
const USER = "fedcba9876543210fedcba9876543210";
const NAME = "OPPO CPH2791 (Android app)";
const seq = (n: number, from = 0) => Uint8Array.from({ length: n }, (_, i) => (from + i) & 255);
const hex = (u: Uint8Array) => s.to_hex(u);

describe("the join request", () => {
  test("the web accepts the phone's own key and name, and nothing the server puts in their place", () => {
    const secret = s.randombytes_buf(32);
    const phone = handoffKeyPair(s);
    const mac = joinMac(s, secret, ID, phone.pk, NAME);
    expect(joinMacOk(s, secret, ID, phone.pk, NAME, mac)).toBe(true);
    // the server swaps in a key of its own, keeping the phone's MAC
    const server = handoffKeyPair(s);
    expect(joinMacOk(s, secret, ID, server.pk, NAME, mac)).toBe(false);
    // ... or a MAC of its own: without the secret it can only guess one
    expect(joinMacOk(s, secret, ID, server.pk, NAME, joinMac(s, s.randombytes_buf(32), ID, server.pk, NAME))).toBe(false);
    // another name, another pairing, a cut MAC
    expect(joinMacOk(s, secret, ID, phone.pk, "Pixel 9 (Android app)", mac)).toBe(false);
    expect(joinMacOk(s, secret, "1" + ID.slice(1), phone.pk, NAME, mac)).toBe(false);
    expect(joinMacOk(s, secret, ID, phone.pk, NAME, mac.subarray(0, 16))).toBe(false);
    const flipped = new Uint8Array(mac);
    flipped[5] ^= 1;
    expect(joinMacOk(s, secret, ID, phone.pk, NAME, flipped)).toBe(false);
    // the length goes in before the name, so a name can't be moved into the key
    expect(joinMacOk(s, secret, ID, phone.pk, NAME, joinMac(s, secret, ID, phone.pk, NAME + "x"))).toBe(false);
  });

  test("names the server would have to change are refused before they are MACed", () => {
    expect(nameBytes(NAME)).not.toBeNull();
    expect(nameBytes("Téléphone de Zoë")).not.toBeNull();
    for (const n of ["", " Phone", "Phone ", "Pho\nne", "Pho\u0000ne", "x".repeat(101), "é".repeat(51)]) expect(nameBytes(n), JSON.stringify(n)).toBeNull();
    expect(nameBytes("é".repeat(50))).not.toBeNull(); // 100 bytes
    expect(() => joinMac(s, s.randombytes_buf(32), ID, handoffKeyPair(s).pk, "")).toThrow();
    expect(() => joinMac(s, s.randombytes_buf(31), ID, handoffKeyPair(s).pk, NAME)).toThrow();
  });
});

describe("the confirmation code", () => {
  test("six digits, the same on both screens, another for another key", () => {
    const secret = s.randombytes_buf(32);
    const a = handoffKeyPair(s), b = handoffKeyPair(s);
    const code = pairCode(s, secret, ID, a.pk);
    expect(code).toMatch(/^\d{6}$/);
    expect(pairCode(s, secret, ID, a.pk)).toBe(code);
    expect(codeGroups(code)).toBe(`${code.slice(0, 3)} ${code.slice(3)}`);
    // someone who photographed the QR code joins with a key of their own: the web shows another code
    let same = 0;
    for (let i = 0; i < 20; i++) if (pairCode(s, secret, ID, handoffKeyPair(s).pk) === code) same++;
    expect(same).toBe(0);
    expect(pairCode(s, secret, ID, b.pk)).not.toBe(code);
    expect(pairCode(s, s.randombytes_buf(32), ID, a.pk)).not.toBe(code);
  });
});

describe("the hand-over", () => {
  test("opens on the phone with its key and the pairing's secret, and only there", () => {
    const secret = s.randombytes_buf(32);
    const phone = handoffKeyPair(s);
    const h = { masterKey: s.randombytes_buf(32), claim: s.randombytes_buf(32), userId: USER, email: "anna@example.org" };
    const box = sealHandover(s, secret, ID, phone.pk, h);
    expect(box.length).toBe(PAIR_BOX_LEN);
    expect(box.length).toBe(1497);
    // every e-mail gives the same size
    expect(sealHandover(s, secret, ID, phone.pk, { ...h, email: "a@b" + "c".repeat(250) }).length).toBe(1497);
    const got = openHandover(s, secret, ID, phone, box)!;
    expect(hex(got.masterKey)).toBe(hex(h.masterKey));
    expect(hex(got.claim)).toBe(hex(h.claim));
    expect(got.userId).toBe(USER);
    expect(got.email).toBe("anna@example.org");
    expect(openHandover(s, secret, ID, phone, sealHandover(s, secret, ID, phone.pk, { ...h, email: "zoë@example.org" }))!.email).toBe("zoë@example.org");
    // another phone's key, another secret, another pairing
    expect(openHandover(s, secret, ID, handoffKeyPair(s), box)).toBeNull();
    expect(openHandover(s, s.randombytes_buf(32), ID, phone, box)).toBeNull();
    expect(openHandover(s, secret, "1" + ID.slice(1), phone, box)).toBeNull();
    // any flipped bit, a cut box
    for (const at of [0, 1, 600, 1121, 1144, 1200, 1300, box.length - 1]) {
      const bad = new Uint8Array(box);
      bad[at] ^= 1;
      expect(openHandover(s, secret, ID, phone, bad), String(at)).toBeNull();
    }
    expect(openHandover(s, secret, ID, phone, box.subarray(0, box.length - 1))).toBeNull();
  });

  test("a box the server makes (it knows the phone's key, not the secret) doesn't open", () => {
    const secret = s.randombytes_buf(32);
    const phone = handoffKeyPair(s);
    // its own master key, sealed to the phone's key with a secret it made up
    const forged = sealHandover(s, s.randombytes_buf(32), ID, phone.pk, { masterKey: s.randombytes_buf(32), claim: s.randombytes_buf(32), userId: USER, email: "anna@example.org" });
    expect(openHandover(s, secret, ID, phone, forged)).toBeNull();
  });

  test("a server that swapped the phone's key is caught at the web, before anything is sealed", () => {
    // the whole relay as a malicious server would run it: it replaces the phone's key with its own
    const secret = s.randombytes_buf(32);
    const phone = handoffKeyPair(s);
    const sent = { pubkey: phone.pk, name: NAME, mac: joinMac(s, secret, ID, phone.pk, NAME) };
    const evil = handoffKeyPair(s);
    const relayed = { ...sent, pubkey: evil.pk };
    expect(joinMacOk(s, secret, ID, relayed.pubkey, relayed.name, relayed.mac)).toBe(false);
    // and were the web to seal anyway, the phone's code would differ from the web's
    expect(pairCode(s, secret, ID, evil.pk)).not.toBe(pairCode(s, secret, ID, phone.pk));
  });

  test("refuses what isn't a hand-over", () => {
    const secret = s.randombytes_buf(32);
    const phone = handoffKeyPair(s);
    const h = { masterKey: s.randombytes_buf(32), claim: s.randombytes_buf(32), userId: USER, email: "anna@example.org" };
    expect(() => sealHandover(s, secret, ID, phone.pk, { ...h, userId: "x" })).toThrow();
    // the e-mail: normalised, 3 to 254 bytes, no control characters
    for (const email of ["Anna@Example.org", " anna@example.org", "a@", "a@b" + "c".repeat(252), "an\u0007na@example.org", ""]) {
      expect(() => sealHandover(s, secret, ID, phone.pk, { ...h, email }), email).toThrow();
    }
    expect(() => sealHandover(s, secret, ID, phone.pk, { ...h, masterKey: s.randombytes_buf(31) })).toThrow();
    expect(() => sealHandover(s, secret, ID, phone.pk.subarray(1), h)).toThrow();
    expect(() => sealHandover(s, secret, "nope", phone.pk, h)).toThrow();
  });

  test("test vector: fixed secret, keys, encapsulation seed and nonce give these exact bytes", () => {
    const secret = seq(32, 1);
    const phone = s.crypto_kem_xwing_seed_keypair(seq(32, 100));
    const kp = { pk: phone.publicKey, sk: phone.privateKey };
    const fixed = { encSeed: seq(64, 200), nonce: seq(24, 50) };
    const h = { masterKey: seq(32, 7), claim: seq(32, 77), userId: USER, email: "anna@example.org" };
    const mac = joinMac(s, secret, ID, kp.pk, NAME);
    const code = pairCode(s, secret, ID, kp.pk);
    const box = sealHandover(s, secret, ID, kp.pk, h, fixed);
    expect({
      pk: hex(s.crypto_generichash(32, kp.pk, null)),
      mac: hex(mac),
      code,
      box: hex(s.crypto_generichash(32, box, null)),
      boxTail: hex(box.subarray(box.length - 24)),
    }).toEqual(VECTOR);
    expect(hex(openHandover(s, secret, ID, kp, box)!.masterKey)).toBe(hex(h.masterKey));
  });

  test("a box whose e-mail part isn't well formed doesn't open, even sealed with the right secret", async () => {
    // sealed by hand around a damaged plaintext (what a broken or old web would send)
    const { sealV3Ad } = await import("./sealed");
    const { CTX, subkey } = await import("./kdf");
    const secret = s.randombytes_buf(32);
    const phone = handoffKeyPair(s);
    const enc = new TextEncoder();
    const bindKey = subkey(s, secret, CTX.pairSeal, 1);
    const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
    const z = Uint8Array.of(0);
    const bind = s.crypto_generichash(32, cat(enc.encode("cipherfilm/pair/seal/v1"), z, enc.encode(ID), z, phone.pk), bindKey);
    const ad = cat(enc.encode("sealed/pair"), z, enc.encode(ID), z, bind);
    const body = (version: number, n: number, email: Uint8Array, tail = 254 - email.length) =>
      cat(Uint8Array.of(version), s.randombytes_buf(32), s.randombytes_buf(32), s.from_hex(USER), Uint8Array.of(n), email, new Uint8Array(Math.max(0, tail)));
    const good = enc.encode("anna@example.org");
    expect(openHandover(s, secret, ID, phone, sealV3Ad(s, body(2, good.length, good), phone.pk, ad))?.email).toBe("anna@example.org");
    const junkTail = body(2, good.length, good);
    junkTail[junkTail.length - 1] = 1;
    for (const bad of [
      body(1, good.length, good), // the old version
      body(2, good.length - 1, good), // the length doesn't cover the address
      body(2, 255, good),
      junkTail, // not zero after the address
      body(2, 2, enc.encode("ab")),
      body(2, 3, Uint8Array.of(0xc3, 0x28, 0x40)), // not UTF-8
      body(2, 16, enc.encode("Anna@Example.org")), // not normalised
    ]) expect(openHandover(s, secret, ID, phone, sealV3Ad(s, bad, phone.pk, ad))).toBeNull();
  });
});

// The MAC and the code were checked against a separate implementation (Python's hashlib BLAKE2b, with the KDF as
// keyed BLAKE2b over salt = id and personalisation = context, docs/CRYPTO.md section 10); the box is libsodium's X-Wing
// with the fixed seed. pk and box are BLAKE2b-256 hashes of the bytes.
const VECTOR = {
  pk: "fce9e53d149a67e8915aaee35ada00eedc65f32f2df0881ee36d893904544979",
  mac: "b3c26f1c0a1a7e58ec316267df88423aedd1a848b0c7f0c1a5dd033b6cc4db08",
  code: "218793",
  box: "3fb0386f49a8d5da3b16754486603ff35902dfe9b56631b8e02e6a165b171447",
  boxTail: "29f3f10db2caa351a46b69cd28de8dedc6886df78574e1e7",
};

describe("the QR code's address", () => {
  test("round trip", () => {
    const secret = s.randombytes_buf(32);
    const link = pairLink(s, "https://photos.example.org", ID, secret);
    // plain text, no address the phone's camera app would hand to an app
    expect(link).toMatch(/^CIPHERFILM PAIR1 https:\/\/photos\.example\.org [0-9a-f]{32} [A-Za-z0-9_-]{43}$/);
    const back = parsePairLink(s, link)!;
    expect(back.origin).toBe("https://photos.example.org");
    expect(back.id).toBe(ID);
    expect(hex(back.secret)).toBe(hex(secret));
    // an older web's address, scanned in the app
    const old = `cipherfilm://pair?h=${encodeURIComponent("https://photos.example.org")}&p=${ID}&s=${s.to_base64(secret, s.base64_variants.URLSAFE_NO_PADDING)}`;
    expect(hex(parsePairLink(s, old)!.secret)).toBe(hex(secret));
    expect(parsePairLink(s, old.replace("cipherfilm://", "cipherfilm-test://"))?.id).toBe(ID);
    expect(parsePairLink(s, pairLink(s, "https://Photos.Example.org:8443", ID, secret))?.origin).toBe("https://photos.example.org:8443");
    expect(parsePairLink(s, pairLink(s, "https://[fd00::1]:8443", ID, secret))?.origin).toBe("https://[fd00::1]:8443");
  });

  test("anything but exactly such an address is refused", () => {
    const secret = s.randombytes_buf(32);
    const sec = s.to_base64(secret, s.base64_variants.URLSAFE_NO_PADDING);
    const q = (h: string, p = ID, x = sec) => `cipherfilm://pair?h=${encodeURIComponent(h)}&p=${p}&s=${x}`;
    expect(parsePairLink(s, q("https://photos.example.org"))).not.toBeNull();
    for (const bad of [
      q("http://photos.example.org"), q("https://photos.example.org/path"), q("https://user@photos.example.org"),
      q("https://photos.example.org?x=1"), q("javascript:alert(1)"), q("https://"), q("https://photos.example.org:0"),
      q("https://photos.example.org:70000"), q("https://photos.example.org", "XYZ"), q("https://photos.example.org", ID, sec.slice(1)),
      q("https://photos.example.org") + "&s=" + sec, q("https://photos.example.org") + "&x=1", q("https://photos.example.org") + "#f",
      `https://photos.example.org/pair?h=x&p=${ID}&s=${sec}`, `otherapp://pair?h=x&p=${ID}&s=${sec}`, `cipherfilm://passkey?h=x&p=${ID}&s=${sec}`,
      "", "hello",
      `CIPHERFILM PAIR1 http://photos.example.org ${ID} ${sec}`, `CIPHERFILM PAIR1 https://photos.example.org ${ID}`,
      `CIPHERFILM PAIR1 https://photos.example.org ${ID} ${sec} x`, `CIPHERFILM PAIR1 https://photos.example.org  ${ID} ${sec}`,
      `CIPHERFILM PAIR2 https://photos.example.org ${ID} ${sec}`, `cipherfilm pair1 https://photos.example.org ${ID} ${sec}`,
      `CIPHERFILM PAIR1 https://photos.example.org/x ${ID} ${sec}`, `CIPHERFILM PAIR1 https://photos.example.org XYZ ${sec}`,
      `CIPHERFILM PAIR1 https://photos.example.org ${ID} ${sec.slice(1)}`,
    ]) expect(parsePairLink(s, bad), bad).toBeNull();
    expect(() => pairLink(s, "http://x.org", ID, secret)).toThrow();
    expect(httpsOrigin("https://x.org/")).toBe("https://x.org");
    expect(httpsOrigin("https://x.org:443")).toBe("https://x.org");
    expect(httpsOrigin("https://-x.org")).toBe("");
  });
});
