import { getSumo } from "./sodium-sumo";
import { deriveFromPassword, KdfMemoryError, KdfParams, pwhash32 } from "./kdf";

type Req = { password: string; params: KdfParams } | { password: string; raw: { salt: Uint8Array; ops: number; mem: number } };

self.onmessage = async (e: MessageEvent<Req>) => {
  // a dedicated worker only hears from the page that created it (origin empty); refuse anything else
  if (e.origin && e.origin !== self.location.origin) return;
  try {
    if (typeof e.data?.password !== "string") throw new Error("bad request");
    const s = await getSumo();
    if ("raw" in e.data) {
      const { salt, ops, mem } = e.data.raw;
      const out = pwhash32(s, e.data.password, salt, ops, mem);
      (self as any).postMessage({ ok: true, out }, [out.buffer]);
      return;
    }
    if (!e.data.params) throw new Error("bad request");
    const { authKey, kek } = deriveFromPassword(s, e.data.password, e.data.params);
    (self as any).postMessage({ ok: true, authKey, kek }, [authKey.buffer, kek.buffer]);
  } catch (err) {
    // only whether Argon2 ran out of memory goes back (kdf-async.ts says so to the person), nothing of the password
    (self as any).postMessage({ ok: false, memory: err instanceof KdfMemoryError });
  }
};
