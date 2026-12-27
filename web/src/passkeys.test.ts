import { describe, expect, it } from "vitest";
import { creationOptions, HANDOFF_USER_NAME, handoffFits, handoffReturn, handoffWarning, passkeyFailure, readHandoff, requestOptions, suggestName, toB64u, unlocks, UPDATE_APP } from "./passkeys";

// The conversions between the server's WebAuthn JSON and what the browser takes, and the Android app's hand-off.
/** a user handle as the server makes it: the account id (32 hex characters), base64url */
const HANDLE = toB64u(new TextEncoder().encode("0123456789abcdef0123456789abcdef"));
const bytes = (b: BufferSource) => Array.from(new Uint8Array(b instanceof ArrayBuffer ? b : b.buffer));

describe("passkey options", () => {
  it("turns the server's base64url fields into bytes, keeping the rest", () => {
    const c = creationOptions({ challenge: "AQID", rp: { id: "photos.test", name: "Cipherfilm" }, user: { id: "_-8", name: "a@x.org", displayName: "a@x.org" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], excludeCredentials: [{ type: "public-key", id: "BAU" }] });
    expect(bytes(c.challenge)).toEqual([1, 2, 3]);
    expect(bytes(c.user.id)).toEqual([255, 239]);
    expect(bytes(c.excludeCredentials![0].id)).toEqual([4, 5]);
    expect(c.rp.id).toBe("photos.test");
    // PRF asked for at creation, so the passkey can unlock later; nothing else the server might add
    expect(creationOptions({ challenge: "AQID", user: { id: "AQ" }, extensions: { credProps: true } }).extensions).toEqual({ prf: {} });
    const r = requestOptions({ challenge: "AQID", rpId: "photos.test", allowCredentials: [{ type: "public-key", id: "BAU", transports: ["internal"] }] });
    expect(bytes(r.challenge)).toEqual([1, 2, 3]);
    expect(bytes(r.allowCredentials![0].id)).toEqual([4, 5]);
    expect(r.allowCredentials![0].transports).toEqual(["internal"]);
    expect(requestOptions({ challenge: "AQID" }).allowCredentials).toBeUndefined();
  });

  it("asks for the PRF secret only with this app's own salt, never the server's", () => {
    const o = { challenge: "AQID", extensions: { prf: { eval: { first: "BAU" } } } };
    expect(requestOptions(o).extensions).toBeUndefined();
    const salt = new Uint8Array([9, 9]);
    const r = requestOptions(o, salt) as unknown as { extensions: { prf: { eval: { first: Uint8Array } } } };
    expect(Array.from(r.extensions.prf.eval.first)).toEqual([9, 9]);
  });

  it("encodes base64url without padding", () => {
    expect(toB64u(new Uint8Array([255, 239]))).toBe("_-8");
    expect(toB64u(new Uint8Array([1, 2, 3]).buffer)).toBe("AQID");
  });

  it("says in plain words why no passkey came", () => {
    expect(passkeyFailure(Object.assign(new Error("x"), { name: "NotAllowedError" })).message).toMatch(/No passkey was used/);
    expect(passkeyFailure(Object.assign(new Error("x"), { name: "InvalidStateError" })).message).toMatch(/already added/);
    expect(passkeyFailure(new Error("other")).message).toBe("other");
  });

  it("suggests a name from the device", () => {
    expect(suggestName("Mozilla/5.0 (Linux; Android 16; Pixel 9)")).toBe("Passkey on Android");
    expect(suggestName("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)")).toBe("Passkey on Mac");
    expect(suggestName("curl")).toBe("Passkey");
  });
});

describe("the apps' hand-off", () => {
  it("reads what the app sends in the fragment, and nothing else", () => {
    const h = { op: "get", options: { challenge: "AQID", rpId: "photos.test", allowCredentials: [{ id: "k", type: "public-key" }] } };
    const frag = "#" + toB64u(new TextEncoder().encode(JSON.stringify(h)));
    expect(readHandoff(frag)).toBeNull(); // no app named: no address to answer (the discontinued Mac app's form)
    expect(readHandoff("#" + toB64u(new TextEncoder().encode(JSON.stringify({ ...h, app: "android" }))))).toEqual({ ...h, app: "android" });
    expect(readHandoff("#" + toB64u(new TextEncoder().encode(JSON.stringify({ op: "steal", options: { challenge: "x" } }))))).toBeNull();
    expect(readHandoff("#not-base64-json")).toBeNull();
    expect(readHandoff("")).toBeNull();
  });

  it("answers to the Android app's own address", () => {
    const back = handoffReturn({ id: "k" }, "", "android");
    expect(back.startsWith("cipherfilm://passkey#")).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(back.split("#")[1].replace(/-/g, "+").replace(/_/g, "/") + "=="), (c) => c.charCodeAt(0))))).toEqual({ id: "k" });
    expect(handoffReturn(null, "", "android")).toBe("cipherfilm://passkey#error=cancelled");
  });

  const frag = (x: unknown) => "#" + toB64u(new TextEncoder().encode(JSON.stringify(x)));
  it("knows which app asked, and only the known ones", () => {
    const base = { op: "create", options: { challenge: "AQID", rp: { id: "photos.test" }, user: { id: HANDLE } } };
    for (const app of ["android", "android-test"] as const) expect(readHandoff(frag({ ...base, app }))).toEqual({ ...base, options: { ...base.options, user: { id: HANDLE, name: "Cipherfilm", displayName: "Cipherfilm" }, attestation: "none" }, app });
    // "mac": the discontinued Mac app's custom scheme, which any app on a Mac could claim, is never answered any more
    for (const app of ["mac", "ios", "", "cipherfilm://evil", null, 1, {}, "__proto__", "toString"]) expect(readHandoff(frag({ ...base, app }))).toBeNull();
  });

  it("answers each app at its own fixed address", () => {
    expect(handoffReturn(null, "cancelled", "android")).toBe("cipherfilm://passkey#error=cancelled");
    expect(handoffReturn(null, "no passkey", "android-test")).toBe("cipherfilm-test://passkey#error=no%20passkey");
    expect(handoffReturn({ id: "k" }, "", "android")).toBe("cipherfilm://passkey#" + toB64u(new TextEncoder().encode(JSON.stringify({ id: "k" }))));
    // a return address in the hand-off is never used
    const h = readHandoff(frag({ op: "get", options: { challenge: "x", allowCredentials: [{ id: "k", type: "public-key" }] }, app: "android", return: "https://evil.test/" }))!;
    expect(h).toEqual({ op: "get", options: { challenge: "x", allowCredentials: [{ id: "k", type: "public-key" }] }, app: "android" });
    expect(handoffReturn(null, "", h.app)).toBe("cipherfilm://passkey#error=cancelled");
  });
});

describe("the hand-off page and links made by someone else", () => {
  const frag = (h: unknown) => "#" + toB64u(new TextEncoder().encode(JSON.stringify(h)));
  it("asks the browser only for the fields the server sets", () => {
    const h = readHandoff(frag({ op: "create", app: "android", options: {
      challenge: "c", rp: { id: "photos.example.org", name: "Cipherfilm", icon: "x" }, user: { id: HANDLE, name: "a@b", displayName: "A", extra: 1 },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], attestation: "direct", extensions: { prf: {} }, hints: ["hybrid"],
    } }))!;
    expect(h.options).toEqual({ challenge: "c", rp: { id: "photos.example.org", name: "Cipherfilm" }, user: { id: HANDLE, name: "Cipherfilm", displayName: "Cipherfilm" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], attestation: "none" });
    const g = readHandoff(frag({ op: "get", app: "android", options: { challenge: "c", rpId: "photos.example.org", allowCredentials: [{ id: "k", type: "public-key" }], extensions: { appid: "https://evil" }, mediation: "silent" } }))!;
    expect(g.options).toEqual({ challenge: "c", rpId: "photos.example.org", allowCredentials: [{ id: "k", type: "public-key" }] });
  });
  it("gives the Android app's state back with the answer, and takes only a plain state", () => {
    const st = "AbCdEfGhIjKlMnOpQr_-12";
    const h = readHandoff(frag({ op: "get", app: "android", state: st, options: { challenge: "c", allowCredentials: [{ id: "k", type: "public-key" }] } }))!;
    expect(h.state).toBe(st);
    expect(handoffReturn(null, "cancelled", "android", st)).toBe(`cipherfilm://passkey#s=${st}&error=cancelled`);
    expect(handoffReturn({ id: "k" }, "", "android", st)).toBe(`cipherfilm://passkey#s=${st}&a=` + toB64u(new TextEncoder().encode(JSON.stringify({ id: "k" }))));
    for (const bad of ["short", "has space and is long enough", "a&b=cdefghijklmnopq", 7]) {
      expect(readHandoff(frag({ op: "get", app: "android", state: bad, options: { challenge: "c", allowCredentials: [{ id: "k", type: "public-key" }] } }))).toBeNull();
    }
  });

  it("never takes a passkey's user name from the link, and its handle only in the server's form (audit #39)", () => {
    // a link someone else wrote can't plant a passkey under a name of its choice, nor for a handle the server never makes
    const make = (user: unknown) => readHandoff(frag({ op: "create", app: "android", options: { challenge: "c", rp: { id: "photos.test" }, user } }));
    const h = make({ id: HANDLE, name: "support@evil.test", displayName: "Your bank" })!;
    expect(h.options.user).toEqual({ id: HANDLE, name: HANDOFF_USER_NAME, displayName: HANDOFF_USER_NAME });
    expect(make({ name: "x" })).toBeNull();
    expect(make(undefined)).toBeNull();
    for (const id of ["u", toB64u(new TextEncoder().encode("A".repeat(32))), toB64u(new TextEncoder().encode("0".repeat(31))), HANDLE + "A", 5]) expect(make({ id })).toBeNull();
    expect(handoffWarning(h)).toBe("creates");
  });

  it("an unlock with only the X25519 key (an app of 2.15.0 or older) is never answered: the app is told to update", () => {
    const key = "A".repeat(43);
    const old = readHandoff(frag({ op: "get", app: "android", pk: key, state: "s".repeat(16), options: { challenge: "c" } }))!;
    expect(old.tooOld).toBe(true);
    expect(unlocks(old)).toBe(false);
    expect(Object.keys(old)).not.toContain("pk");
    expect(handoffReturn(null, UPDATE_APP, old.app, old.state)).toBe(`cipherfilm://passkey#s=${"s".repeat(16)}&error=update_app`);
    // also with a passkey named (a second step): no older form is answered
    expect(readHandoff(frag({ op: "get", app: "android", pk: key, options: { challenge: "c", allowCredentials: [{ id: "k", type: "public-key" }] } }))?.tooOld).toBe(true);
    // the key's form is still checked; an unknown app or a create stays refused
    expect(readHandoff(frag({ op: "get", app: "mac", pk: key, options: { challenge: "c" } }))).toBeNull();
    expect(readHandoff(frag({ op: "create", app: "android", pk: key, options: { challenge: "c" } }))).toBeNull();
    expect(readHandoff(frag({ op: "get", app: "android", pk: "short", options: { challenge: "c" } }))).toBeNull();
  });

  it("the page never seals to the X25519 key: only X-Wing remains", async () => {
    const { getSodium } = await import("./crypto/sodium");
    const { handoffSeal, handoffKeyPair, openPrf } = await import("./crypto/handoff");
    const s = await getSodium();
    const secret = s.randombytes_buf(32);
    const x = handoffKeyPair(s);
    const c = s.crypto_box_keypair();
    expect(() => handoffSeal(s, secret, { pk: c.publicKey } as any)).toThrow();
    const both = handoffSeal(s, secret, { pk: c.publicKey, xpk: x.pk } as any);
    expect(Object.keys(both)).toEqual(["sealed_prf3"]);
    expect(s.to_hex(openPrf(s, both.sealed_prf3, x.sk)!)).toBe(s.to_hex(secret));
  });

  it("takes the one-time X-Wing key (xpk) only for a get and of the right length, the X25519 key next to it ignored (2.16 apps)", () => {
    const xpk = "B".repeat(1622), key = "A".repeat(43);
    const named = { challenge: "c", allowCredentials: [{ id: "k", type: "public-key" }] };
    const both = readHandoff(frag({ op: "get", app: "android", pk: key, xpk, options: { challenge: "c" } }))!;
    expect(both.xpk).toBe(xpk);
    expect(Object.keys(both)).not.toContain("pk");
    expect(both.tooOld).toBeUndefined();
    expect(unlocks(both)).toBe(true);
    // a sign-in by passkey alone with the X-Wing key alone (no older key) is an unlock as well
    const only = readHandoff(frag({ op: "get", app: "android", xpk, options: { challenge: "c" } }))!;
    expect(only.xpk).toBe(xpk);
    expect(handoffWarning(only)).toBe("unlocks");
    expect(readHandoff(frag({ op: "create", app: "android", xpk, options: { challenge: "c" } }))).toBeNull();
    for (const bad of ["B".repeat(1621), "B".repeat(1623), "B".repeat(1621) + "+", 7]) {
      expect(readHandoff(frag({ op: "get", app: "android", pk: key, xpk: bad, options: { challenge: "c" } }))).toBeNull();
    }
    expect(unlocks(readHandoff(frag({ op: "get", app: "android", options: named }))!)).toBe(false);
  });

  it("runs a sign-in by passkey alone only for an app that sent its one-time key", () => {
    const xpk = "B".repeat(1622);
    expect(readHandoff(frag({ op: "get", options: { challenge: "x", rpId: "photos.test" }, app: "android" }))).toBeNull();
    expect(readHandoff(frag({ op: "get", options: { challenge: "x", rpId: "photos.test", allowCredentials: [] }, app: "android" }))).toBeNull();
    expect(readHandoff(frag({ op: "get", options: { challenge: "x", rpId: "photos.test" }, app: "android", xpk }))?.xpk).toBe(xpk);
  });

  it("warns on every get that its answer can sign the app in, also when the link names a passkey", () => {
    const xpk = "B".repeat(1622);
    const named = { challenge: "x", rpId: "photos.test", allowCredentials: [{ id: "k", type: "public-key" }] };
    expect(handoffWarning(readHandoff(frag({ op: "get", options: named, app: "android" }))!)).toBe("signsIn");
    expect(handoffWarning(readHandoff(frag({ op: "get", options: named, app: "android", state: "s".repeat(16) }))!)).toBe("signsIn");
    expect(handoffWarning(readHandoff(frag({ op: "get", options: { challenge: "x" }, app: "android", xpk }))!)).toBe("unlocks");
    expect(handoffWarning(readHandoff(frag({ op: "create", options: { challenge: "x", user: { id: HANDLE } }, app: "android" }))!)).toBe("creates");
  });

  it("sends an answer back only to an app that can be on this device", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 Safari/605.1.15";
    const phone = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
    expect(handoffFits("android", phone)).toBe(true);
    expect(handoffFits("android-test", phone)).toBe(true);
    expect(handoffFits("android", mac)).toBe(false);
    expect(handoffFits("android", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(false);
    expect(handoffFits("mac" as never, mac)).toBe(false); // the discontinued Mac app: no answer from anywhere
  });
});
