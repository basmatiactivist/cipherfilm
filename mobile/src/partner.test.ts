import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Sharing one's library (docs/SHARING.md section 19) on the phone, apart from the catch-up pass (partnerSync.test.ts):
// the settings document as stored on the server and the rollback marker kept here, the start day typed in, a partner
// invitation opening and being listed like an album's (and a partner roster that isn't view only refused), its notice,
// and the metadata of a copy saved from a share ("Save to my library").
const env = vi.hoisted(() => {
  class FakeApiError extends Error {
    constructor(public status: number, message: string, public detail = "", public code = "", public body: unknown = null) { super(message); }
  }
  const files = new Map<string, string>();
  return { FakeApiError, files, handle: null as null | ((m: string, p: string, b: unknown) => unknown) };
});
vi.mock("expo-file-system", () => {
  const join = (...a: unknown[]) => a.map((x) => (typeof x === "object" && x && "path" in x ? (x as { path: string }).path : String(x))).join("/");
  class Entry {
    path: string;
    constructor(...a: unknown[]) { this.path = join(...a); }
    get exists() { return env.files.has(this.path); }
    create() {}
    delete() { env.files.delete(this.path); }
    write(x: string) { env.files.set(this.path, x); return Promise.resolve(); }
    textSync() { return env.files.get(this.path) ?? ""; }
    bytesSync() { return new Uint8Array(0); }
  }
  return { Directory: Entry, File: Entry, Paths: { document: "doc", cache: "cache" } };
});
vi.mock("./api", () => ({ api: async (m: string, p: string, b?: unknown) => env.handle!(m, p, b), ApiError: env.FakeApiError, server: () => "https://photos.example.test" }));
vi.mock("./session", () => ({ onWipe: () => {}, onOwnSignOut: () => {}, onSignOut: () => {}, session: () => ({}), passwordProof: async () => "", refreshMe: async () => null }));
vi.mock("./unlock", () => ({ currentUnlock: () => { throw new Error("locked"); } }));
vi.mock("../modules/cf-native/src/CfNativeModule", () => ({ default: { base64: () => "" } }));
vi.mock("./library", () => ({ thumbBytes: async () => new Uint8Array(0) }));
vi.mock("./outbox", () => ({ OUT: () => ({}), decryptTo: async () => ({}), previewTo: async () => ({}), sweepLater: () => {} }));
vi.mock("./upload", () => ({ uploadShared: async () => "x" }));
vi.mock("react-native", () => ({ Share: { share: async () => ({}) }, AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("./autolock", () => ({ away: (f: () => Promise<unknown>) => f() }));

import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { encryptPartnerSettings, newPartnerSettings } from "@crypto/partner";
import { encryptShareName, hash32, newShareKey, ROLE, sealGrant } from "@crypto/share";
import { fingerprint, identityPayload, sign, signingKeys, SIGN_LABEL } from "@crypto/sign";
import { kemKeyPair } from "@crypto/sealed";
import { emptyContacts, type PublicKeys } from "@crypto/contacts";
import { ApiError } from "./api";
import { dayText, loadPartnerSettings, parseDay, savePartnerSettings, seenPartnerV, settingsFor } from "./partnerSettings";
import { openShare, signRoster, type Ctx, type RawShare } from "./shares";
import { invitationsOf, ownPartnerShare, withMeOf } from "./shareLists";
import { keptMeta } from "./keepShared";
import { noticeOpens, noticeText, visibleNotices } from "./notices";
import { alertText } from "./noticeAlerts";
import { setLang } from "./i18n";
import type { Unlock } from "./unlock";
import type { ItemMeta } from "./library";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const hexId = (n: number) => n.toString(16).padStart(32, "0");
const SHARE = "7b".repeat(16);

interface Account { id: string; email: string; master: Uint8Array; keys: PublicKeys; sigPk: Uint8Array; fp: Uint8Array; unlock: Unlock }
function account(n: number, email: string): Account {
  const master = s.randombytes_buf(32);
  const sk = signingKeys(s, master);
  const kem = kemKeyPair(s, master);
  const x = s.crypto_scalarmult_base(s.randombytes_buf(32));
  const id = hexId(n);
  const sig = sign(s, sk, SIGN_LABEL.identity, identityPayload(id, email, sk.pk, x, kem.pk));
  const keys: PublicKeys = { user_id: id, email, sig_pubkey: b64(s, sk.pk), identity_sig: b64(s, sig), pubkey: b64(s, x), kem_pubkey: b64(s, kem.pk) };
  const unlock = { me: { user: { id, email } }, masterKey: master, live: () => true, check: () => {} } as unknown as Unlock;
  return { id, email, master, keys, sigPk: sk.pk, fp: fingerprint(s, sk.pk), unlock };
}
const ctxOf = (a: Account): Ctx => ({ s, me: { id: a.id, email: a.email }, master: a.master, sigPk: a.sigPk, fp: a.fp, kemSk: () => kemKeyPair(s, a.master).sk, doc: emptyContacts(), seen: () => 0 });

describe("the settings document on the phone", () => {
  let blob: { data_enc: string; version: number } | null;
  beforeEach(() => {
    blob = null;
    env.files.clear();
    env.handle = (m, p, b) => {
      expect(p).toBe("/api/me/blobs/partner");
      if (m === "GET") { if (!blob) throw new ApiError(404, "not found"); return blob; }
      const body = b as { data_enc: string; version: number };
      if (body.version !== (blob?.version ?? 0)) throw new ApiError(409, "changed on another device");
      blob = { data_enc: body.data_enc, version: body.version + 1 };
      return { version: blob.version };
    };
  });

  it("is written above every version seen, read back, and marks the highest version on this phone", async () => {
    const a = account(1, "a@example.test");
    expect(await loadPartnerSettings(a.unlock)).toEqual({ doc: null, version: 0 });
    const d1 = await savePartnerSettings({ s: SHARE, since: 0, people: [], places: false }, a.unlock);
    expect(d1.v).toBe(1);
    const d2 = await savePartnerSettings({ s: SHARE, since: 5, people: ["abcdef0123456789"], places: true }, a.unlock);
    expect(d2.v).toBe(2);
    const l = await loadPartnerSettings(a.unlock);
    expect(l.doc).toEqual(d2);
    expect(l.version).toBe(2);
    expect(seenPartnerV(s, a.unlock)).toBe(2);
    // another account on this phone has its own marker
    expect(seenPartnerV(s, account(2, "b@example.test").unlock)).toBe(0);
  });

  it("refuses a document older than one this phone saw (the server rolled it back), and writes above it", async () => {
    const a = account(1, "a@example.test");
    const old = b64(s, encryptPartnerSettings(s, newPartnerSettings(SHARE), a.master, a.id));
    await savePartnerSettings({ s: SHARE, since: 0, people: [], places: false }, a.unlock);
    await savePartnerSettings({ s: SHARE, since: 0, people: [], places: true }, a.unlock);
    blob = { data_enc: old, version: 3 }; // v 1 handed out again
    const l = await loadPartnerSettings(a.unlock);
    expect(l.problem).toBe("rollback");
    expect(settingsFor(l, SHARE)).toBeNull();
    const d = await savePartnerSettings({ s: SHARE, since: 0, people: [], places: false }, a.unlock);
    expect(d.v).toBe(3);
  });

  it("is used only for the share it names, and never when it doesn't open", async () => {
    const a = account(1, "a@example.test");
    await savePartnerSettings({ s: SHARE, since: 0, people: [], places: false }, a.unlock);
    const l = await loadPartnerSettings(a.unlock);
    expect(settingsFor(l, SHARE)?.s).toBe(SHARE);
    expect(settingsFor(l, "c".repeat(32))).toBeNull(); // an earlier partner share's settings
    blob = { data_enc: b64(s, encryptPartnerSettings(s, newPartnerSettings(SHARE), s.randombytes_buf(32), a.id)), version: 9 };
    const bad = await loadPartnerSettings(a.unlock);
    expect(bad.problem).toBe("unreadable");
    expect(settingsFor(bad, SHARE)).toBeNull();
  });

  it("reads again and writes on top when another device wrote meanwhile (409 once)", async () => {
    const a = account(1, "a@example.test");
    await savePartnerSettings({ s: SHARE, since: 0, people: [], places: false }, a.unlock);
    let raced = false;
    const inner = env.handle!;
    env.handle = (m, p, b) => {
      if (m === "PUT" && !raced) { raced = true; blob = { data_enc: b64(s, encryptPartnerSettings(s, { ...newPartnerSettings(SHARE), v: 4 }, a.master, a.id)), version: blob!.version + 1 }; }
      return inner(m, p, b);
    };
    const d = await savePartnerSettings({ s: SHARE, since: 0, people: [], places: true }, a.unlock);
    expect(d.v).toBe(5);
  });

  it("the start day: typed as year-month-day, empty for the whole library", () => {
    expect(parseDay("")).toBe(0);
    expect(parseDay("2024-05-01")).toBe(new Date(2024, 4, 1).getTime());
    expect(dayText(new Date(2024, 4, 1).getTime())).toBe("2024-05-01");
    for (const bad of ["2024-13-01", "2024-02-30", "1.5.2024", "x", "0001-01-01"]) expect(parseDay(bad)).toBeNull();
    expect(dayText(0)).toBe("");
  });
});

/** A partner share as the server lists it to `member`, the owner having invited them (seq 2). */
function partnerInvite(owner: Account, member: Account, role: 1 | 2 = ROLE.view) {
  const key = newShareKey(s);
  const nameEnc = encryptShareName(s, "Library", key, SHARE, 1);
  const grant = sealGrant(s, key, unb64(s, member.keys.kem_pubkey), SHARE, member.id, 1);
  const r = signRoster(s, owner.unlock, { id: SHARE, kind: "partner" }, { seq: 2, epoch: 1, nameEnc, members: [{ userId: member.id, fp: member.fp, grantHash: hash32(s, grant), role }], links: [] });
  const raw: RawShare = {
    id: SHARE, kind: "partner", owner: owner.keys, state: "invited", role: "view", can_add: false, epoch: 1, next_epoch: null, seq: 2, rev: 1,
    name_enc: b64(s, nameEnc), key: b64(s, grant), roster: r.roster, roster_sig: r.roster_sig, members: [{ ...member.keys, state: "invited", role: "view" }], item_count: 12, created_at: 1,
  };
  return raw;
}

describe("a library shared with this account", () => {
  it("is an invitation that opens like an album's (view only, nothing to add) and is listed with the invitations", () => {
    const owner = account(1, "owner@example.test"), member = account(2, "member@example.test");
    const { share } = openShare(ctxOf(member), partnerInvite(owner, member));
    expect(share.problem).toBeUndefined();
    expect(share.kind).toBe("partner");
    expect(share.role).toBe("view");
    expect(share.canAdd).toBe(false);
    expect(share.ownerEmail).toBe("owner@example.test");
    expect(invitationsOf([share]).map((x) => x.id)).toEqual([SHARE]);
    expect(withMeOf([share])).toEqual([]);
    const joined = openShare(ctxOf(member), { ...partnerInvite(owner, member), state: "joined" }).share;
    expect(withMeOf([joined]).map((x) => x.id)).toEqual([SHARE]);
    expect(joined.canAdd).toBe(false);
    expect(ownPartnerShare([joined])).toBeUndefined();
  });

  it("whose roster lets a member add is refused (a partner share is view only)", () => {
    const owner = account(1, "owner@example.test"), member = account(2, "member@example.test");
    const { share } = openShare(ctxOf(member), partnerInvite(owner, member, ROLE.add));
    expect(share.problem).toBe("unverified");
    expect(share.key).toBeUndefined();
  });

  it("the owner's own partner share is the one under Account › Sharing", () => {
    const owner = account(1, "owner@example.test");
    const mine = { id: SHARE, kind: "partner", state: "owner" } as never;
    expect(ownPartnerShare([mine])).toBe(mine);
    expect(invitationsOf([mine])).toEqual([]);
  });

  it("its notice names the person in the app, never in the notification, and leads to Albums", () => {
    setLang("en");
    const [n] = visibleNotices({ notices: [{ id: 1, kind: "partner_invited", at: 1_800_000_000, actor: "owner@example.test" }] }, new Set());
    expect(n.kind).toBe("partner_invited");
    expect(noticeText(n)).toContain("owner@example.test");
    expect(noticeText(n)).toContain("library");
    expect(noticeOpens("partner_invited")).toBe("albums");
    for (const lang of ["en", "de"] as const) {
      setLang(lang);
      const a = alertText(n);
      for (const part of [a.title, a.text, a.publicTitle]) expect(part).not.toContain("@");
    }
    setLang("en");
  });
});

describe("a copy saved from a share (Save to my library)", () => {
  const fromFile: ItemMeta = { name: "x.jpg", mime: "image/jpeg", size: 100, lastModified: 5, capture_ts: 5, width: 10, height: 20, sha256: "a".repeat(64), gps_read: true };
  const shared: ItemMeta = { name: "Beach.HEIC", mime: "image/heic", size: 900, lastModified: 1, capture_ts: 1_600_000_000_000 };

  it("takes the shared copy's date and name, and its place only when it carries one", () => {
    const m = keptMeta(shared, fromFile, true);
    expect(m).toMatchObject({ name: "Beach.HEIC", mime: "image/heic", capture_ts: 1_600_000_000_000, size: 100, width: 10, sha256: "a".repeat(64), gps_read: true });
    expect(m.gps).toBeUndefined();
    const placed = keptMeta({ ...shared, gps: { lat: 47.1, lon: 8.2 } }, fromFile, true);
    expect(placed.gps).toEqual({ lat: 47.1, lon: 8.2 });
  });

  it("drops a place the file holds but the shared copy doesn't, and then no longer says the file holds none", () => {
    const m = keptMeta(shared, { ...fromFile, gps: { lat: 1, lon: 2 } }, true);
    expect(m.gps).toBeUndefined();
    expect(m.gps_read).toBeUndefined();
  });

  it("the preview: a JPEG named after the photo, without the edit (drawn into it already); the date kept when the copy has none", () => {
    const m = keptMeta({ ...shared, capture_ts: 0, edit: { rot: 90 } as never }, fromFile, false);
    expect(m.name).toBe("Beach.jpg");
    expect(m.mime).toBe("image/jpeg");
    expect(m.capture_ts).toBe(5);
    expect(m.edit).toBeUndefined();
    expect(keptMeta({ ...shared, edit: { rot: 90 } as never }, fromFile, true).edit).toEqual({ rot: 90 });
  });
});
