import { beforeEach, describe, expect, it, vi } from "vitest";

// The uploads the app runs outside any screen (uploadJobs.ts): two at once, a second upload joins the first, a lock
// stops them and keeps the list, the originals go only on Remove from phone. The upload itself is a stand-in here.
const st = vi.hoisted(() => ({
  wipes: [] as ((how: string) => void)[],
  // each upload waits until the test lets it go: ok, or fails with the given error
  waiting: new Map<string, { ok: (id: string) => void; no: (e: unknown) => void; link: { pair?: { uri: string }; pairDone?: boolean } }>(),
  holds: 0,
  notified: [] as { title: string; text: string }[],
  trashed: [] as string[][],
  trashAnswer: true,
  pairs: [] as [number, number][],
  pendingAdd: [] as [string, string[]][],
  payloads: [] as { value: string }[],
  cleared: 0,
  safe: 0,
  refreshed: 0,
}));
vi.mock("react", () => ({ useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
vi.mock("expo-sharing", () => ({ getSharedPayloads: () => st.payloads, clearSharedPayloads: () => { st.cleared++; st.payloads = []; } }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({
  default: {
    backupNotify: (title: string, text: string) => { st.notified.push({ title, text }); },
    backupNotifyCancel: () => {},
    trashFromLibrary: async (uris: string[]) => { st.trashed.push(uris); return st.trashAnswer; },
  },
}));
vi.mock("./autolock", () => ({ away: <T>(f: () => Promise<T>) => f() }));
vi.mock("./livePairs", () => ({ livePairsOf: async () => st.pairs }));
vi.mock("./keepAlive", () => ({ keepRunning: () => { st.holds++; return true; }, letGo: () => { st.holds--; }, anyHolder: () => st.holds > 0 }));
vi.mock("./session", () => ({ session: () => ({ me: { user: { id: "alice" } } }), onWipe: (f: (how: string) => void) => { st.wipes.push(f); } }));
vi.mock("./freeSpaceOffer", () => ({
  updateOffer: async (f: (o: unknown) => unknown) => { f({}); },
  noteSafe: (_o: unknown, _u: string, n: number) => { st.safe += n; },
  noteRemoved: () => {},
}));
vi.mock("./libraryStore", () => ({ refreshLibrary: () => { st.refreshed++; } }));
vi.mock("./sharesStore", () => ({ setPendingAdd: (id: string, ids: string[]) => { st.pendingAdd.push([id, ids]); } }));
vi.mock("./upload", () => {
  class SignedOut extends Error { constructor(readonly locked = false) { super(locked ? "locked" : "signed out"); } }
  return {
    SignedOut,
    showUploads: () => {},
    uploadsSummary: (ok: number, failed: number, locked: boolean) => ({ title: locked ? "stopped" : failed ? "incomplete" : "done", text: `${ok}/${failed}` }),
    uploadShared: (f: { uri: string }, _p: unknown, signal: { cancelled: boolean }, link: { pair?: { uri: string } }) =>
      new Promise<string>((ok, no) => { st.waiting.set(f.uri, { ok, no, link }); void signal; }),
  };
});

import { dismissUploads, jobProgress, removable, removeFromPhone, resetUploadJobs, retryFailed, startUpload, stopUploads, uploadJobs, viewUploads } from "./uploadJobs";
import { SignedOut } from "./upload";

const file = (uri: string, deletable = true) => ({ uri, name: uri, size: 10, mime: "image/jpeg", deletable });
const tick = () => new Promise((r) => setTimeout(r, 0));
const states = () => uploadJobs()?.files.map((f) => `${f.file.uri}:${f.state}`);
async function finish(uri: string, ok = true, err: unknown = new Error("nope")) {
  const w = st.waiting.get(uri)!;
  st.waiting.delete(uri);
  if (ok) w.ok(`id-${uri}`); else w.no(err);
  await tick(); await tick();
}

beforeEach(() => {
  resetUploadJobs();
  Object.assign(st, { waiting: new Map(), holds: 0, notified: [], trashed: [], trashAnswer: true, pairs: [], pendingAdd: [], payloads: [], cleared: 0, safe: 0, refreshed: 0 });
});

describe("uploadJobs", () => {
  it("uploads two at once and holds the service until the last one", async () => {
    await startUpload([file("a"), file("b"), file("c")]);
    expect(states()).toEqual(["a:working", "b:working", "c:queued"]);
    expect(st.holds).toBe(1);
    await finish("a");
    expect(states()).toEqual(["a:done", "b:working", "c:working"]);
    await finish("b"); await finish("c");
    expect(uploadJobs()).toMatchObject({ running: false, finished: true, seen: false });
    expect(st.holds).toBe(0);
    expect(st.notified).toEqual([{ title: "done", text: "3/0" }]);
    expect(st.safe).toBe(3);
    expect(st.refreshed).toBe(1);
  });

  it("joins a second upload to the one running: one service, one notification for all", async () => {
    await startUpload([file("a")]);
    await startUpload([file("b"), file("a")]); // a is already there: not twice
    expect(states()).toEqual(["a:working", "b:working"]);
    expect(st.holds).toBe(1);
    await finish("a"); await finish("b");
    expect(st.notified).toEqual([{ title: "done", text: "2/0" }]);
  });

  it("a new upload after a finished one starts anew", async () => {
    await startUpload([file("a")]);
    await finish("a");
    await startUpload([file("b")]);
    expect(states()).toEqual(["b:working"]);
    expect(uploadJobs()?.running).toBe(true);
  });

  it("keeps running with nobody looking; the finish waits to be shown", async () => {
    const leave = viewUploads();
    await startUpload([file("a")]);
    leave(); // In the background
    await finish("a");
    expect(uploadJobs()).toMatchObject({ finished: true, seen: false }); // the dialog shows it
    const again = viewUploads(); // or the upload screen, opened again
    expect(uploadJobs()?.seen).toBe(true);
    again();
  });

  it("the finish counts as seen when the upload screen is open at that moment", async () => {
    const leave = viewUploads();
    await startUpload([file("a")]);
    await finish("a");
    expect(uploadJobs()?.seen).toBe(true);
    leave();
  });

  it("left with Back after the finish: the dialog still asks while there is something to decide", async () => {
    let leave = viewUploads();
    await startUpload([file("a")]);
    await finish("a");
    expect(uploadJobs()?.seen).toBe(true);
    leave();
    expect(uploadJobs()?.seen).toBe(false); // Remove from phone still offered
    leave = viewUploads();
    await removeFromPhone();
    leave();
    expect(uploadJobs()?.seen).toBe(true); // nothing left to decide
  });

  it("left with Back with nothing to decide: stays seen", async () => {
    const leave = viewUploads();
    await startUpload([file("a", false)]);
    await finish("a");
    leave();
    expect(uploadJobs()?.seen).toBe(true);
  });

  it("Done forgets the finish: leaving then brings nothing back", async () => {
    const leave = viewUploads();
    await startUpload([file("a")]);
    await finish("a");
    dismissUploads();
    leave();
    expect(uploadJobs()).toBeNull();
  });

  it("removes from the phone only the deletable files that went up, and only when asked", async () => {
    await startUpload([file("a"), file("b", false), file("c")]);
    await finish("a"); await finish("b"); await finish("c", false);
    expect(st.trashed).toEqual([]);
    expect(removable(uploadJobs()).map((f) => f.file.uri)).toEqual(["a"]);
    st.trashAnswer = false; // declined in Android's confirmation: still offered
    await removeFromPhone();
    expect(removable(uploadJobs()).map((f) => f.file.uri)).toEqual(["a"]);
    st.trashAnswer = true;
    await removeFromPhone();
    expect(st.trashed).toEqual([["a"], ["a"]]);
    expect(removable(uploadJobs())).toEqual([]); // not offered twice
    expect(states()).toContain("c:error"); // failed ones stay
  });

  it("tries the failed ones again", async () => {
    await startUpload([file("a"), file("b")]);
    await finish("a"); await finish("b", false);
    expect(uploadJobs()?.finished).toBe(true);
    retryFailed();
    expect(states()).toEqual(["a:done", "b:working"]);
    await finish("b");
    expect(states()).toEqual(["a:done", "b:done"]);
    expect(st.notified.at(-1)).toEqual({ title: "done", text: "1/0" });
  });

  it("a lock stops the rest with the locked message and keeps the list for after unlocking", async () => {
    await startUpload([file("a"), file("b"), file("c")]);
    await finish("a", false, new SignedOut(true));
    await finish("b", false, new SignedOut(true));
    expect(states()).toEqual(["a:error", "b:error", "c:error"]); // c never started
    expect(uploadJobs()?.files.every((f) => f.stopped)).toBe(true);
    expect(st.notified).toEqual([{ title: "stopped", text: "0/3" }]);
    st.wipes.forEach((f) => f("locked"));
    expect(uploadJobs()?.files.length).toBe(3);
    retryFailed();
    expect(states()).toEqual(["a:working", "b:working", "c:queued"]);
  });

  it("a sign-out forgets everything", async () => {
    await startUpload([file("a")]);
    st.wipes.forEach((f) => f("ended"));
    expect(uploadJobs()).toBeNull();
    await finish("a", false, new SignedOut());
    expect(uploadJobs()).toBeNull();
    expect(st.notified).toEqual([]);
  });

  it("Stop ends it without a summary; a new upload then doesn't join the stopped one", async () => {
    await startUpload([file("a"), file("b"), file("c")]);
    stopUploads();
    expect(uploadJobs()).toBeNull();
    await startUpload([file("d")]);
    await finish("a", false, new SignedOut()); await finish("b", false, new SignedOut());
    expect(states()).toEqual(["d:working"]);
    expect(st.holds).toBe(1);
    await finish("d");
    expect(st.holds).toBe(0);
    expect(st.notified).toEqual([{ title: "done", text: "1/0" }]);
  });

  it("a Live Photo goes up as one: the MOV with its photo", async () => {
    st.pairs = [[0, 1]];
    await startUpload([file("p.heic"), file("p.mov"), file("x")]);
    expect(states()).toEqual(["p.heic:working", "p.mov:working", "x:working"]);
    expect(st.waiting.get("p.heic")?.link.pair?.uri).toBe("p.mov");
    st.waiting.get("p.heic")!.link.pairDone = true;
    await finish("p.heic");
    expect(states()).toEqual(["p.heic:done", "p.mov:done", "x:working"]);
    await finish("x");
    expect(st.notified).toEqual([{ title: "done", text: "3/0" }]);
  });

  it("offers what went up in a shared album, and forgets the share it took", async () => {
    st.payloads = [{ value: "content://s/1" }];
    await startUpload([file("content://s/1")], { share: ["content://s/1"] });
    await startUpload([file("b")], { toShare: "album" });
    await finish("content://s/1"); await finish("b");
    expect(st.cleared).toBe(1);
    expect(st.pendingAdd).toEqual([["album", ["id-b"]]]);
  });

  it("shows progress over all files; Done forgets the finish", async () => {
    await startUpload([file("a"), file("b")]);
    expect(jobProgress(uploadJobs())).toBe(0);
    await finish("a");
    expect(jobProgress(uploadJobs())).toBe(0.5);
    dismissUploads(); // not while running
    expect(uploadJobs()).not.toBeNull();
    await finish("b");
    dismissUploads();
    expect(uploadJobs()).toBeNull();
  });
});
