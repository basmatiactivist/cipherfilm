import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The signing key at unlock (docs/SHARING.md sections 2.2, 2.3) and the contacts document (section 2.6): the identity
// statement the phone publishes verifies with keys all computed from the master key; a server copy that differs is
// noted, never taken; the contacts merge the server's document with this phone's copy, a rollback keeps the phone's,
// and a write that lost a race (409) is merged and written again. Real crypto; server and files are stand-ins.
const st = vi.hoisted(() => ({
  me: null as Record<string, unknown> | null,
  master: null as Uint8Array | null,
  calls: [] as [string, string, unknown][],
  blob: null as { data_enc: string; version: number } | null,
  conflictOnce: false,
  /** the phone's files by directory/name (the copy of the pins in cf-contacts, the marker in cf-contacts-seen) */
  files: new Map<string, Uint8Array>(),
  shares: [] as { state: string }[],
  sodium: null as import("@crypto/sodium").Sodium | null,
  pub: null as Uint8Array | null,
  secret: null as Uint8Array | null,
}));
vi.mock("expo-file-system", () => {
  class Dir {
    exists = true; name: string;
    constructor(_parent: unknown, name: string) { this.name = name; }
    create() {}
    delete() { for (const k of [...st.files.keys()]) if (k.startsWith(this.name + "/")) st.files.delete(k); }
  }
  class F {
    key: string;
    constructor(dir: Dir, name: string) { this.key = `${dir.name}/${name}`; }
    get exists() { return st.files.has(this.key); }
    bytesSync() { return st.files.get(this.key)!; }
    write(b: Uint8Array) { st.files.set(this.key, b.slice()); return Promise.resolve(); }
  }
  return { Directory: Dir, File: F, Paths: { document: "doc" } };
});
const copyOfPins = () => [...st.files].find(([k]) => k.startsWith("cf-contacts/"))?.[1] ?? null;
vi.mock("./session", () => ({
  session: () => ({ me: st.me, masterKey: st.master }),
  onWipe: () => {}, onOwnSignOut: () => {}, passwordProof: async () => "proof", refreshMe: async () => null,
}));
vi.mock("./api", () => {
  class ApiError extends Error { constructor(public status: number, public body: unknown = null) { super(String(status)); } }
  return {
    ApiError,
    api: async (method: string, path: string, body?: unknown) => {
      st.calls.push([method, path, body]);
      if (path === "/api/me/blobs/contacts") {
        if (method === "GET") { if (!st.blob) throw new ApiError(404); return st.blob; }
        const b = body as { data_enc: string; version: number };
        if (st.conflictOnce) { st.conflictOnce = false; st.blob = { data_enc: st.blob?.data_enc ?? b.data_enc, version: (st.blob?.version ?? 0) + 1 }; throw new ApiError(409); }
        if ((st.blob?.version ?? 0) !== b.version) throw new ApiError(409);
        st.blob = { data_enc: b.data_enc, version: b.version + 1 };
        return { version: st.blob.version };
      }
      if (path === "/api/shares") return { shares: st.shares };
      if (path === "/api/me/sig-pubkey/challenge") {
        // as the server: a secret sealed to the account's X25519 key
        st.secret = st.sodium!.randombytes_buf(32);
        return { challenge: st.sodium!.to_base64(st.sodium!.crypto_box_seal(st.secret, st.pub!), 7) };
      }
      return {};
    },
  };
});

import { b64, getSodium, unb64, type Sodium } from "@crypto/sodium";
import { possessionMac } from "@crypto/sign";
import { seal, LABEL } from "@crypto/wrap";
import { ContactsBlocked, verifyIdentity, encryptContacts, type ContactsDoc } from "@crypto/contacts";
import { kemKeyPair } from "@crypto/sealed";
import { identityFor, publishIdentity, sigKeyState } from "./sigkey";
import { contactsBlocked, contactsChanged, loadContacts, notedRosterSeq, noteRosterSeqsInContacts, pinNew, pinPerson, startContactsAgain } from "./contacts";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); st.sodium = s; });

function signIn(sig?: string) {
  st.master = s.randombytes_buf(32);
  const kp = s.crypto_box_keypair();
  st.pub = kp.publicKey;
  st.me = { user: { id: "1".repeat(32), email: "me@example.test" }, wrapped_privkey: b64(s, seal(s, kp.privateKey, st.master, LABEL.privkey, "me@example.test")), kem_pubkey: "x", sig_pubkey: sig ?? "", identity_sig: "" };
  return kp.publicKey;
}

describe("the signing key at unlock", () => {
  beforeEach(() => { st.calls = []; });

  it("publishes an identity statement that verifies, with the keys computed here", async () => {
    const pub = signIn();
    const id = identityFor(s, st.master!, st.me as never);
    const v = verifyIdentity(s, { user_id: "1".repeat(32), email: "me@example.test", sig_pubkey: id.sig_pubkey, identity_sig: id.identity_sig, pubkey: b64(s, pub), kem_pubkey: kemOf() });
    expect(v?.userId).toBe("1".repeat(32));
    await publishIdentity();
    expect(st.calls.filter((c) => c[1] === "/api/me/sig-pubkey").map((c) => c[0])).toEqual(["PUT"]);
    expect(sigKeyState()).toBe("ok");
    // with the proof that this phone holds the account's private key (a first key; a stolen session has none)
    const put = st.calls.find((c) => c[1] === "/api/me/sig-pubkey")![2] as { possession: string; sig_pubkey: string };
    expect(unb64(s, put.possession)).toEqual(possessionMac(s, st.secret!, "1".repeat(32), unb64(s, put.sig_pubkey)));
  });

  it("notes a different key on the server and never replaces it on its own", async () => {
    signIn(b64(s, new Uint8Array(1345).fill(7)));
    await publishIdentity();
    expect(st.calls.some((c) => c[1] === "/api/me/sig-pubkey")).toBe(false);
    expect(sigKeyState()).toBe("mismatch");
  });

  it("the same key: nothing to do", async () => {
    signIn();
    const id = identityFor(s, st.master!, st.me as never);
    st.me!.sig_pubkey = id.sig_pubkey;
    await publishIdentity();
    expect(st.calls).toEqual([]);
    expect(sigKeyState()).toBe("ok");
  });
});

// the X-Wing key as computed from the master key (what the identity statement binds)
const kemOf = () => b64(s, kemKeyPair(s, st.master!).pk);

describe("the contacts", () => {
  const person = (n: number, k = n) => {
    const sigPubkey = new Uint8Array(1345).fill(k);
    return { userId: String(n).repeat(32).slice(0, 32), email: `p${n}@example.test`, sigPubkey, kemPubkey: new Uint8Array(0), fp: new Uint8Array(32).fill(k) };
  };
  beforeEach(() => { signIn(); st.blob = null; st.files.clear(); st.shares = []; st.calls = []; contactsChanged(); });

  it("pin on first use, kept on the server and in this phone's copy", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    expect(st.blob?.version).toBe(1);
    expect(copyOfPins()).not.toBeNull();
    const d = await loadContacts();
    expect(d.c[person(2).userId]?.e).toBe("p2@example.test");
  });

  it("a write that lost a race is merged and written again", async () => {
    await loadContacts();
    st.conflictOnce = true;
    await pinPerson(person(3));
    const d = await loadContacts();
    expect(d.c[person(3).userId]).toBeDefined();
  });

  it("a server that rolls the document back doesn't undo a pin: this phone's copy wins", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    const older: ContactsDoc = { v: 1, c: {} };
    // the server hands out an older version than this phone saw (v 1 < 2 after another pin)
    await pinNew([person(4)]);
    st.blob = { data_enc: b64(s, encryptContacts(s, older, st.master!, "1".repeat(32))), version: 9 };
    contactsChanged();
    const d = await loadContacts();
    expect(Object.keys(d.c).sort()).toEqual([person(2).userId, person(4).userId].sort());
  });

  // the person's own sign-out deletes the copy of the pins (onOwnSignOut); the marker stays
  const signOut = () => { for (const k of [...st.files.keys()]) if (k.startsWith("cf-contacts/")) st.files.delete(k); contactsChanged(); };

  it("a server copy that doesn't open stops sharing instead of meaning no pins", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    st.blob = { data_enc: b64(s, s.randombytes_buf(1200)), version: st.blob!.version };
    signOut();
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("unreadable");
  });

  it("starting a new list when only the server's copy doesn't open keeps this phone's pins and roster marks", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    await noteRosterSeqsInContacts({ ["f".repeat(32)]: 7 });
    st.blob = { data_enc: b64(s, s.randombytes_buf(1200)), version: st.blob!.version };
    contactsChanged(); // read again (this phone's copy stays)
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("unreadable");
    await startContactsAgain();
    expect(contactsBlocked()).toBeNull();
    signOut(); // the server's new copy holds them too
    const d = await loadContacts();
    expect(Object.keys(d.c)).toEqual([person(2).userId]);
    expect(notedRosterSeq("f".repeat(32))).toBe(7);
  });

  it("starting a new list after the server handed out an older copy doesn't take that copy's pins", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    const first = st.blob!; // pins p2
    await pinNew([person(4)]);
    signOut(); // this phone's copy goes, the marker stays
    st.blob = { ...first, version: 9 }; // the server rolls back to the first document
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
    await startContactsAgain();
    expect(contactsBlocked()).toBeNull();
    signOut();
    expect((await loadContacts()).c).toEqual({}); // not the rolled-back pin
  });

  it("a pin removed by verifying another key stays removed when an older copy is merged in", async () => {
    // the server answered the first lookup with its own user id and key under p2's e-mail
    const fake = { ...person(3), email: "p2@example.test" };
    await loadContacts();
    await pinNew([fake]);
    const before = st.blob!; // another phone still has this copy, and writes it back with a higher version
    await pinPerson(person(2), true); // the real key, verified in person: removes the fake pin
    const d1 = await loadContacts();
    expect(Object.keys(d1.c)).toEqual([person(2).userId]);
    // the stale copy wins on version, as written by a phone that kept writing (or an app before 2.17)
    const { decryptContacts } = await import("@crypto/contacts");
    const old = decryptContacts(s, unb64(s, before.data_enc), st.master!, "1".repeat(32), 0);
    st.blob = { data_enc: b64(s, encryptContacts(s, { ...old, v: d1.v + 3 }, st.master!, "1".repeat(32))), version: st.blob!.version };
    contactsChanged();
    const d2 = await loadContacts();
    expect(Object.keys(d2.c)).toEqual([person(2).userId]);
    expect(d2.d?.[fake.userId]).toBeDefined();
  });

  it("after the person's sign-out, a withheld document stops sharing: this phone saw one", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    st.blob = null; // 404
    signOut();
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
  });

  it("this phone's copy opened under another user id the server reports stops sharing", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    st.blob = null;
    st.me = { ...st.me!, user: { id: "e".repeat(32), email: "me@example.test" } };
    contactsChanged();
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("account");
  });

  it("a new phone: no document, but a share the account owns stops sharing until the person starts again", async () => {
    await loadContacts(); // the load the sign-in started
    st.shares = [{ state: "owner" }];
    contactsChanged();
    await expect(loadContacts()).rejects.toThrow(ContactsBlocked);
    expect(contactsBlocked()).toBe("missing");
    await startContactsAgain();
    expect(contactsBlocked()).toBeNull();
    signOut();
    expect((await loadContacts()).c).toEqual({});
  });

  it("an invitation alone is a first use: no stop", async () => {
    await loadContacts();
    st.shares = [{ state: "invited" }];
    contactsChanged();
    expect((await loadContacts()).c).toEqual({});
  });

  it("the roster seqs are kept with the account, also over a sign-out", async () => {
    await loadContacts();
    await noteRosterSeqsInContacts({ ["f".repeat(32)]: 5 });
    st.files.clear(); // a new phone
    signOut();
    await loadContacts();
    expect(notedRosterSeq("f".repeat(32))).toBe(5);
  });
});
