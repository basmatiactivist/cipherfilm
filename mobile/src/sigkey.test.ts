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
  file: null as Uint8Array | null,
}));
vi.mock("expo-file-system", () => {
  class Dir { exists = true; constructor(..._: unknown[]) {} create() {} delete() { st.file = null; } }
  class F {
    constructor(..._: unknown[]) {}
    get exists() { return !!st.file; }
    bytesSync() { return st.file!; }
    write(b: Uint8Array) { st.file = b.slice(); return Promise.resolve(); }
  }
  return { Directory: Dir, File: F, Paths: { document: "doc" } };
});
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
      return {};
    },
  };
});

import { b64, getSodium, type Sodium } from "@crypto/sodium";
import { seal, LABEL } from "@crypto/wrap";
import { verifyIdentity, encryptContacts, type ContactsDoc } from "@crypto/contacts";
import { kemKeyPair } from "@crypto/sealed";
import { identityFor, publishIdentity, sigKeyState } from "./sigkey";
import { contactsChanged, loadContacts, pinNew, pinPerson } from "./contacts";

let s: Sodium;
beforeAll(async () => { s = await getSodium(); });

function signIn(sig?: string) {
  st.master = s.randombytes_buf(32);
  const kp = s.crypto_box_keypair();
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
  beforeEach(() => { signIn(); st.blob = null; st.file = null; st.calls = []; contactsChanged(); });

  it("pin on first use, kept on the server and in this phone's copy", async () => {
    await loadContacts();
    await pinNew([person(2)]);
    expect(st.blob?.version).toBe(1);
    expect(st.file).not.toBeNull();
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
});
