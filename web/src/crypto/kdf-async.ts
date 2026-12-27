import { deriveFromPassword, KdfMemoryError, KdfParams, pwhash32 } from "./kdf";

/** The worker's failure as the person is told it: Argon2 short of memory (KdfMemoryError), or the worker itself failed. */
export const workerFailure = (memory: unknown): Error =>
  memory === true ? new KdfMemoryError() : new Error("The password couldn't be checked in this browser. Reload the page and try again.");

// Kept apart from kdf.ts: the worker imports kdf.ts, and must not pull in the code that creates the worker.
/** Same as deriveFromPassword, but off the main thread in browsers so the page stays responsive during Argon2. */
export async function deriveAsync(password: string, p: KdfParams): Promise<{ authKey: Uint8Array; kek: Uint8Array }> {
  // in Node (tests, the test-account script in mobile/dev, which runs without Vite and so without import.meta.env);
  // the build drops this branch, so no second copy of the sumo build lands next to the worker
  if ((import.meta as unknown as { env?: { MODE: string } }).env?.MODE !== "production" && typeof Worker === "undefined") return deriveFromPassword(await (await import("./sodium-sumo")).getSumo(), password, p);
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./kdf.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      w.terminate();
      e.data.ok ? resolve({ authKey: e.data.authKey, kek: e.data.kek }) : reject(workerFailure(e.data.memory));
    };
    w.onerror = () => { w.terminate(); reject(workerFailure(false)); };
    w.postMessage({ password, params: p });
  });
}

/** Argon2id over an already normalised password (share link passwords), off the main thread in browsers. */
export async function pwhashAsync(password: string, salt: Uint8Array, ops: number, mem: number): Promise<Uint8Array> {
  if ((import.meta as unknown as { env?: { MODE: string } }).env?.MODE !== "production" && typeof Worker === "undefined") return pwhash32(await (await import("./sodium-sumo")).getSumo(), password, salt, ops, mem);
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./kdf.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      w.terminate();
      e.data.ok ? resolve(e.data.out) : reject(workerFailure(e.data.memory));
    };
    w.onerror = () => { w.terminate(); reject(workerFailure(false)); };
    w.postMessage({ password, raw: { salt, ops, mem } });
  });
}
