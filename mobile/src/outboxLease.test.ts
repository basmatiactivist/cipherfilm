import { afterEach, describe, expect, it, vi } from "vitest";

// A small file tree in memory standing in for expo-file-system: paths of folders and files under the cache.
const fs = vi.hoisted(() => ({ dirs: new Set<string>(), files: new Map<string, string>() }));
vi.mock("expo-file-system", () => {
  const join = (a: any, b?: string) => (b === undefined ? String(a) : `${typeof a === "string" ? a : a.uri}/${b}`);
  class Directory {
    uri: string;
    constructor(a: any, b?: string) { this.uri = join(a, b); }
    get exists() { return fs.dirs.has(this.uri); }
    create() { fs.dirs.add(this.uri); }
    delete() {
      for (const d of [...fs.dirs]) if (d === this.uri || d.startsWith(this.uri + "/")) fs.dirs.delete(d);
      for (const f of [...fs.files.keys()]) if (f.startsWith(this.uri + "/")) fs.files.delete(f);
    }
    list() {
      const kids = (p: string) => p.startsWith(this.uri + "/") && !p.slice(this.uri.length + 1).includes("/");
      return [...[...fs.dirs].filter(kids).map((d) => new Directory(d)), ...[...fs.files.keys()].filter(kids).map((f) => new File(f))];
    }
  }
  class File {
    uri: string;
    constructor(a: any, b?: string) { this.uri = join(a, b); }
    get exists() { return fs.files.has(this.uri); }
    create() { fs.files.set(this.uri, ""); }
    write(s: string) { fs.files.set(this.uri, s); }
    delete() { fs.files.delete(this.uri); }
  }
  return { Directory, File, Paths: {} };
});

const { Directory } = await import("expo-file-system");
const { BEAT_MS, forgetHolds, holdOutbox, LEASE, MAX_MS, pruneOutbox, anyHeld } = await import("./outboxLease");

const ROOT = "cache/cf-out";
const folder = (path: string, file = "photo.jpg") => {
  const d = new Directory(`${ROOT}/${path}`);
  for (let p = ROOT; ; ) { fs.dirs.add(p); const rest = d.uri.slice(p.length + 1); if (!rest) break; p += "/" + rest.split("/")[0]; }
  fs.files.set(`${d.uri}/${file}`, "plaintext");
  return d;
};
const exists = (path: string) => fs.dirs.has(`${ROOT}/${path}`);

afterEach(() => { forgetHolds(); fs.dirs.clear(); fs.files.clear(); vi.useRealTimers(); });

describe("the outbox while an upload or an edit reads from it", () => {
  it("keeps a folder still in use and removes everything else", () => {
    const busy = folder("create/aaaa", "Collage.jpg");
    folder("create/bbbb");
    folder("edit/cccc");
    folder("0123share");
    const release = holdOutbox(busy);
    expect(fs.files.has(`${busy.uri}/${LEASE}`)).toBe(true);
    pruneOutbox(new Directory(ROOT));
    expect(exists("create/aaaa")).toBe(true);
    expect(fs.files.get(`${busy.uri}/Collage.jpg`)).toBe("plaintext");
    expect(exists("create/bbbb")).toBe(false);
    expect(exists("edit")).toBe(false);
    expect(exists("0123share")).toBe(false);
    expect(anyHeld()).toBe(true);
    release();
  });

  it("removes a folder once its upload is over", () => {
    const d = folder("create/aaaa");
    const release = holdOutbox(d);
    release();
    expect(fs.files.has(`${d.uri}/${LEASE}`)).toBe(false);
    expect(anyHeld()).toBe(false);
    pruneOutbox(new Directory(ROOT));
    expect(fs.dirs.has(ROOT)).toBe(false);
  });

  it("removes a crashed run's folder: a lease file without a hold in this app", () => {
    const d = folder("edit/dddd");
    fs.files.set(`${d.uri}/${LEASE}`, JSON.stringify({ started: Date.now(), beat: Date.now() }));
    pruneOutbox(new Directory(ROOT));
    expect(exists("edit/dddd")).toBe(false);
  });

  it("removes a folder whose lease is older than a day, renewed or not", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
    const d = folder("create/eeee");
    const t0 = Date.now();
    holdOutbox(d);
    vi.advanceTimersByTime(BEAT_MS);
    expect(JSON.parse(fs.files.get(`${d.uri}/${LEASE}`)!).beat).toBe(Date.now()); // renewed for the native sweep
    pruneOutbox(new Directory(ROOT), t0 + MAX_MS - 1);
    expect(exists("create/eeee")).toBe(true);
    pruneOutbox(new Directory(ROOT), t0 + MAX_MS);
    expect(exists("create/eeee")).toBe(false);
  });

  it("empties everything at a lock (holds forgotten)", () => {
    holdOutbox(folder("create/ffff"));
    forgetHolds();
    pruneOutbox(new Directory(ROOT));
    expect(fs.dirs.has(ROOT)).toBe(false);
  });
});
