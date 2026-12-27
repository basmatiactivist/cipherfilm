import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64, getSodium, type Sodium } from "../crypto/sodium";
import { ContactsBlocked, verifyIdentity } from "../crypto/contacts";
import { verifyCode } from "../crypto/verify";
import { mem } from "../state";
import { replaceSigKey, sigState, syncSigKey } from "../sigkey";
import {
  checkIdentity, contactList, contactsBlocked, contactsRolledBack, forgetContacts, loadContacts, markContactCompared, notedRosterSeq, noteRosterSeqsInContacts, pinContact,
  safetyNumberWith, scanWith, startContactsAgain, verifiedContact, verifyCodeWith, verifyStatusOf,
} from "../contacts";
import { forgetShareDevice } from "../shares";
import { FakeServer, makeAccount, type Account } from "./fakeserver";

let s: Sodium, srv: FakeServer, a: Account, b: Account;

beforeEach(async () => {
  s = await getSodium();
  srv = new FakeServer(s);
  srv.install(vi);
  vi.stubGlobal("window", { dispatchEvent: () => true });
  a = srv.add(makeAccount(s, 1, "a@example.org", 21));
  b = srv.add(makeAccount(s, 2, "b@example.org", 22));
});
afterEach(() => { vi.unstubAllGlobals(); mem.masterKey = null; mem.me = null; });

describe("the signing key at unlock (§2.2, §2.3)", () => {
  it("is published with its identity statement when the server has none", async () => {
    srv.published.set(a.id, { ...a.pub, sig_pubkey: "", identity_sig: "" });
    srv.as(a);
    mem.me = { ...a.me, sig_pubkey: "", identity_sig: "", session_id: "x1" };
    await syncSigKey(mem.me, a.master);
    expect(sigState()).toBe("ok");
    const put = srv.log.find((x) => x.path === "/api/me/sig-pubkey")!;
    expect(put.body.sig_pubkey).toBe(a.pub.sig_pubkey);
    expect(verifyIdentity(s, srv.published.get(a.id)!)).not.toBeNull();
  });

  it("a first key goes with the proof that this browser holds the account's private key; none, and nothing is published", async () => {
    srv.published.set(a.id, { ...a.pub, sig_pubkey: "", identity_sig: "" });
    srv.as(a);
    mem.me = { ...a.me, sig_pubkey: "", identity_sig: "", session_id: "x1p" };
    await syncSigKey(mem.me, a.master);
    const put = srv.log.filter((x) => x.path === "/api/me/sig-pubkey").reverse()[0];
    expect(typeof put.body.possession).toBe("string");
    expect(srv.log.some((x) => x.path === "/api/me/sig-pubkey/challenge")).toBe(true);
    // a server stand-in that checks the answer refuses one without it (what a stolen session alone can send)
    srv.published.set(a.id, { ...a.pub, sig_pubkey: "", identity_sig: "" });
    const r = srv.handle("PUT", "/api/me/sig-pubkey", { sig_pubkey: put.body.sig_pubkey, identity_sig: put.body.identity_sig });
    expect(r.status).toBe(403);
  });

  it("is left alone when the server's copy is the same and its statement fits", async () => {
    srv.as(a);
    mem.me = { ...a.me, session_id: "x2" };
    await syncSigKey(mem.me, a.master);
    expect(sigState()).toBe("ok");
    expect(srv.log.some((x) => x.path === "/api/me/sig-pubkey")).toBe(false);
  });

  it("publishes the statement again when the X-Wing key changed", async () => {
    srv.as(a);
    mem.me = { ...a.me, identity_sig: b.pub.identity_sig, session_id: "x3" };
    await syncSigKey(mem.me, a.master);
    expect(srv.log.filter((x) => x.path === "/api/me/sig-pubkey")).toHaveLength(1);
  });

  it("never takes another key: warns, and puts its own back only with the password proof", async () => {
    srv.published.set(a.id, { ...a.pub, sig_pubkey: b.pub.sig_pubkey });
    srv.as(a);
    mem.me = { ...a.me, sig_pubkey: b.pub.sig_pubkey, session_id: "x4" };
    await syncSigKey(mem.me, a.master);
    expect(sigState()).toBe("mismatch");
    expect(srv.log.some((x) => x.path === "/api/me/sig-pubkey")).toBe(false);
    await replaceSigKey({ current_auth: "proof" });
    expect(sigState()).toBe("ok");
    expect(srv.published.get(a.id)!.sig_pubkey).toBe(a.pub.sig_pubkey);
    expect(srv.log.find((x) => x.path === "/api/me/sig-pubkey")!.body.current_auth).toBe("proof");
  });

  it("never signs over an X-Wing or X25519 key the server says but this browser doesn't compute", async () => {
    // the server keeps its own X-Wing key (refusing the browser's) and hands it out as the account's
    srv.as(a);
    mem.me = { ...a.me, kem_pubkey: b.pub.kem_pubkey, identity_sig: "", session_id: "x6" };
    await syncSigKey(mem.me, a.master);
    expect(sigState()).toBe("error");
    expect(srv.log.some((x) => x.path === "/api/me/sig-pubkey")).toBe(false);
    srv.as(a);
    mem.me = { ...a.me, pubkey: b.pub.pubkey, identity_sig: "", session_id: "x7" };
    await syncSigKey(mem.me, a.master);
    expect(sigState()).toBe("error");
    expect(srv.log.some((x) => x.path === "/api/me/sig-pubkey")).toBe(false);
    mem.me = { ...a.me, kem_pubkey: b.pub.kem_pubkey };
    await expect(replaceSigKey({ current_auth: "proof" })).rejects.toThrow(/keys on the server/);
  });

  it("does nothing on a server without sharing", async () => {
    srv.as(a);
    mem.me = { ...a.me, sig_pubkey: undefined, session_id: "x5" };
    await syncSigKey(mem.me, a.master);
    expect(sigState()).toBe("unsupported");
  });
});

describe("pinned contacts (§2.6)", () => {
  it("a first sight pins; the same key again is the same; another key is changed", async () => {
    srv.as(a);
    const c = (await checkIdentity(b.pub))!;
    expect(c.state).toBe("new");
    await pinContact(c.id);
    expect((await checkIdentity(b.pub))!.state).toBe("same");
    const other = makeAccount(s, 2, "b@example.org", 77).pub;
    const ch = (await checkIdentity(other))!;
    expect(ch.state).toBe("changed");
    await expect(pinContact(ch.id)).rejects.toThrow(/safety number/); // not without comparing
    expect((await checkIdentity(other))!.state).toBe("changed");
    await pinContact(ch.id, true);
    expect((await checkIdentity(other))!.state).toBe("same");
    expect(contactList()[0].compared).toBe(true);
  });

  it("an identity that doesn't verify is refused", async () => {
    srv.as(a);
    expect(await checkIdentity({ ...b.pub, email: "c@example.org" })).toBeNull();
    expect(await checkIdentity({ ...b.pub, user_id: a.id })).toBeNull();
  });

  it("are kept on the server and in this browser; another session finds them", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    expect(srv.blobs.get(a.id)?.version).toBe(1);
    srv.as(a); // a lock and unlock: memory empty
    expect((await checkIdentity(b.pub))!.state).toBe("same");
    await markContactCompared((await checkIdentity(b.pub))!.id);
    srv.as(a);
    await loadContacts();
    expect(contactList()[0].compared).toBe(true);
  });

  it("a server copy older than this browser's is refused, and this browser's is used", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    const old = srv.blobs.get(a.id)!;
    await markContactCompared((await checkIdentity(b.pub))!.id);
    srv.blobs.set(a.id, { ...old, version: srv.blobs.get(a.id)!.version }); // the server hands out the older document
    srv.as(a);
    await loadContacts();
    expect(contactsRolledBack()).toBe(true);
    expect(contactList()[0].compared).toBe(true);
  });

  it("the safety number and the QR code are the same on both sides", async () => {
    srv.as(a);
    const bid = (await checkIdentity(b.pub))!.id;
    const ab = await safetyNumberWith(bid.fp);
    const qrA = await verifyCodeWith(bid);
    srv.as(b);
    const aid = (await checkIdentity(a.pub))!.id;
    expect(await safetyNumberWith(aid.fp)).toEqual(ab);
    expect(await verifyCodeWith(aid)).toBe(qrA);
    expect(ab).toHaveLength(12);
    expect(ab.every((g) => /^\d{5}$/.test(g))).toBe(true);
  });

  it("a matching scan verifies with the date; a mismatch changes nothing", async () => {
    srv.as(b);
    const theirCode = await verifyCodeWith((await checkIdentity(a.pub))!.id); // shown on b's screen
    srv.as(a);
    const bid = (await checkIdentity(b.pub))!.id;
    await pinContact(bid);
    expect((await verifyStatusOf(bid)).kind).toBe("unchanged");
    // b's screen shows a code made with another key for b (someone in between): a mismatch, nothing written
    const v0 = srv.blobs.get(a.id)?.version;
    const fake = verifyCode(s, { userId: a.id, fp: (await checkIdentity(a.pub))!.id.fp }, { userId: b.id, fp: s.randombytes_buf(32) });
    expect(await scanWith(fake, bid)).toBe("mismatch");
    expect(await scanWith("otpauth://totp/x", bid)).toBe("invalid");
    expect(srv.blobs.get(a.id)?.version).toBe(v0);
    expect((await verifyStatusOf(bid)).kind).toBe("unchanged");
    // the real one matches; the person's tap on it verifies
    expect(await scanWith(theirCode, bid)).toBe("match");
    await verifiedContact(bid);
    const st = await verifyStatusOf(bid);
    expect(st.kind).toBe("verified");
    expect(st.kind === "verified" && st.at! > 0).toBe(true);
  });

  it("a changed key: its date is noted, verified stops, and verifying it again starts fresh", async () => {
    srv.as(a);
    const bid = (await checkIdentity(b.pub))!.id;
    await verifiedContact(bid);
    const other = makeAccount(s, 2, "b@example.org", 79).pub;
    const ch = (await checkIdentity(other))!;
    expect(ch.state).toBe("changed");
    await vi.waitFor(() => expect(contactList()[0].changedAt).toBeGreaterThan(0));
    const st = await verifyStatusOf(ch.id);
    expect(st.kind).toBe("changed");
    expect(st.kind === "changed" && st.at).toBe(contactList()[0].changedAt);
    await verifiedContact(ch.id);
    expect((await verifyStatusOf(ch.id)).kind).toBe("verified");
    expect(contactList()[0].changedAt).toBeUndefined();
    expect((await verifyStatusOf(bid)).kind).toBe("changed"); // the old key is the stranger now
  });
});

describe("a list of pins the server withholds or can't be read (§2.6)", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); },
      key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; },
    });
  });

  const signOut = () => { forgetShareDevice(); srv.as(a); };

  it("a fresh account with no shares starts with no pins", async () => {
    srv.as(a);
    expect((await loadContacts()).c).toEqual({});
    expect(contactsBlocked()).toBeNull();
  });

  it("a server copy that doesn't open stops sharing instead of meaning no pins", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    srv.blobs.set(a.id, { data_enc: b64(s, s.randombytes_buf(1200)), version: srv.blobs.get(a.id)!.version });
    signOut();
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("unreadable");
    await expect(checkIdentity(b.pub)).rejects.toThrow(ContactsBlocked);
  });

  it("after a sign-out, a withheld or older document stops sharing: this browser saw one", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    const first = srv.blobs.get(a.id)!;
    await markContactCompared((await checkIdentity(b.pub))!.id);
    signOut();
    srv.blobs.delete(a.id); // 404
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
    signOut();
    srv.blobs.set(a.id, { ...first, version: 9 }); // the first, older document
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
  });

  it("starting a new list after the server handed out an older copy doesn't take that copy's pins", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    const first = srv.blobs.get(a.id)!; // pins b, as before
    await markContactCompared((await checkIdentity(b.pub))!.id);
    signOut(); // this browser's copy goes, the marker stays
    srv.blobs.set(a.id, { ...first, version: 9 }); // the server rolls back to the first document
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
    await startContactsAgain();
    expect(contactsBlocked()).toBeNull();
    expect(contactList()).toEqual([]); // not the rolled-back pin, written above every version seen
    signOut();
    expect((await loadContacts()).c).toEqual({});
  });

  it("a device copy opened under another user id the server reports stops sharing", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    srv.as(a);
    srv.blobs.delete(a.id);
    mem.me = { ...a.me, user: { ...a.me.user, id: "e".repeat(32) } };
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(["account", "unreadable"]).toContain(contactsBlocked());
  });

  it("a new browser: no document but a share the account owns or joined stops sharing", async () => {
    srv.as(a);
    srv.shares.set("f".repeat(32), { id: "f".repeat(32), kind: "album", owner: a.id, epoch: 1, next_epoch: null, needs_rotation: false, seq: 1, frozen: false,
      name_enc: "", owner_wrap: "", roster: "", roster_sig: "", members: new Map(), rows: new Map(), staged: new Map() });
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
    // the person's decision: start again, empty, above every version seen
    await startContactsAgain();
    expect(contactsBlocked()).toBeNull();
    expect(srv.blobs.get(a.id)).toBeDefined();
    signOut();
    expect((await loadContacts()).c).toEqual({});
  });

  it("starting a new list when only the server's copy doesn't open keeps this browser's pins and roster marks", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    await noteRosterSeqsInContacts({ ["f".repeat(32)]: 6 });
    const v = srv.blobs.get(a.id)!.version;
    srv.blobs.set(a.id, { data_enc: b64(s, s.randombytes_buf(1200)), version: v });
    forgetContacts(); // a lock: this browser's copy stays
    srv.as(a);
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("unreadable");
    await startContactsAgain();
    expect(contactList().map((c) => c.email)).toEqual(["b@example.org"]);
    expect(notedRosterSeq("f".repeat(32))).toBe(6);
    signOut(); // and on the server too: a new browser gets them
    store.clear();
    expect(Object.keys((await loadContacts()).c)).toEqual([b.id]);
    expect(notedRosterSeq("f".repeat(32))).toBe(6);
  });

  it("starting a new list when only this browser's copy doesn't open keeps the server's pins and roster marks", async () => {
    srv.as(a);
    await pinContact((await checkIdentity(b.pub))!.id);
    await noteRosterSeqsInContacts({ ["f".repeat(32)]: 3 });
    for (const [k, v] of store) if (k.startsWith("cf-contacts:")) store.set(k, JSON.stringify({ ...JSON.parse(v), blob: b64(s, s.randombytes_buf(900)) }));
    forgetContacts();
    srv.as(a);
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("unreadable");
    await startContactsAgain();
    expect(contactList().map((c) => c.email)).toEqual(["b@example.org"]);
    expect(notedRosterSeq("f".repeat(32))).toBe(3);
  });

  it("the roster seqs are kept with the account: a new browser refuses an older roster", async () => {
    srv.as(a);
    await loadContacts();
    await noteRosterSeqsInContacts({ ["f".repeat(32)]: 4 });
    signOut();
    store.clear(); // a new browser: nothing of this one
    await loadContacts();
    expect(notedRosterSeq("f".repeat(32))).toBe(4);
  });
});
