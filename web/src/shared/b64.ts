// Base64 on atob/btoa, for the places that work without libsodium (WebAuthn's buffers, the Android app's passkey
// hand-off): web/src/passkeys.ts, mobile/src/passkeyHandoff.ts (@shared/b64). Everything with
// libsodium at hand uses its b64/unb64 (crypto/sodium.ts). search/explicit.ts keeps its own decoder on purpose: it
// skips what isn't base64 where atob would throw.

/** Plain base64 (with padding) to bytes. */
export const fromB64 = (s: string): Uint8Array<ArrayBuffer> => {
  const b = atob(s);
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
};

/** Bytes to plain base64, with padding. */
export const toB64 = (u: Uint8Array): string => {
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s);
};

/** Base64url, padded or not, to bytes. */
export const fromB64u = (s: string): Uint8Array<ArrayBuffer> => fromB64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));

/** Bytes to base64url without padding. */
export const toB64u = (buf: ArrayBuffer | ArrayBufferView): string => {
  const u = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return toB64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
