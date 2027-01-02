import { describe, expect, it } from "vitest";
import { de } from "./i18n.de";
import { currentLang, detectLang, refreshLang, setLang, subscribeLang, t, tn } from "./i18n";

// every literal handed to t() or tn() in the app, read from the source (Vite reads the files: no Node types here)
declare global { interface ImportMeta { glob(pattern: string[], o: { query: "?raw"; import: "default"; eager: true }): Record<string, string> } }
const sources = Object.values(import.meta.glob(["./**/*.{ts,tsx}", "!./**/*.test.ts", "!./i18n*.ts", "!./i18n/**"], { query: "?raw", import: "default", eager: true }));
function literals(src: string): string[] {
  const out: string[] = [];
  const str = String.raw`("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`;
  for (const m of src.matchAll(new RegExp(String.raw`\bt\(\s*` + str, "g"))) out.push(m[1]);
  for (const m of src.matchAll(new RegExp(String.raw`\btn\(\s*[^,]+,\s*` + str + String.raw`\s*,\s*` + str, "g"))) out.push(m[1], m[2]);
  return out.map(unquote);
}

// a JS string literal's text, either quote: the escapes the app's texts use, read one by one (no re-quoting)
const ESC: Record<string, string> = { n: "\n", t: "\t", "\\": "\\", '"': '"', "'": "'" };
function unquote(q: string): string {
  return q.slice(1, -1).replace(/\\(.)/g, (_m, c: string) => ESC[c] ?? c);
}

describe("i18n", () => {
  it("has German for every text the app shows through t() and tn()", () => {
    const missing = new Set<string>();
    let count = 0;
    for (const src of sources) for (const s of literals(src)) { count++; if (!(s in de)) missing.add(s); }
    expect(count).toBeGreaterThan(0);
    expect([...missing]).toEqual([]);
  });

  it("keeps the placeholders of every German text", () => {
    const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
    const wrong = Object.entries(de).filter(([en, g]) => names(en) !== names(g)).map(([en]) => en);
    expect(wrong).toEqual([]);
  });

  it("addresses the person as Sie in every German text, never du", () => {
    // pronouns of du/ihr, and the du imperatives of the verbs the app's texts begin sentences with
    const du = /\b(du|dich|dir|dein|deine|deinen|deinem|deiner|deines|euch|euer|eure)\b/i;
    const imperative = /(^|[.!?:]\s+)(Öffne|Tippe|Wähle|Entsperre|Melde|Gib|Schalte|Lege|Prüfe|Versuche|Mach|Erlaube|Teile|Sieh)\s/;
    const wrong = Object.entries(de).filter(([, g]) => du.test(g) || imperative.test(g)).map(([en]) => en);
    expect(wrong).toEqual([]);
  });

  it("picks German only for German locales and fills placeholders", () => {
    expect(detectLang("de-CH")).toBe("de");
    expect(detectLang("de")).toBe("de");
    expect(detectLang("en-US")).toBe("en");
    expect(detectLang("fr-FR")).toBe("en");
    setLang("en");
    expect(t("x {n} y", { n: 3 })).toBe("x 3 y");
    expect(t("action|Trash")).toBe("Trash");
    expect(tn(1, "{n} photo", "{n} photos")).toBe("1 photo");
    setLang("de");
    expect(t("not translated")).toBe("not translated");
    expect(t("action|Trash")).toBe("Löschen");
    expect(t("Trash")).toBe("Papierkorb");
    setLang("en");
  });
});

describe("a language change while the app runs", () => {
  it("is taken up when the app asks again, tells the root once, and the words follow at once", () => {
    setLang("en");
    let told = 0;
    const off = subscribeLang(() => told++);
    expect(refreshLang(() => "en-GB")).toBe(false); // still English: nothing renders again
    expect(told).toBe(0);
    expect(refreshLang(() => "de-AT")).toBe(true); // changed in Android's settings
    expect(currentLang()).toBe("de");
    expect(told).toBe(1);
    expect(t("Trash")).toBe("Papierkorb");
    expect(refreshLang(() => "de-DE")).toBe(false); // the same language again
    expect(told).toBe(1);
    setLang("de"); // no change: no render
    expect(told).toBe(1);
    expect(refreshLang(() => "fr-FR")).toBe(true); // anything else is English
    expect(t("Trash")).toBe("Trash");
    expect(told).toBe(2);
    off();
    setLang("de");
    expect(told).toBe(2); // unsubscribed
    setLang("en");
  });

  it("falls back to the JavaScript engine's language when the native side can't say", () => {
    setLang("de");
    const engine = detectLang();
    refreshLang(() => null);
    expect(currentLang()).toBe(engine);
    refreshLang(() => { throw new Error("no native module"); });
    expect(currentLang()).toBe(engine);
    refreshLang(); // in plain Node there is no native module either
    expect(currentLang()).toBe(engine);
    setLang("en");
  });
});


// ---- the other way round: every German text is still used somewhere ----

/** The string literals of a TypeScript source (comments and regular expressions skipped; template literals only
 *  without ${…}), so a key counts as used also when the code hands t() a variable (t(x.label)). */
function stringLiterals(src: string): string[] {
  const out: string[] = [];
  let i = 0, prev = "";
  const esc = (c: string) => ESC[c] ?? c;
  const quoted = (q: string) => {
    let s = "";
    for (i++; i < src.length && src[i] !== q; i++) {
      if (src[i] === "\\") s += esc(src[++i]);
      else if (src[i] === "\n" && q !== "`") break;
      else if (q === "`" && src[i] === "$" && src[i + 1] === "{") { i += 2; code(true); i--; s += "\u0000"; }
      else s += src[i];
    }
    i++;
    if (!s.includes("\u0000")) out.push(s);
    prev = "a";
  };
  const code = (inner: boolean) => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i], d = src[i + 1];
      if (inner && c === "}" && depth === 0) { i++; return; }
      if (c === "/" && d === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 2; continue; }
      if (c === '"' || c === "'" || c === "`") { quoted(c); continue; }
      if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%~^".includes(prev))) { // a regular expression
        let cls = false;
        for (i++; i < src.length && (cls || src[i] !== "/") && src[i] !== "\n"; i++) { if (src[i] === "\\") i++; else if (src[i] === "[") cls = true; else if (src[i] === "]") cls = false; }
        for (i++; /[a-z]/.test(src[i] ?? ""); i++);
        prev = "a";
        continue;
      }
      if (c === "{") depth++;
      if (c === "}") depth--;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  };
  code(false);
  return out;
}

async function otherSources(): Promise<{ shared: string[]; server: string[] }> {
  // @ts-ignore: runs in Node (vitest), where the app's types have no node:fs
  const { readFileSync, readdirSync } = await import("node:fs");
  const read = (dir: URL, keep: (f: string) => boolean): string[] =>
    (readdirSync(dir, { recursive: true }) as string[]).filter(keep).map((f) => readFileSync(new URL(f, dir), "utf8"));
  // the web client's code the app runs too (the aliases in tsconfig.json), and the native module's wrapper
  const shared = ["crypto", "places", "memories", "cleanup", "edit", "search", "motion"]
    .flatMap((d) => read(new URL(`../../web/src/${d}/`, import.meta.url), (f) => /\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)));
  shared.push(...read(new URL("../modules/cf-native/src/", import.meta.url), (f) => f.endsWith(".ts")));
  // the server's messages: api.ts shows them through t(), as a sentence
  const server = read(new URL("../../server/", import.meta.url), (f) => f.endsWith(".go") && !f.endsWith("_test.go") && !f.includes("/"));
  return { shared, server };
}

describe("i18n, the other way round", () => {
  it("uses every German text: in the app's code, the shared web code it runs, or as a server message", async () => {
    const { shared, server } = await otherSources();
    const used = new Set([...sources, ...shared].flatMap(stringLiterals));
    const sentence = (s: string) => s[0].toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? "" : ".");
    for (const src of server) for (const m of src.matchAll(/"((?:[^"\\\n]|\\.)+)"/g)) { used.add(m[1]); used.add(sentence(m[1])); }
    expect(used.size).toBeGreaterThan(1000);
    expect(Object.keys(de).filter((k) => !used.has(k))).toEqual([]);
  });
});
