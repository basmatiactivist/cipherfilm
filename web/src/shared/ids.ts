// Ids as the server makes and accepts them: 16 random bytes as 32 lowercase hex (items, albums, shares, links).

/** `bytes` random bytes as lowercase hex, from the platform's secure random source. */
export const randomHex = (bytes: number): string => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

/** 32 lowercase hex: nothing else goes into a request path. */
export const HEX_ID = /^[0-9a-f]{32}$/;
export const isHexId = (id: unknown): id is string => typeof id === "string" && HEX_ID.test(id);
