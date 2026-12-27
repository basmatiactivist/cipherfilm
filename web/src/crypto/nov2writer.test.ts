// @ts-nocheck (uses Node APIs; only ever runs under vitest, never in the browser build)
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as item from "./item";
import * as search from "./search";

// No app writes version 2 (sealed to the X25519 key alone) any more (docs/CRYPTO.md section 3): the shared crypto code
// has no such writer, and no app file (web or Android) seals anything with crypto_box_seal or imports the test-only
// writers of v2fixture.ts. Readers still open version 2 (crypto.test.ts, xwing.test.ts). Two places may name it: the
// Android binding of libsodium, and the passkey hand-off page's answer to a 2.15.0 app (handoff.ts), a one-time key
// kept for that release only and removed in the next (docs/CRYPTO.md). The two stand-in servers of the sharing tests seal
// the first-signing-key challenge as the real server does (server/sharekeys.go); no app code runs them.
const ALLOWED = new Set([
  "mobile/src/crypto/libsodium.ts",
  "web/src/crypto/handoff.ts",
  "web/src/share/fakeserver.ts",
  "web/src/share/testserver.ts",
]);
const root = join(__dirname, "..", "..", "..");
function files(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) && n !== "v2fixture.ts") out.push(p);
  }
  return out;
}

describe("no version 2 writer", () => {
  it("the shared crypto code exports none", () => {
    expect("sealItemKey" in item).toBe(false);
    expect("sealIndexEntry" in search).toBe(false);
  });

  it("no app code seals with crypto_box_seal or uses the test-only writers", () => {
    const found: string[] = [];
    // make test-web mounts web/ alone; the CI web job and a full checkout check mobile/src too
    for (const dir of ["web/src", "mobile/src"].filter((d) => existsSync(join(root, d)))) {
      for (const f of files(join(root, dir))) {
        const rel = dir + f.slice(join(root, dir).length); // as in a full checkout, also when web/ is mounted alone
        const code = readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
        if (/v2fixture/.test(code) || (!ALLOWED.has(rel) && /crypto_box_seal\s*\(/.test(code))) found.push(rel);
      }
    }
    expect(found).toEqual([]);
  });
});
